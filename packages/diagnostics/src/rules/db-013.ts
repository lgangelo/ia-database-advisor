import {
  BACKUP_HISTORY_MS,
  BACKUP_LIMITS,
  type BackupState,
  backupState,
  beyondBackupHistory,
} from '@advisor/contracts';
import { defineRule } from '../engine';
import { combineByTime, formatDuration, isoUtc, slowIntervalMs } from '../series';
import type { ClearedSubject, FindingDraft, Point, RuleEvaluation, Series } from '../types';

const DAY_MS = 24 * 60 * 60_000;

// 7 dias: sp_Blitz (CheckID 1) e Straight Path (backup completo na última semana). 24 h/26 h são
// convenção nossa: rotina diária, com folga para a duração variar.
const params = {
  windowMs: {
    value: 6 * 60 * 60_000,
    unit: 'ms',
    provisional: false,
    description: 'Janela olhada para trás; só a última coleta conta.',
  },
  highAgeMs: {
    value: BACKUP_LIMITS.highAgeMs,
    unit: 'ms',
    provisional: false,
    description: 'Sem backup completo ou diferencial há este tempo → HIGH.',
  },
  maxLossMs: {
    value: BACKUP_LIMITS.maxLossMs,
    unit: 'ms',
    provisional: true,
    description:
      'Sem backup de nenhum tipo há este tempo → MEDIUM (HIGH se não há nenhum no histórico). Um dia e 2 h de folga.',
  },
  maxLogAgeMs: {
    value: BACKUP_LIMITS.maxLogAgeMs,
    unit: 'ms',
    provisional: true,
    description: 'Modelo FULL ou BULK_LOGGED sem backup do log há este tempo → MEDIUM.',
  },
  logCycles: {
    value: BACKUP_LIMITS.logCycles,
    unit: 'count',
    provisional: true,
    description:
      'Oracle com ritmo de backup do log observado: quantas vezes esse ritmo sem backup do log → MEDIUM (nunca além de maxLogAgeMs).',
  },
  slackMs: {
    value: BACKUP_LIMITS.slackMs,
    unit: 'ms',
    provisional: true,
    description:
      'Atraso tolerado além do intervalo esperado: o do cron, na rotina por script (PostgreSQL, Oracle), ou o ritmo observado no RMAN (Oracle).',
  },
  maxRecentAgeMs: {
    value: 30 * 60_000,
    unit: 'ms',
    provisional: true,
    description: 'A última coleta do banco precisa ser deste período; senão, não avalia.',
  },
} as const;

/** `6 h`, `9 dias`; no limite do histórico, `mais de 35 dias`. */
function since(ms: number): string {
  if (beyondBackupHistory(ms)) return `mais de ${Math.floor(BACKUP_HISTORY_MS / DAY_MS)} dias`;
  if (ms >= 2 * DAY_MS) return `${Math.floor(ms / DAY_MS)} dias`;
  return formatDuration(Math.floor(ms / 60_000) * 60_000);
}

/** SQL Server e RMAN medem por banco; a rotina por script do cron, pelo nome dela. */
const bySubject = (list: readonly Series[]) => {
  const groups = new Map<string, Series[]>();
  for (const s of list) {
    const subject = s.labels.database ?? s.labels.routine;
    if (subject) groups.set(subject, [...(groups.get(subject) ?? []), s]);
  }
  return new Map(
    [...groups].map(([subject, g]) => [subject, combineByTime(g, (v) => Math.max(...v))]),
  );
};

/** Amostra da mesma coleta (as métricas de backup saem juntas). */
const at = (points: readonly Point[] | undefined, t: number) =>
  points?.find((p) => p.t === t)?.v ?? null;

interface Reading {
  subject: string;
  ageMs: number;
  logAgeMs: number | null;
  intervalMs: number | null;
}
type Source = 'sqlserver' | 'rman' | 'routine';
type Bad = Exclude<BackupState, 'ok' | 'new'>;

/** Problema e ação para o SQL Server (histórico do msdb, por banco). */
function sqlServerText(b: Reading): Record<Exclude<Bad, 'failed'>, [string, string]> {
  const check = `Se o backup é feito por fora do SQL Server (cópia da máquina virtual, por exemplo), ele não aparece aqui: confirme com quem cuida dele e teste uma restauração.`;
  return {
    missing: [
      `não tem nenhum backup registrado há ${since(b.ageMs)}`,
      `Faça um backup completo de ${b.subject} agora e agende uma rotina diária, com cópia fora deste servidor. ${check}`,
    ],
    old: [
      `está sem backup completo ou diferencial há ${since(b.ageMs)}`,
      `Veja por que a rotina de backup de ${b.subject} parou (job do SQL Server Agent, espaço no destino, senha vencida) e faça um backup completo agora. ${check}`,
    ],
    late: [
      `está sem backup há ${since(Math.min(b.ageMs, b.logAgeMs ?? Infinity))}: o que mudou depois disso se perderia`,
      `Confira se a rotina diária de backup de ${b.subject} rodou e se há espaço no destino. ${check}`,
    ],
    log: [
      `tem backup, mas o log de transações está sem backup há ${since(b.logAgeMs ?? 0)}`,
      `Escolha um dos dois: agendar o backup do log de ${b.subject} ao longo do dia (a perda possível cai para o intervalo entre eles), ou, se perder até um dia de dados é aceitável, mudar o modelo de recuperação para SIMPLE. Do jeito atual, o arquivo de log só cresce.`,
    ],
  };
}

/** Problema e ação para o Oracle com RMAN (histórico do próprio banco). */
function rmanText(b: Reading): Record<Bad, [string, string]> {
  const rhythm = b.intervalMs ? ` (o ritmo observado é um a cada ${since(b.intervalMs)})` : '';
  const check =
    'Se a cópia é feita por fora do RMAN (cópia do disco ou da máquina virtual, por exemplo), ela não aparece aqui: confirme com quem cuida dela e teste uma restauração.';
  return {
    missing: [
      `não tem nenhum backup do RMAN registrado há ${since(b.ageMs)}`,
      `Faça um backup completo de ${b.subject} agora e agende uma rotina diária, com cópia fora deste servidor. ${check}`,
    ],
    old: [
      `está sem backup completo ou incremental há ${since(b.ageMs)}${rhythm}`,
      `Veja por que a rotina do RMAN parou (agendamento, espaço no destino, senha vencida) e faça um backup completo agora. ${check}`,
    ],
    failed: [
      'teve erro no último backup do RMAN',
      'Veja o log do RMAN dessa execução (espaço no destino e arquivo ausente são as causas mais comuns), corrija e rode de novo. Depois, teste uma restauração: só ela prova que o backup serve.',
    ],
    late: [
      `está sem backup há ${since(Math.min(b.ageMs, b.logAgeMs ?? Infinity))}${rhythm}: o que mudou depois disso se perderia`,
      `Confira se a rotina do RMAN rodou e se há espaço no destino. ${check}`,
    ],
    log: [
      `tem backup, mas os arquivos de log estão sem backup há ${since(b.logAgeMs ?? 0)}`,
      'Confira a rotina que copia os arquivos de log (BACKUP ARCHIVELOG): sem eles, a restauração só volta até o último backup completo ou incremental, e o disco dos logs pode encher e parar o banco.',
    ],
  };
}

/** Problema e ação para a rotina por script (PostgreSQL e Oracle). */
function routineText(b: Reading): Record<Exclude<Bad, 'log'>, [string, string]> {
  const expected = b.intervalMs ? ` (o esperado é uma a cada ${since(b.intervalMs)})` : '';
  const check = 'Depois, teste uma restauração: só ela prova que o backup serve.';
  return {
    missing: [
      `não terminou nenhuma vez com sucesso desde o cadastro, há ${since(b.ageMs)}${expected}`,
      `Confira se a linha do cron já tem "advisor-agent backup run ${b.subject} --" na frente do comando e se o cron está rodando. Sem isso, o agente não fica sabendo do backup. ${check}`,
    ],
    old: [
      `está há ${since(b.ageMs)} sem terminar com sucesso${expected}`,
      `Veja no servidor por que a rotina ${b.subject} parou (cron, espaço no destino, senha vencida) e faça um backup agora. ${check}`,
    ],
    failed: [
      'falhou na última execução',
      `Veja a saída da rotina ${b.subject} no servidor (o log do script ou o e-mail do cron), corrija e rode de novo. ${check}`,
    ],
    late: [
      `está há ${since(b.ageMs)} sem terminar com sucesso${expected}`,
      `Confira no servidor se o cron rodou a rotina ${b.subject} e se ela não ficou presa. ${check}`,
    ],
  };
}

/**
 * DB-013 — Banco sem backup recente. PostgreSQL e Oracle (v2, T-135): rotina de backup por script
 * que o agente acompanha. Falhou na última execução ou passou do intervalo esperado mais
 * `slackMs` → MEDIUM; há `highAgeMs` ou mais sem sucesso → HIGH (nunca antes do prazo dela).
 *
 * Oracle com RMAN (v3, T-173): pelo histórico do próprio banco, com o prazo tirado do ritmo observado;
 * sem ritmo, vale a rotina diária. Se há rotina por script com sucesso registrado, "nenhum backup no
 * RMAN" não é problema: o responsável declarou outro caminho.
 *
 * SQL Server: pelo histórico do msdb. Um achado por banco,
 * com o pior caso: sem nenhum ou acima de `highAgeMs` → HIGH; sem backup de nenhum tipo há
 * `maxLossMs`, ou modelo FULL sem backup do log há `maxLogAgeMs` → MEDIUM. Backup que não passa
 * pelo SQL Server (cópia da máquina virtual, por exemplo) não aparece no msdb: o texto diz isso.
 */
export const db013 = defineRule({
  id: 'DB-013',
  version: 3,
  resolveAfter: { ms: 0, cycle: 'slow' },
  title: 'Banco sem backup recente',
  dimension: 'saude_operacional',
  engines: ['sqlserver', 'postgresql', 'oracle'],
  minEngineVersion: null,
  requiredCapabilities: [],
  metrics: [
    'db_backup_age_ms',
    'db_backup_recorded',
    'db_backup_log_age_ms',
    'db_backup_interval_ms',
    'db_backup_last_run_ok',
    'db_backup_kind_interval_ms',
  ],
  params,
  defaultSeverity: 'HIGH',
  severityProvisional: true,
  findingTemplate: '{who} {problem}.',
  recommendationTemplate: '{action}',
  evaluate(ctx): RuleEvaluation {
    const ages = bySubject(ctx.series('db_backup_age_ms'));
    const recorded = bySubject(ctx.series('db_backup_recorded'));
    const logs = bySubject(ctx.series('db_backup_log_age_ms'));
    const intervals = bySubject(ctx.series('db_backup_interval_ms'));
    const runs = bySubject(ctx.series('db_backup_last_run_ok'));
    const logIntervals = bySubject(
      ctx.series('db_backup_kind_interval_ms').filter((s) => s.labels.kind === 'log'),
    );
    const sqlServer = ctx.instance.engine === 'sqlserver';
    const routines = new Set(
      ctx.series('db_backup_age_ms').flatMap((s) => (s.labels.database ? [] : [s.labels.routine])),
    );
    const scriptWorks = [...routines].some(
      (r) => r !== undefined && recorded.get(r)?.at(-1)?.v === 1,
    );
    if (ages.size === 0) {
      return {
        status: 'insufficient_data',
        reason: sqlServer
          ? 'nenhuma amostra de db_backup_age_ms na janela (agente antigo ou sem leitura de msdb.dbo.backupset)'
          : 'nenhuma amostra de db_backup_age_ms na janela (agente antigo, histórico do RMAN sem leitura ou nenhuma rotina de backup cadastrada)',
      };
    }
    const maxAgeMs = Math.max(
      ctx.params.maxRecentAgeMs,
      3 * slowIntervalMs(ctx.expectedCollectors),
    );
    const findings: FindingDraft[] = [];
    const cleared: ClearedSubject[] = [];
    let measured = 0;
    for (const [subject, points] of [...ages].sort(([a], [b]) => a.localeCompare(b))) {
      const last = points[points.length - 1];
      if (!last || last.t < ctx.windowEnd - maxAgeMs) continue;
      const has = at(recorded.get(subject), last.t);
      if (has === null) continue;
      measured++;
      const source: Source = sqlServer ? 'sqlserver' : routines.has(subject) ? 'routine' : 'rman';
      const log = at(logs.get(subject), last.t);
      const intervalMs = at(intervals.get(subject), last.t);
      const ok = at(runs.get(subject), last.t);
      const reading = { subject, ageMs: last.v, logAgeMs: log, intervalMs };
      const state = backupState(
        {
          ...reading,
          logIntervalMs: at(logIntervals.get(subject), last.t),
          recorded: has === 1,
          lastRunOk: ok === null ? null : ok === 1,
        },
        ctx.params,
      );
      if (source === 'rman' && state === 'missing' && scriptWorks) {
        cleared.push({
          subject,
          reason: `${subject} sem backup no RMAN, mas com rotina de backup por script que já terminou com sucesso`,
        });
        continue;
      }
      if (state === 'ok' || state === 'new') {
        cleared.push({
          subject,
          reason:
            state === 'new'
              ? `${subject} ${source === 'routine' ? 'cadastrada' : 'criado'} há ${since(last.v)}, ainda dentro do prazo do primeiro backup`
              : `${subject} com backup de ${since(last.v)} atrás`,
        });
        continue;
      }
      const text =
        source === 'sqlserver'
          ? sqlServerText(reading)[state as Exclude<Bad, 'failed'>]
          : source === 'rman'
            ? rmanText(reading)[state]
            : routineText(reading)[state as Exclude<Bad, 'log'>];
      // Rotina recém-cadastrada sem sinal pode ser só a linha do cron que ninguém trocou.
      const high =
        state === 'old' ||
        (state === 'missing' && (source !== 'routine' || last.v >= ctx.params.highAgeMs));
      findings.push({
        subject,
        severity: high ? 'HIGH' : 'MEDIUM',
        vars: {
          who: source === 'routine' ? `A rotina de backup ${subject}` : `O banco ${subject}`,
          problem: text[0],
          action: text[1],
        },
        evidence: [
          {
            kind: 'series',
            description: {
              sqlserver:
                'Tempo desde o último backup completo ou diferencial, pelo histórico do msdb (últimos 35 dias).',
              rman: 'Tempo desde o último backup completo ou incremental, pelo histórico do RMAN no próprio banco (últimos 35 dias).',
              routine:
                'Tempo desde a última execução com sucesso da rotina de backup, anotada pelo agente.',
            }[source],
            metric: 'db_backup_age_ms',
            labels: source === 'routine' ? { routine: subject } : { database: subject },
            points,
            values: {
              backupRecorded: has === 1,
              ...(has === 1 ? { lastBackupAt: isoUtc(last.t - last.v) } : {}),
              ...(log === null ? {} : { logAgeMs: Math.round(log) }),
              ...(intervalMs === null ? {} : { expectedEveryMs: intervalMs }),
              ...(ok === null ? {} : { lastRunOk: ok === 1 }),
              lastAt: isoUtc(last.t),
            },
          },
          {
            kind: 'threshold',
            description: 'Limites aplicados.',
            values: {
              highAgeMs: ctx.params.highAgeMs,
              ...(sqlServer
                ? { maxLossMs: ctx.params.maxLossMs, maxLogAgeMs: ctx.params.maxLogAgeMs }
                : {
                    slackMs: ctx.params.slackMs,
                    // Sem ritmo observado no RMAN, vale a rotina diária.
                    ...(source === 'rman' ? { maxLossMs: ctx.params.maxLossMs } : {}),
                  }),
            },
          },
        ],
      });
    }
    if (findings.length) return { status: 'triggered', findings, cleared };
    if (measured === 0) {
      return { status: 'insufficient_data', reason: 'nenhuma coleta de backup recente' };
    }
    return {
      status: 'ok',
      reason: `${measured} ${routines.size ? 'rotina(s)' : 'banco(s)'} com backup em dia`,
    };
  },
});
