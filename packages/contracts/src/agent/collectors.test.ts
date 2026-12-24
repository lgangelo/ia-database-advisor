import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { COLLECTOR_CYCLES, collectorIntervalMs, MIN_SLOW_INTERVAL_SECONDS } from './collectors';

const AGENT = join(__dirname, '..', '..', '..', '..', 'agent', 'internal', 'collectors');

/** Lê FastCollectors, SlowCollectors, CollectorInstance e MinSlowInterval do código Go. */
function fromGo(engine: string, files: string[]) {
  const src = files.map((f) => readFileSync(join(AGENT, engine, f), 'utf8')).join('\n');
  const list = (name: string) =>
    [
      ...(new RegExp(`${name}\\s*=\\s*\\[\\]string\\{([^}]*)\\}`).exec(src)?.[1] ?? '').matchAll(
        /"([^"]+)"/g,
      ),
    ].map((m) => m[1]!);
  return {
    instance: /const CollectorInstance = "([^"]+)"/.exec(src)?.[1],
    fast: list('FastCollectors'),
    slow: list('SlowCollectors'),
    minSlow: /const MinSlowInterval = (\d+) \* time\.Minute/.exec(src)?.[1],
  };
}

describe('ciclo dos coletores (T-110)', () => {
  const engines = {
    sqlserver: ['collector.go', 'task.go'],
    postgresql: ['collector.go'],
    oracle: ['collector.go'],
  };

  it.each(Object.entries(engines))('%s: o mapa bate com o agente', (engine, files) => {
    const go = fromGo(engine, files);
    expect(go.instance).toBeDefined();
    expect(go.fast.length).toBeGreaterThan(0);
    expect(go.slow.length).toBeGreaterThan(0);
    expect(Number(go.minSlow) * 60).toBe(MIN_SLOW_INTERVAL_SECONDS);
    const expected = Object.fromEntries([
      [go.instance!, 'fast'],
      ...go.fast.map((c) => [c, 'fast']),
      ...go.slow.map((c) => [c, 'slow']),
    ]);
    const ours = Object.fromEntries(
      Object.entries(COLLECTOR_CYCLES).filter(([c]) => c.startsWith(`${engine}.`)),
    );
    expect(ours).toEqual(expected);
  });

  it('intervalo efetivo: lento nunca abaixo de 5 min; desconhecido conta como lento', () => {
    expect(collectorIntervalMs('postgresql.sessions', 60)).toEqual({
      cycle: 'fast',
      intervalMs: 60_000,
      known: true,
    });
    expect(collectorIntervalMs('postgresql.database_size', 60).intervalMs).toBe(300_000);
    expect(collectorIntervalMs('postgresql.database_size', 900).intervalMs).toBe(900_000);
    expect(collectorIntervalMs('postgresql.novo', 60)).toEqual({
      cycle: 'slow',
      intervalMs: 300_000,
      known: false,
    });
  });
});
