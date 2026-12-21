import { describe, expect, it } from 'vitest';
import { END, MIN, series } from './__fixtures__/builder';
import {
  aggregateBaseline,
  BASELINE_SETTINGS,
  baselineSlotEnd,
  baselineThreshold,
  comparableWindows,
  median,
  quantile,
  summarizeWindow,
  type ComparableWindow,
} from './baseline';
import { resolveParams } from './engine';
import { db006 } from './rules/db-006';

const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

describe('linha de base histórica: janelas comparáveis', () => {
  it('ancoram no fim da hora cheia: 4 semanas e 6 dias para trás', () => {
    const at = END + 37 * MIN; // 12:37 → hora 12:00–13:00
    expect(baselineSlotEnd(at)).toBe(END + HOUR);
    const w = comparableWindows(at, HOUR);
    expect(w).toHaveLength(BASELINE_SETTINGS.weeks + BASELINE_SETTINGS.days);
    expect(w[0]).toEqual({
      kind: 'weekly',
      back: 1,
      start: END - 7 * DAY,
      end: END + HOUR - 7 * DAY,
    });
    expect(w[3]?.end).toBe(END + HOUR - 28 * DAY); // 4 semanas cabem nos 30 dias de retenção
    expect(w[4]).toMatchObject({ kind: 'daily', back: 1, end: END + HOUR - DAY });
    expect(w.at(-1)).toMatchObject({ kind: 'daily', back: 6 });
    // Janela de 6 h: mesmas âncoras, início 6 h antes.
    expect(comparableWindows(at, 6 * HOUR)[0]?.start).toBe(END + HOUR - 7 * DAY - 6 * HOUR);
  });

  it('mediana, quantil e limiar efetivo (piso fixo, teto maxRaise × fixo)', () => {
    expect(median([5, 1, 3])).toBe(3);
    expect(median([1, 2, 3, 4])).toBe(2.5);
    expect(quantile([0, 10], 0.95)).toBeCloseTo(9.5);
    expect(baselineThreshold(2, null, 1.5, 4)).toBe(2);
    expect(baselineThreshold(2, 0.5, 1.5, 4)).toBe(2);
    expect(baselineThreshold(2, 3, 1.5, 4)).toBe(4.5);
    expect(baselineThreshold(2, 100, 1.5, 4)).toBe(8);
  });
});

describe('linha de base histórica: agregação', () => {
  const win = (kind: ComparableWindow['kind'], back: number): ComparableWindow => ({
    kind,
    back,
    start: 0,
    end: 1,
  });
  const sum = (kind: ComparableWindow['kind'], back: number, values: Record<string, number>) => ({
    window: win(kind, back),
    values,
  });

  it('prefere as semanas (mesmo dia da semana) quando há pelo menos 2', () => {
    const b = aggregateBaseline(END, [
      sum('weekly', 1, { a: 4 }),
      sum('weekly', 2, { a: 6 }),
      sum('weekly', 3, {}),
      sum('daily', 1, { a: 100 }),
      sum('daily', 2, { a: 100 }),
      sum('daily', 3, { a: 100 }),
    ]);
    expect(b.subjects.a).toEqual({ value: 5, kind: 'weekly', windows: 2 });
    expect(b).toMatchObject({ weeklyWindows: 2, dailyWindows: 3 });
  });

  it('sem semanas suficientes, usa os dias (mínimo 3); senão, não inventa baseline', () => {
    const b = aggregateBaseline(END, [
      sum('weekly', 1, { a: 4, b: 1 }),
      sum('daily', 1, { a: 1 }),
      sum('daily', 2, { a: 2 }),
      sum('daily', 3, { a: 9, b: 1 }),
      sum('daily', 4, { b: 1 }),
    ]);
    expect(b.subjects.a).toEqual({ value: 2, kind: 'daily', windows: 3 });
    expect(b.subjects.b).toBeUndefined(); // 1 semana + 2 dias
    expect(aggregateBaseline(END, []).subjects).toEqual({});
  });
});

describe('linha de base histórica: summarize da regra numa janela', () => {
  it('DB-006: quantil 95 das tarefas em espera na mesma hora da semana passada', () => {
    const [w] = comparableWindows(END + 30 * MIN, HOUR);
    // 61 amostras por minuto: 1 tarefa esperando o tempo todo, 3 tarefas nos últimos 5 min.
    let acc = 0;
    const values = Array.from({ length: 61 }, (_, i) => (acc += (i >= 55 ? 3 : 1) * MIN));
    const hist = series('db_wait_duration_ms', values, {
      labels: { wait_class: 'lock' },
      stepMs: MIN,
      end: w!.end,
    });
    const s = summarizeWindow(db006.baseline!, w!, [hist], resolveParams(db006));
    expect(s.values.instance).toBeCloseTo(3, 5);
    // Janela quase vazia (menos de 10 intervalos) não conta.
    const few = series('db_wait_duration_ms', [0, MIN, 2 * MIN], {
      labels: { wait_class: 'lock' },
      stepMs: MIN,
      end: w!.end,
    });
    expect(summarizeWindow(db006.baseline!, w!, [few], resolveParams(db006)).values).toEqual({});
  });
});
