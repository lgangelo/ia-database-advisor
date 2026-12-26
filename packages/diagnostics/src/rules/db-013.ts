import {
  BACKUP_HISTORY_MS,
  BACKUP_LIMITS,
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

const byDatabase = (list: readonly Series[]) => {
  const groups = new Map<string, Series[]>();
  for (const s of list) {
    const db = s.labels.database;
    if (db) groups.set(db, [...(groups.get(db) ?? []), s]);
  }
  return new Map([...groups].map(([db, g]) => [db, combineByTime(g, (v) => Math.max(...v))]));
};

/** Amostra da mesma coleta (as três métricas saem juntas). */
const at = (points: readonly Point[] | undefined, t: number) =>
  points?.find((p) => p.t === t)?.v ?? null;

/**
 * DB-013 — Banco sem backup recente (SQL Server), pelo histórico do msdb. Um achado por banco,
 * com o pior caso: sem nenhum ou acima de `highAgeMs` → HIGH; sem backup de nenhum tipo há
 * `maxLossMs`, ou modelo FULL sem backup do log há `maxLogAgeMs` → MEDIUM. Backup que não passa
 * pelo SQL Server (cópia da máquina virtual, por exemplo) não aparece no msdb: o texto diz isso.
 */
export const db013 = defineRule({
  id: 'DB-013',
  version: 1,
  resolveAfter: { ms: 0, cycle: 'slow' },
  title: 'Banco sem backup recente',
  dimension: 'saude_operacional',
  engines: ['sqlserver'],
  minEngineVersion: null,
  requiredCapabilities: [],
  metrics: ['db_backup_age_ms', 'db_backup_recorded', 'db_backup_log_age_ms'],
  params,
  defaultSeverity: 'HIGH',
  severityProvisional: true,
  findingTemplate: 'O banco {database} {problem}.',
  recommendationTemplate: '{action}',
  evaluate(ctx): RuleEvaluation {
    const ages = byDatabase(ctx.series('db_backup_age_ms'));
    const recorded = byDatabase(ctx.series('db_backup_recorded'));
    const logs = byDatabase(ctx.series('db_backup_log_age_ms'));
    if (ages.size === 0) {
      return {
        status: 'insufficient_data',
        reason:
          'nenhuma amostra de db_backup_age_ms na janela (agente antigo ou sem leitura de msdb.dbo.backupset)',
      };
    }
    const maxAgeMs = Math.max(
      ctx.params.maxRecentAgeMs,
      3 * slowIntervalMs(ctx.expectedCollectors),
    );
    const findings: FindingDraft[] = [];
    const cleared: ClearedSubject[] = [];
    let measured = 0;
    for (const [database, points] of [...ages].sort(([a], [b]) => a.localeCompare(b))) {
      const last = points[points.length - 1];
      if (!last || last.t < ctx.windowEnd - maxAgeMs) continue;
      const has = at(recorded.get(database), last.t);
      if (has === null) continue;
      measured++;
      const log = at(logs.get(database), last.t);
      const state = backupState({ recorded: has === 1, ageMs: last.v, logAgeMs: log }, ctx.params);
      if (state === 'ok' || state === 'new') {
        cleared.push({
          subject: database,
          reason:
            state === 'new'
              ? `${database} criado há ${since(last.v)}, ainda dentro do prazo do primeiro backup`
              : `${database} com backup de ${since(last.v)} atrás`,
        });
        continue;
      }
      const check = `Se o backup é feito por fora do SQL Server (cópia da máquina virtual, por exemplo), ele não aparece aqui: confirme com quem cuida dele e teste uma restauração.`;
      const text = {
        missing: [
          `não tem nenhum backup registrado há ${since(last.v)}`,
          `Faça um backup completo de ${database} agora e agende uma rotina diária, com cópia fora deste servidor. ${check}`,
        ],
        old: [
          `está sem backup completo ou diferencial há ${since(last.v)}`,
          `Veja por que a rotina de backup de ${database} parou (job do SQL Server Agent, espaço no destino, senha vencida) e faça um backup completo agora. ${check}`,
        ],
        late: [
          `está sem backup há ${since(Math.min(last.v, log ?? Infinity))}: o que mudou depois disso se perderia`,
          `Confira se a rotina diária de backup de ${database} rodou e se há espaço no destino. ${check}`,
        ],
        log: [
          `tem backup, mas o log de transações está sem backup há ${since(log ?? 0)}`,
          `Escolha um dos dois: agendar o backup do log de ${database} ao longo do dia (a perda possível cai para o intervalo entre eles), ou, se perder até um dia de dados é aceitável, mudar o modelo de recuperação para SIMPLE. Do jeito atual, o arquivo de log só cresce.`,
        ],
      }[state] as [string, string];
      findings.push({
        subject: database,
        severity: state === 'missing' || state === 'old' ? 'HIGH' : 'MEDIUM',
        vars: { database, problem: text[0], action: text[1] },
        evidence: [
          {
            kind: 'series',
            description:
              'Tempo desde o último backup completo ou diferencial, pelo histórico do msdb (últimos 35 dias).',
            metric: 'db_backup_age_ms',
            labels: { database },
            points,
            values: {
              backupRecorded: has === 1,
              ...(has === 1 ? { lastBackupAt: isoUtc(last.t - last.v) } : {}),
              ...(log === null ? {} : { logAgeMs: Math.round(log) }),
              lastAt: isoUtc(last.t),
            },
          },
          {
            kind: 'threshold',
            description: 'Limites aplicados.',
            values: {
              highAgeMs: ctx.params.highAgeMs,
              maxLossMs: ctx.params.maxLossMs,
              maxLogAgeMs: ctx.params.maxLogAgeMs,
            },
          },
        ],
      });
    }
    if (findings.length) return { status: 'triggered', findings, cleared };
    if (measured === 0) {
      return { status: 'insufficient_data', reason: 'nenhum banco com coleta de backup recente' };
    }
    return { status: 'ok', reason: `${measured} banco(s) com backup em dia` };
  },
});
