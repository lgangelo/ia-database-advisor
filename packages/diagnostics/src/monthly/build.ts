import {
  type BackupState,
  type DatabaseInstance,
  type FindingSeverity,
  MONTHLY_SUMMARY_VERSION,
  type MonthlyAttention,
  type MonthlyBackups,
  type MonthlyBank,
  type MonthlySummary,
  type MonthlyTotals,
  plainFinding,
  SUMMARY_TIME_ZONE,
} from '@advisor/contracts';
import { coverageLevel } from '../report/build';
import { dayOf, daysBetween, dayStart } from './calendar';
import type { DayReading } from './day';

/** Montagem do resumo mensal (T-168), sem E/S: só soma o que foi medido e gravado. */

export interface SummaryBank {
  id: string;
  name: string;
  engine: DatabaseInstance['engine'];
  environment: DatabaseInstance['environment'];
  createdMs: number;
  /** Leituras do mês, por dia (`AAAA-MM-DD`). */
  days: ReadonlyMap<string, DayReading>;
}

/** Contas de problemas do mês, feitas pelas datas gravadas: não dependem de quando o mês fecha. */
export interface MonthProblems {
  opened: number;
  resolved: number;
  openAtEnd: number;
  meanResolveMs: number | null;
  suppressed: number;
}

export interface OpenProblem {
  id: string;
  ruleId: string;
  title: string;
  summary: string;
  subject: string;
  recommendation: string;
  severity: FindingSeverity;
  where: string;
  firstSeenAt: string;
  acknowledged: boolean;
}

export interface SummaryInput {
  month: string;
  organizationName: string;
  closed: boolean;
  generatedAt: Date;
  startMs: number;
  endMs: number;
  /** Fim (exclusivo) do último dia que já podia ter leitura. */
  measuredUntilMs: number;
  banks: readonly SummaryBank[];
  problems: MonthProblems;
  /** Em aberto no fim do mês, do mais grave ao mais antigo. */
  open: readonly OpenProblem[];
  previous: MonthlySummary | null;
}

const MAX_ATTENTION = 3;
const MAX_WHERE = 3;
const MAX_WORST = 5;
/** Do pior ao melhor; `ok` e `new` não são problema. */
const BAD_BACKUPS: readonly BackupState[] = ['missing', 'old', 'failed', 'late', 'log'];

const sum = (list: readonly number[]) => list.reduce((a, b) => a + b, 0);

function sizeOf(days: readonly (readonly [string, DayReading])[]): MonthlyBank['size'] {
  const measured = days.filter(([, d]) => Object.keys(d.sizes).length > 0);
  const last = measured.at(-1);
  if (!last) return null;
  // Banco de dados criado no meio do mês só conta o que cresceu depois de aparecer (como em growthOf).
  const first = new Map<string, number>();
  const end = new Map<string, number>();
  for (const [, d] of measured) {
    for (const [db, [a, b]] of Object.entries(d.sizes)) {
      if (!first.has(db)) first.set(db, a);
      end.set(db, b);
    }
  }
  return {
    bytes: sum(Object.values(last[1].sizes).map(([, b]) => b)),
    day: last[0],
    growthBytes: measured.length > 1 ? sum([...first].map(([db, a]) => end.get(db)! - a)) : null,
    since: measured[0]![0],
  };
}

function backupsOf(days: readonly (readonly [string, DayReading])[]): MonthlyBackups | null {
  const checked = days.flatMap(([day, d]) => (d.backups ? [{ day, items: d.backups }] : []));
  const last = checked.at(-1);
  if (!last) return null;
  const bad = (items: { state: BackupState }[]) => items.some((b) => BAD_BACKUPS.includes(b.state));
  return {
    day: last.day,
    total: last.items.length,
    ok: last.items.filter((b) => b.state === 'ok').length,
    fresh: last.items.filter((b) => b.state === 'new').length,
    worst: last.items
      .filter((b) => BAD_BACKUPS.includes(b.state))
      .sort(
        (a, b) =>
          BAD_BACKUPS.indexOf(a.state) - BAD_BACKUPS.indexOf(b.state) ||
          a.name.localeCompare(b.name),
      )
      .slice(0, MAX_WORST),
    daysChecked: checked.length,
    daysBad: checked.filter((c) => bad(c.items)).length,
  };
}

function bankOf(b: SummaryBank, input: SummaryInput): MonthlyBank {
  const fromMs = Math.max(input.startMs, b.createdMs);
  const expectedMs = Math.max(0, input.measuredUntilMs - fromMs);
  const expectedDays =
    expectedMs > 0 ? daysBetween(dayOf(fromMs), dayOf(input.measuredUntilMs)) : [];
  const days = expectedDays.flatMap((day) => {
    const d = b.days.get(day);
    return d ? [[day, d] as const] : [];
  });
  const observedMs = sum(days.map(([, d]) => d.observedMs));
  const ratio = expectedMs > 0 ? Math.min(1, observedMs / expectedMs) : null;
  const seen = days.filter(([, d]) => d.upSamples > 0);
  const seenMs = sum(seen.map(([, d]) => d.observedMs));
  const downMs = sum(seen.map(([, d]) => d.downMs));
  const lastSampleMs = days.reduce<number | null>((m, [, d]) => d.lastSampleMs ?? m, null);
  return {
    id: b.id,
    name: b.name,
    engine: b.engine,
    environment: b.environment,
    addedOn: b.createdMs > input.startMs ? dayOf(b.createdMs) : null,
    coverage: {
      level: coverageLevel(observedMs, ratio),
      ratio,
      observedMs,
      unreadDays: expectedDays.length - days.length,
      lastSampleAt: lastSampleMs === null ? null : new Date(lastSampleMs).toISOString(),
    },
    uptime: seenMs > 0 ? { ratio: Math.max(0, 1 - downMs / seenMs), downMs } : null,
    size: sizeOf(days),
    backups: backupsOf(days),
  };
}

function totalsOf(banks: readonly MonthlyBank[], p: MonthProblems): MonthlyTotals {
  const up = banks.flatMap((b) => (b.uptime ? [{ ...b.uptime, ms: b.coverage.observedMs }] : []));
  const sizes = banks.flatMap((b) => (b.size ? [b.size] : []));
  const growth = sizes.flatMap((s) => (s.growthBytes === null ? [] : [s.growthBytes]));
  const upMs = sum(up.map((u) => u.ms));
  return {
    opened: p.opened,
    resolved: p.resolved,
    openAtEnd: p.openAtEnd,
    meanResolveMs: p.meanResolveMs,
    downMs: up.length ? sum(up.map((u) => u.downMs)) : null,
    uptimeRatio: upMs > 0 ? sum(up.map((u) => u.ratio * u.ms)) / upMs : null,
    sizeBytes: sizes.length ? sum(sizes.map((s) => s.bytes)) : null,
    growthBytes: growth.length ? sum(growth) : null,
    banks: banks.length,
    complete: banks.length > 0 && banks.every((b) => !b.addedOn && b.coverage.level === 'good'),
  };
}

/** Problemas iguais em vários bancos viram um ponto só, com a orientação do caso mais grave. */
export function attentionOf(open: readonly OpenProblem[]): MonthlyAttention[] {
  const groups = new Map<string, OpenProblem[]>();
  for (const f of open) {
    const { title } = plainFinding(f);
    const key = `${f.ruleId}|${title}`;
    groups.set(key, [...(groups.get(key) ?? []), f]);
  }
  return [...groups.values()].slice(0, MAX_ATTENTION).map((group) => {
    const worst = group[0]!;
    const where = [...new Set(group.map((f) => f.where))];
    return {
      ...plainFinding(worst),
      action: worst.recommendation,
      severity: worst.severity,
      where: where.slice(0, MAX_WHERE),
      more: Math.max(0, where.length - MAX_WHERE),
      since: group.reduce((m, f) => (f.firstSeenAt < m ? f.firstSeenAt : m), worst.firstSeenAt),
      acknowledged: group.every((f) => f.acknowledged),
      findingId: worst.id,
    };
  });
}

/** O que pede leitura primeiro: sem dado ou pior tempo no ar, depois o nome. */
const order = (a: MonthlyBank, b: MonthlyBank) =>
  (a.uptime?.ratio ?? -1) - (b.uptime?.ratio ?? -1) || a.name.localeCompare(b.name, 'pt-BR');

export function buildMonthlySummary(input: SummaryInput): MonthlySummary {
  const banks = input.banks.map((b) => bankOf(b, input)).sort(order);
  const { previous } = input;
  return {
    version: MONTHLY_SUMMARY_VERSION,
    month: input.month,
    timeZone: SUMMARY_TIME_ZONE,
    organizationName: input.organizationName,
    closed: input.closed,
    generatedAt: input.generatedAt.toISOString(),
    startMs: input.startMs,
    endMs: input.endMs,
    measuredUntilMs: input.measuredUntilMs,
    totals: totalsOf(banks, input.problems),
    suppressed: input.problems.suppressed,
    // Mês pela metade contra mês inteiro sempre pareceria melhora: só o encerrado se compara.
    previous: input.closed && previous ? { month: previous.month, ...previous.totals } : null,
    attention: attentionOf(input.open),
    banks,
  };
}

/** Primeiro instante depois do último dia cuja leitura já pode ser feita. */
export const measurableUntil = (nowMs: number, settleMs: number) =>
  dayStart(dayOf(nowMs - settleMs));
