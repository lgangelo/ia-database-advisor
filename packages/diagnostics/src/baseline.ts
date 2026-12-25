import type { MetricName } from '@advisor/contracts';
import { normalizePoints, sliceSeries } from './series';
import type {
  BaselineLookup,
  BaselineSpec,
  BaselineView,
  HistoryPoint,
  BaselineValue,
  EpochMs,
  EvidenceInput,
  Point,
  ExpectedCollector,
  RuleBaseline,
  Series,
} from './types';

/**
 * Linha de base histórica (E11-12, T-105). Para cada regra que declara `baseline`, o mesmo
 * cálculo da regra roda em **janelas comparáveis** do passado: a mesma hora do relógio no
 * mesmo dia da semana das semanas anteriores (`weekly`) e, sem semanas suficientes, a mesma
 * hora dos dias anteriores (`daily`). O valor de cada assunto é a mediana entre as janelas.
 * Sem janelas suficientes, não há baseline: a regra usa só o limiar fixo e diz isso.
 *
 * Todos os valores abaixo são provisórios (T-105). `weeks` cabe na retenção padrão do
 * VictoriaMetrics (30 dias, `VM_RETENTION`): janela fora da retenção só volta vazia.
 */
export const BASELINE_SETTINGS = {
  /** Granularidade da hora comparável: as janelas terminam no fim da hora cheia atual. */
  slotMs: 60 * 60_000,
  weeks: 4,
  days: 6,
  minWeeklyWindows: 2,
  minDailyWindows: 3,
} as const;

const DAY_MS = 24 * 60 * 60_000;
const WEEK_MS = 7 * DAY_MS;

export interface ComparableWindow {
  readonly kind: 'weekly' | 'daily';
  /** 1 = semana (ou dia) anterior. */
  readonly back: number;
  readonly start: EpochMs;
  readonly end: EpochMs;
}

/** Fim da hora cheia que contém `windowEnd`: chave do cache e âncora das janelas. */
export function baselineSlotEnd(windowEnd: EpochMs, slotMs = BASELINE_SETTINGS.slotMs): EpochMs {
  return Math.floor(windowEnd / slotMs) * slotMs + slotMs;
}

/**
 * Janelas comparáveis de `spanMs` terminando no fim da hora atual, deslocadas de semanas
 * (1..weeks) e de dias (1..days; o dia 7 seria a semana 1).
 */
export function comparableWindows(
  windowEnd: EpochMs,
  spanMs: number,
  settings: typeof BASELINE_SETTINGS = BASELINE_SETTINGS,
): ComparableWindow[] {
  const slotEnd = baselineSlotEnd(windowEnd, settings.slotMs);
  const at = (kind: ComparableWindow['kind'], back: number, step: number): ComparableWindow => ({
    kind,
    back,
    start: slotEnd - back * step - spanMs,
    end: slotEnd - back * step,
  });
  return [
    ...Array.from({ length: settings.weeks }, (_, i) => at('weekly', i + 1, WEEK_MS)),
    ...Array.from({ length: settings.days }, (_, i) => at('daily', i + 1, DAY_MS)),
  ];
}

export function median(values: readonly number[]): number {
  const s = [...values].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

/** Quantil por interpolação linear (q entre 0 e 1). */
export function quantile(values: readonly number[], q: number): number {
  const s = [...values].sort((a, b) => a - b);
  if (!s.length) return Number.NaN;
  const pos = (s.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return s[lo]! + (s[hi]! - s[lo]!) * (pos - lo);
}

export interface WindowSummary {
  readonly window: ComparableWindow;
  readonly values: Readonly<Record<string, number>>;
}

/** Roda o `summarize` da regra numa janela comparável. Função pura. */
export function summarizeWindow(
  spec: BaselineSpec,
  window: ComparableWindow,
  series: readonly {
    readonly metric: MetricName;
    readonly labels?: Readonly<Record<string, string>>;
    readonly samples: readonly Point[];
  }[],
  params: Readonly<Record<string, number>>,
  expectedCollectors: readonly ExpectedCollector[] = [],
): WindowSummary {
  const all: Series[] = series
    .filter((s) => spec.metrics.includes(s.metric))
    .map((s) => ({ metric: s.metric, labels: s.labels ?? {}, points: normalizePoints(s.samples) }));
  const view: BaselineView = {
    windowStart: window.start,
    windowEnd: window.end,
    params,
    expectedCollectors,
    series: (metric) =>
      all.filter((s) => s.metric === metric).map((s) => sliceSeries(s, window.start, window.end)),
  };
  const values = Object.fromEntries(
    Object.entries(spec.summarize(view)).filter(([, v]) => Number.isFinite(v)),
  );
  return { window, values };
}

/**
 * Junta as janelas: por assunto, mediana das semanais quando há `minWeeklyWindows`; senão das
 * diárias quando há `minDailyWindows`; senão o assunto fica sem baseline.
 */
export function aggregateBaseline(
  slotEnd: EpochMs,
  summaries: readonly WindowSummary[],
  settings: typeof BASELINE_SETTINGS = BASELINE_SETTINGS,
): RuleBaseline {
  const subjects = new Set(summaries.flatMap((s) => Object.keys(s.values)));
  const out: Record<string, BaselineValue> = {};
  const history: Record<string, HistoryPoint[]> = {};
  for (const subject of subjects) {
    history[subject] = summaries
      .filter((s) => s.values[subject] !== undefined)
      .map((s) => ({
        daysBack: s.window.back * (s.window.kind === 'weekly' ? 7 : 1),
        value: s.values[subject]!,
      }))
      .sort((a, b) => a.daysBack - b.daysBack);
    const of = (kind: ComparableWindow['kind']) =>
      summaries
        .filter((s) => s.window.kind === kind && s.values[subject] !== undefined)
        .map((s) => s.values[subject]!);
    const weekly = of('weekly');
    const daily = of('daily');
    if (weekly.length >= settings.minWeeklyWindows) {
      out[subject] = { value: median(weekly), kind: 'weekly', windows: weekly.length };
    } else if (daily.length >= settings.minDailyWindows) {
      out[subject] = { value: median(daily), kind: 'daily', windows: daily.length };
    }
  }
  const count = (kind: ComparableWindow['kind']) =>
    summaries.filter((s) => s.window.kind === kind && Object.keys(s.values).length > 0).length;
  return {
    slotEnd,
    subjects: out,
    history,
    weeklyWindows: count('weekly'),
    dailyWindows: count('daily'),
  };
}

/** Texto para a evidência quando o assunto não tem baseline. */
export function missingBaselineReason(
  b: RuleBaseline | undefined,
  settings: typeof BASELINE_SETTINGS = BASELINE_SETTINGS,
): string {
  if (!b) return 'linha de base histórica indisponível nesta avaliação';
  if (b.error) return `linha de base histórica indisponível: ${b.error}`;
  return `histórico insuficiente: ${b.weeklyWindows} janela(s) semanal(is) e ${b.dailyWindows} diária(s) com dados na mesma hora (mínimo ${settings.minWeeklyWindows} semanais ou ${settings.minDailyWindows} diárias)`;
}

/**
 * Limiar efetivo: o fixo é o piso; a baseline só sobe o limiar (fator × nível habitual),
 * até `maxRaise` × o fixo, para um problema crônico não sumir por completo.
 */
export function baselineThreshold(
  fixed: number,
  baseline: number | null,
  factor: number,
  maxRaise: number,
): number {
  if (baseline === null) return fixed;
  return Math.min(Math.max(fixed, factor * baseline), fixed * Math.max(maxRaise, 1));
}

/**
 * Evidência da linha de base: de onde veio o nível habitual e qual limiar valeu, ou por que
 * não houve linha de base (e o limiar fixo valeu).
 */
export function baselineEvidence(
  lookup: BaselineLookup,
  effectiveThreshold: number,
  fixedThreshold: number | null,
  extra: Readonly<Record<string, number | string | boolean | null>> = {},
): EvidenceInput {
  if (!lookup.available) {
    return {
      kind: 'threshold',
      description: `Sem linha de base histórica (${lookup.reason}): vale o limiar fixo.`,
      values: { baselineAvailable: false, fixedThreshold, effectiveThreshold, ...extra },
    };
  }
  const where =
    lookup.kind === 'weekly'
      ? 'mesma hora e dia da semana nas semanas anteriores'
      : 'mesma hora nos dias anteriores';
  return {
    kind: 'threshold',
    description: `Linha de base histórica: mediana de ${lookup.windows} janela(s) comparável(is) (${where}).`,
    values: {
      baselineAvailable: true,
      baselineKind: lookup.kind,
      baselineWindows: lookup.windows,
      usualLevel: lookup.value,
      fixedThreshold,
      effectiveThreshold,
      ...extra,
    },
  };
}
