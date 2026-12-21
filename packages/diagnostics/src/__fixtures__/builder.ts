import type { EvaluationInput } from '../series';

/** Fim de janela fixo para os testes: 2026-12-20T12:00:00Z. */
export const END = Date.UTC(2026, 11, 20, 12, 0, 0);
export const SEC = 1000;
export const MIN = 60 * SEC;

type SeriesInput = EvaluationInput['series'][number];

/**
 * Série com uma amostra a cada `stepMs`, terminando em `end`. `null` em `values`
 * representa coleta ausente (nenhum ponto naquele instante).
 */
export function series(
  metric: SeriesInput['metric'],
  values: readonly (number | null)[],
  opts: { labels?: Record<string, string>; stepMs?: number; end?: number } = {},
): SeriesInput {
  const step = opts.stepMs ?? 15 * SEC;
  const end = opts.end ?? END;
  const start = end - step * (values.length - 1);
  const samples = values.flatMap((v, i) => (v === null ? [] : [{ t: start + i * step, v }]));
  return { metric, labels: opts.labels ?? {}, samples };
}

export function input(
  partial: Partial<EvaluationInput> & Pick<EvaluationInput, 'series'>,
): EvaluationInput {
  return {
    instance: { instanceId: 'inst-1', engine: 'sqlserver', capabilities: [] },
    windowEnd: END,
    ...partial,
  };
}

export function repeat(v: number | null, n: number): (number | null)[] {
  return Array.from({ length: n }, () => v);
}

/** Linha de base pronta (o que o avaliador calcularia das janelas comparáveis). */
export function baselineOf(
  subjects: Record<string, number>,
  opts: { kind?: 'weekly' | 'daily'; windows?: number } = {},
): import('../types').RuleBaseline {
  const kind = opts.kind ?? 'weekly';
  const windows = opts.windows ?? 4;
  return {
    slotEnd: END,
    subjects: Object.fromEntries(
      Object.entries(subjects).map(([s, value]) => [s, { value, kind, windows }]),
    ),
    weeklyWindows: kind === 'weekly' ? windows : 0,
    dailyWindows: kind === 'daily' ? windows : 0,
  };
}
