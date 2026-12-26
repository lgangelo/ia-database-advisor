import type {
  BackupHistory,
  BackupStatus,
  DashboardSeries,
  InstanceDashboard,
  RoutineStatus,
  StandbyStatus,
} from '@advisor/contracts';
import { BACKUP_LIMITS, backupLogLimitMs, backupState } from '@advisor/contracts/dist/backup';
import {
  isRoutineProblem,
  type RoutineCondition,
  routineCondition,
} from '@advisor/contracts/dist/routines';
import { standbyLimits, standbyState } from '@advisor/contracts/dist/standby';
import {
  type ChartOptions,
  formatDurationMs,
  formatStamp,
  formatTime,
  formatUptime,
} from './dashboard';

/**
 * Textos de "Backup e DR" e de "Rotinas" (T-174): puros, testáveis sem navegador. A situação sai das
 * mesmas contas das regras DB-013, DB-017 e DB-018. O que não foi lido é "não verificado", nunca verde.
 */

/** `none` = informação neutra: não é problema nem confirmação. */
export type Tone = 'ok' | 'warn' | 'bad' | 'unknown' | 'none';

export interface Check {
  key: string;
  tone: Tone;
  title: string;
  detail: string;
}

export interface FlowNode {
  key: string;
  tone: Tone;
  title: string;
  /** Ritmo observado, escrito na ligação com a produção. */
  pace: string | null;
  value: string;
  detail: string;
}

export interface ContinuityView {
  tone: Tone;
  headline: string;
  source: string;
  nodes: FlowNode[];
  checks: Check[];
}

type Data = Pick<
  InstanceDashboard,
  'backups' | 'backupHistory' | 'standbys' | 'generatedAt' | 'instance'
>;

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const ORDER: readonly Tone[] = ['bad', 'warn', 'unknown', 'none', 'ok'];
const worst = (tones: readonly Tone[]): Tone => ORDER.find((t) => tones.includes(t)) ?? 'unknown';
const ago = (ms: number) => (ms < 60_000 ? 'agora há pouco' : `há ${formatUptime(ms)}`);

/** Ritmo em palavras: 23 h 40 min é "todo dia". */
export function paceText(ms: number | null): string | null {
  if (ms === null || ms <= 0) return null;
  const near = (target: number) => Math.abs(ms - target) <= target * 0.1;
  if (near(DAY)) return 'todo dia';
  if (near(7 * DAY)) return 'toda semana';
  if (near(HOUR)) return 'de hora em hora';
  if (ms < 60_000) return 'a cada minuto';
  // Arredonda para não fingir precisão: 21 min 14 s observados são "a cada 21 min".
  const round = ms >= DAY ? HOUR : ms >= HOUR ? 5 * 60_000 : 60_000;
  return `a cada ${formatUptime(Math.round(ms / round) * round)}`;
}

/** Rotinas de backup por script: aparecem na tabela própria, não no fluxo do RMAN. */
export const scriptBackups = (d: Pick<Data, 'backups' | 'backupHistory'>) => {
  const rman = new Set(d.backupHistory.map((h) => h.database));
  return d.backups.filter((b) => !rman.has(b.database) && b.intervalMs !== null);
};
/** O histórico do RMAN foi lido e não tem backup nenhum: sem detalhe por tipo e sem ritmo. */
const emptyRman = (d: Pick<Data, 'backups' | 'backupHistory'>) => {
  const rman = new Set(d.backupHistory.map((h) => h.database));
  return d.backups.filter((b) => !rman.has(b.database) && b.intervalMs === null);
};

const DATA_TONE = {
  ok: 'ok',
  new: 'none',
  log: 'ok',
  late: 'warn',
  failed: 'warn',
  old: 'bad',
  missing: 'bad',
} as const satisfies Record<ReturnType<typeof backupState>, Tone>;

export function continuityView(d: Data, why: (metric: WhyMetric) => string | null): ContinuityView {
  const now = Date.parse(d.generatedAt);
  const checks = [...backupChecks(d, why, now), ...standbyChecks(d.standbys, why, now)];
  const backups = checks.filter((c) => !c.key.startsWith('standby'));
  return {
    tone: verdictTone(checks),
    headline: headline(
      backups,
      checks.filter((c) => c.key.startsWith('standby')),
      d.standbys,
    ),
    source: d.instance.name,
    nodes: [...backupNodes(d, now), ...standbyNodes(d.standbys, now)],
    checks,
  };
}

export type WhyMetric = 'db_backup_age_ms' | 'db_standby_count' | 'db_routine_count';

/** Item neutro não muda a resposta; só itens neutros também não confirmam nada. */
function verdictTone(checks: readonly Check[]): Tone {
  const counted = checks.map((c) => c.tone).filter((t) => t !== 'none');
  return counted.length ? worst(counted) : 'unknown';
}

function headline(
  backups: readonly Check[],
  standby: readonly Check[],
  standbys: Data['standbys'],
): string {
  const [b, s] = [verdictTone(backups), verdictTone(standby)];
  const bad = (t: Tone) => t === 'bad' || t === 'warn';
  if (bad(b) && bad(s)) return 'O backup e o banco de reserva precisam de atenção';
  if (bad(b)) return 'O backup precisa de atenção';
  if (bad(s)) return 'O banco de reserva precisa de atenção';
  const backup =
    b === 'ok'
      ? 'Backup em dia'
      : backups.some((c) => c.tone === 'none')
        ? 'Aguardando o primeiro backup'
        : null;
  if (standbys?.length === 0) {
    return backup
      ? `${backup}; nenhum banco de reserva encontrado`
      : 'Ainda não dá para confirmar o backup';
  }
  if (s === 'ok') {
    return backup
      ? `${backup} e banco de reserva com dados recentes`
      : 'Banco de reserva com dados recentes; falta verificar o backup';
  }
  return backup
    ? `${backup}; falta verificar o banco de reserva`
    : 'Ainda não dá para confirmar o backup nem o banco de reserva';
}

function backupChecks(d: Data, why: (m: WhyMetric) => string | null, now: number): Check[] {
  const scripts = scriptBackups(d);
  const scriptWorks = scripts.some((b) => b.recorded);
  const out: Check[] = [];
  for (const h of d.backupHistory) {
    const b = d.backups.find((x) => x.database === h.database);
    out.push(...rmanChecks(h, b, scriptWorks, now, d.backupHistory.length > 1));
  }
  // Como na DB-013: backup por script que funciona explica o RMAN vazio.
  for (const b of scriptWorks ? [] : emptyRman(d)) {
    const state = backupState(b);
    out.push({
      key: `rman:${b.database}`,
      tone: DATA_TONE[state],
      title: state === 'new' ? 'Aguardando o primeiro backup' : 'Nenhum backup encontrado',
      detail: `O histórico do RMAN de ${b.database} não tem backup completo nem incremental. Cópia feita por fora dele (da máquina virtual, por exemplo) não aparece aqui.`,
    });
  }
  for (const b of scripts) {
    const state = backupState(b);
    const text = {
      ok: 'em dia',
      log: 'em dia',
      new: 'aguardando o primeiro backup',
      late: 'com backup atrasado',
      failed: 'falhou na última vez',
      old: 'com backup muito atrasado',
      missing: 'sem nenhum backup registrado',
    }[state];
    out.push({
      key: `script:${b.database}`,
      tone: DATA_TONE[state],
      title: `Rotina de backup ${b.database} ${text}`,
      detail: b.recorded
        ? `Último ${ago(b.ageMs)}. O esperado é ${paceText(b.intervalMs)}.`
        : 'O agente ainda não recebeu o aviso de um backup terminado.',
    });
  }
  if (out.length === 0) {
    out.push({
      key: 'backup',
      tone: 'unknown',
      title: 'Backup não verificado',
      detail:
        why('db_backup_age_ms') ??
        'Não há leitura recente. Se o backup é feito por script, ligue o acompanhamento no servidor do agente: sudo /opt/advisor-agent/bin/advisor-agent backup setup',
    });
  }
  return out;
}

function rmanChecks(
  h: BackupHistory,
  b: BackupStatus | undefined,
  scriptWorks: boolean,
  now: number,
  many: boolean,
): Check[] {
  const of = many ? ` de ${h.database}` : '';
  const key = `rman:${h.database}`;
  if (!b) {
    return [
      {
        key,
        tone: 'unknown',
        title: `Backup dos dados${of} não verificado`,
        detail:
          'O histórico deste banco não mostra backup completo nem incremental. Com um banco de reserva, o backup pode estar sendo feito nele, e isso não aparece aqui.',
      },
    ];
  }
  const state = backupState(b);
  if (state === 'missing' && scriptWorks) return [];
  const out: Check[] = [];
  const data = h.kinds.filter((k) => k.kind !== 'log');
  const newest = [...data].sort((x, y) => y.finishedAt.localeCompare(x.finishedAt))[0];
  const dataTone = DATA_TONE[state];
  out.push({
    key,
    tone: dataTone,
    title: {
      ok: `Backup dos dados${of} em dia`,
      log: `Backup dos dados${of} em dia`,
      new: `Aguardando o primeiro backup${of}`,
      late: `Backup dos dados${of} atrasado`,
      failed: `O último backup${of} falhou`,
      old: `Backup dos dados${of} muito atrasado`,
      missing: `Nenhum backup dos dados${of}`,
    }[state],
    detail: newest
      ? `O último ${newest.kind === 'full' ? 'completo' : 'incremental'} terminou ${ago(now - Date.parse(newest.finishedAt))} (${formatStamp(Date.parse(newest.finishedAt))})${newest.durationMs === null ? '' : ` e levou ${shortDuration(newest.durationMs)}`}. ${paceSentence(b.intervalMs)}`
      : 'O histórico do RMAN não tem backup completo nem incremental.',
  });
  if (b.logAgeMs !== null) {
    const limit = backupLogLimitMs(b.logIntervalMs);
    // A conta da regra: o log só é avaliado quando os dados estão em dia; aqui ele aparece sempre.
    const late = b.logAgeMs >= limit;
    out.push({
      key: `${key}:log`,
      tone: late ? 'warn' : 'ok',
      title: late
        ? `Arquivos de log${of} sem backup recente`
        : `Backup dos arquivos de log${of} em dia`,
      detail: `Último ${ago(b.logAgeMs)}. ${paceSentence(b.logIntervalMs)} Avisamos a partir de ${formatUptime(limit)}.`,
    });
  }
  if (h.failures24h !== null) {
    const n = h.failures24h;
    out.push({
      key: `${key}:erros`,
      // O último terminou bem: a falha já foi superada, e o fato continua escrito.
      tone: n === 0 ? 'ok' : state === 'failed' ? 'warn' : 'none',
      title:
        n === 0
          ? `Nenhum backup${of} com erro`
          : `${n} ${n === 1 ? 'backup' : 'backups'}${of} com erro nas últimas 24 h`,
      detail:
        n === 0
          ? 'Nenhum erro registrado nas últimas 24 h.'
          : state === 'failed'
            ? 'O mais recente terminou com erro: veja o motivo no log do RMAN.'
            : 'O mais recente terminou bem.',
    });
  }
  return out;
}

const paceSentence = (ms: number | null) => {
  const pace = paceText(ms);
  return pace ? `Costuma rodar ${pace}.` : 'Ainda não há histórico para saber o ritmo.';
};

function backupNodes(d: Data, now: number): FlowNode[] {
  const scripts = scriptBackups(d);
  if (d.backupHistory.length === 0) {
    const last = [...scripts].filter((b) => b.recorded).sort((x, y) => x.ageMs - y.ageMs)[0];
    if (last) {
      return [
        {
          key: 'script',
          tone: DATA_TONE[backupState(last)],
          title: 'Backup por script',
          pace: paceText(last.intervalMs),
          value: ago(last.ageMs),
          detail: last.database,
        },
      ];
    }
    const empty = emptyRman(d)[0] ?? scripts[0];
    return (['full', 'incremental'] as const).map((kind) => ({
      key: kind,
      tone: empty ? DATA_TONE[backupState(empty)] : 'unknown',
      title: KIND_TITLE[kind],
      pace: null,
      value: empty ? 'nenhum' : 'não verificado',
      detail: empty ? 'nenhum no histórico lido' : 'veja o motivo em "Está tudo bem?"',
    }));
  }
  const many = d.backupHistory.length > 1;
  return d.backupHistory.flatMap((h) => {
    const b = d.backups.find((x) => x.database === h.database);
    const state = b ? DATA_TONE[backupState(b)] : 'unknown';
    return (['full', 'incremental'] as const).map((kind): FlowNode => {
      const k = h.kinds.find((x) => x.kind === kind);
      const title = KIND_TITLE[kind] + (many ? ` · ${h.database}` : '');
      if (!k) {
        return {
          key: `${h.database}:${kind}`,
          tone: 'none',
          title,
          pace: null,
          value: 'nenhum',
          detail: 'nenhum no histórico lido',
        };
      }
      const age = now - Date.parse(k.finishedAt);
      // Este tipo passou do próprio ritmo, mas o outro cobre os dados: fato, não confirmação.
      const slow = age >= (k.intervalMs ?? 0) + BACKUP_LIMITS.slackMs && k.intervalMs !== null;
      return {
        key: `${h.database}:${kind}`,
        tone: state === 'ok' && slow ? 'none' : state,
        title,
        pace: paceText(k.intervalMs),
        value: ago(age),
        detail: [
          `terminou ${formatStamp(Date.parse(k.finishedAt))}`,
          ...(k.durationMs === null ? [] : [`levou ${shortDuration(k.durationMs)}`]),
          ...(slow ? ['mais tempo que o costume'] : []),
        ].join(' · '),
      };
    });
  });
}

const KIND_TITLE = { full: 'Backup completo', incremental: 'Backup incremental' } as const;
const STANDBY_TONE = { ok: 'ok', late: 'warn', very_late: 'bad', unknown: 'unknown' } as const;
const NO_STANDBY =
  'O banco principal não tem destino de reserva configurado. Se a cópia é levada por um script próprio, ela não aparece aqui.';

/** Só a hora quando é de hoje. */
const shortStamp = (ms: number, now: number) =>
  new Date(ms).toDateString() === new Date(now).toDateString() ? formatTime(ms) : formatStamp(ms);

function standbyNodes(standbys: Data['standbys'], now: number): FlowNode[] {
  if (!standbys?.length) {
    return [
      {
        key: 'standby',
        tone: standbys ? 'none' : 'unknown',
        title: 'Banco de reserva (DR)',
        pace: null,
        value: standbys ? 'nenhum encontrado' : 'não verificado',
        detail: standbys ? 'sem destino configurado' : 'veja o motivo em "Está tudo bem?"',
      },
    ];
  }
  return standbys.map((s) => ({
    key: `standby:${s.name}`,
    tone: standbyTone(s),
    title: 'Banco de reserva (DR)',
    pace: paceText(s.intervalMs),
    value: s.appliedUntil
      ? `dados até ${shortStamp(Date.parse(s.appliedUntil), now)}`
      : 'não verificado',
    detail: s.lagMs === null ? s.name : `${lagText(s.lagMs)} · ${s.name}`,
  }));
}

/** Envio com erro nunca fica verde, mesmo antes de a defasagem passar do limite. */
function standbyTone(s: StandbyStatus): Tone {
  const tone = STANDBY_TONE[standbyState(s)];
  return tone === 'ok' && s.destinationOk === false ? 'warn' : tone;
}

const lagText = (ms: number) =>
  ms < 60_000 ? 'menos de 1 min de defasagem' : `${formatUptime(ms)} de defasagem`;

function standbyChecks(
  standbys: Data['standbys'],
  why: (m: WhyMetric) => string | null,
  now: number,
): Check[] {
  if (standbys === null) {
    return [
      {
        key: 'standby',
        tone: 'unknown',
        title: 'Banco de reserva não verificado',
        detail: why('db_standby_count') ?? 'Não há leitura recente do banco de reserva.',
      },
    ];
  }
  if (standbys.length === 0) {
    return [
      {
        key: 'standby',
        tone: 'none',
        title: 'Nenhum banco de reserva encontrado',
        detail: NO_STANDBY,
      },
    ];
  }
  const many = standbys.length > 1;
  return standbys.flatMap((s): Check[] => {
    const of = many ? ` ${s.name}` : '';
    const state = standbyState(s);
    const { warnMs, highMs } = standbyLimits(s);
    const out: Check[] = [
      {
        key: `standby:${s.name}:dados`,
        tone: STANDBY_TONE[state],
        title: {
          ok: `Banco de reserva${of} com dados recentes`,
          late: `Banco de reserva${of} defasado`,
          very_late: `Banco de reserva${of} muito defasado`,
          unknown: `Dados do banco de reserva${of} não verificados`,
        }[state],
        detail:
          s.lagMs === null
            ? 'O banco principal conhece este destino, mas não informa até quando os dados foram aplicados.'
            : `Tem os dados da produção até ${shortStamp(Date.parse(s.appliedUntil!), now)} (${lagText(s.lagMs)}). Avisamos a partir de ${formatUptime(warnMs)}; grave a partir de ${formatUptime(highMs)}.${s.plannedDelayMs ? ` Inclui o atraso combinado de ${formatUptime(s.plannedDelayMs)}.` : ''}`,
      },
    ];
    if (s.destinationOk !== null || s.lastSyncAt) {
      const sync = s.lastSyncAt
        ? `O último arquivo de log chegou ${ago(now - Date.parse(s.lastSyncAt))}. ${paceSentence(s.intervalMs)}`
        : 'Sem registro do último arquivo recebido.';
      out.push({
        key: `standby:${s.name}:envio`,
        tone: s.destinationOk === null ? 'none' : s.destinationOk ? 'ok' : 'warn',
        title:
          s.destinationOk === null
            ? `Último recebimento do banco de reserva${of}`
            : s.destinationOk
              ? `Envio para o banco de reserva${of} funcionando`
              : `Envio para o banco de reserva${of} com erro ou desligado`,
        detail: sync,
      });
    }
    return out;
  });
}

/** Gráfico da defasagem em minutos ou horas inteiras, com os dois limites daquele banco. */
export function lagChart(
  s: DashboardSeries,
  standby: StandbyStatus | undefined,
): { series: DashboardSeries[]; options: ChartOptions } {
  const limits = standby ? standbyLimits(standby) : null;
  const top = Math.max(limits?.highMs ?? 0, ...s.points.map(([, v]) => v ?? 0));
  const unit = top > 72 * HOUR ? DAY : top > 5 * HOUR ? HOUR : 60_000;
  const steps = unit === 60_000 ? [5, 15, 30, 60] : [1, 2, 3, 6, 12, 24];
  const interval = steps.find((n) => top / unit / n <= 6) ?? Math.ceil(top / unit / 6 / 10) * 10;
  return {
    series: [
      { ...s, unit: 'count', points: s.points.map(([t, v]) => [t, v === null ? null : v / unit]) },
    ],
    options: {
      format: (v) => (v * unit > 0 && v * unit < 60_000 ? '< 1 min' : formatUptime(v * unit)),
      axis: { interval, max: Math.max(1, Math.ceil((top * 1.05) / unit / interval)) * interval },
      keepLimits: true,
      limits: limits
        ? [
            { value: limits.warnMs / unit, label: 'Atenção', tone: 'warning' },
            { value: limits.highMs / unit, label: 'Grave', tone: 'danger' },
          ]
        : [],
    },
  };
}

/* ------------------------------------------------------------------------------------- Rotinas */

const ROUTINE_TEXT: Record<RoutineCondition, { tone: Tone; text: string }> = {
  broken: { tone: 'bad', text: 'Parada pelo banco após falhas' },
  very_late: { tone: 'bad', text: 'Muito atrasada' },
  failed: { tone: 'warn', text: 'Falhou na última vez' },
  late: { tone: 'warn', text: 'Atrasada' },
  running: { tone: 'ok', text: 'Rodando agora' },
  ok: { tone: 'ok', text: 'Em dia' },
  waiting: { tone: 'none', text: 'Sem execução registrada' },
  completed: { tone: 'none', text: 'Concluída, não roda mais' },
  disabled: { tone: 'none', text: 'Desativada' },
};

export interface RoutineRow {
  key: string;
  name: string;
  database: string | null;
  tone: Tone;
  status: string;
  /** Falhas do dia quando a situação não as conta. */
  extra: string | null;
  last: string;
  duration: string;
  next: string;
}

export interface RoutinesView {
  tone: Tone;
  headline: string;
  rows: RoutineRow[];
  /** Agendadas no banco que não vieram na lista (o agente manda até 20 por banco). */
  hidden: number;
}

const shortDuration = (ms: number) =>
  ms < 1000 ? 'menos de 1 s' : ms < HOUR ? formatDurationMs(ms) : formatUptime(ms);

export function routinesView(
  r: NonNullable<InstanceDashboard['routines']>,
  now: number,
): RoutinesView {
  const many = new Set(r.items.map((i) => i.database)).size > 1;
  const items = r.items.map((i) => ({ i, condition: routineCondition(i) }));
  const problems = items.filter((x) => isRoutineProblem(x.condition)).length;
  const serious = items.some((x) => ROUTINE_TEXT[x.condition].tone === 'bad');
  const confirmed = items.some((x) => ROUTINE_TEXT[x.condition].tone === 'ok');
  return {
    tone: problems ? (serious ? 'bad' : 'warn') : confirmed ? 'ok' : 'none',
    headline:
      r.total === 0
        ? 'Nenhuma rotina agendada neste banco'
        : problems
          ? `${problems} de ${r.total} ${r.total === 1 ? 'rotina precisa' : 'rotinas'}${r.total === 1 ? '' : problems === 1 ? ' precisa' : ' precisam'} de atenção`
          : confirmed
            ? 'Nenhuma rotina com falha ou atraso'
            : 'Nenhuma rotina ativa com execução registrada',
    rows: items.map(({ i, condition }) => routineRow(i, condition, many, now)),
    hidden: Math.max(0, r.total - r.items.length),
  };
}

function routineRow(
  i: RoutineStatus,
  condition: RoutineCondition,
  many: boolean,
  now: number,
): RoutineRow {
  const { tone, text } = ROUTINE_TEXT[condition];
  const n = i.failures24h ?? 0;
  const next = i.nextRunAt ? Date.parse(i.nextRunAt) : null;
  const off = condition === 'disabled' || condition === 'broken' || condition === 'completed';
  return {
    key: `${i.database} ${i.name}`,
    name: i.name,
    database: many ? i.database : null,
    tone,
    status: text,
    extra: n > 0 ? `${n} ${n === 1 ? 'falha' : 'falhas'} em 24 h` : null,
    last: i.lastRunAt
      ? `${ago(now - Date.parse(i.lastRunAt))} (${formatStamp(Date.parse(i.lastRunAt))})`
      : 'sem registro',
    duration: i.durationMs === null ? 'sem registro' : shortDuration(i.durationMs),
    next: off
      ? 'não vai rodar'
      : condition === 'running'
        ? 'rodando agora'
        : i.delayMs !== null && i.delayMs >= 60_000
          ? `devia ter rodado há ${formatUptime(i.delayMs)}`
          : next === null
            ? 'sem horário marcado'
            : next - now < 60_000
              ? 'a qualquer momento'
              : `em ${formatUptime(next - now)} (${formatStamp(next)})`,
  };
}
