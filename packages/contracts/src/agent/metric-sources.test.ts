import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ENGINES, METRIC_CATALOG } from '../metrics/catalog';
import { COLLECTOR_CYCLES } from './collectors';
import { METRIC_SOURCES, metricSource } from './metric-sources';

const AGENT = join(__dirname, '..', '..', '..', '..', 'agent', 'internal', 'collectors');

/** Métricas que o pacote Go da engine emite (literais + as de collect.QueryDeltas e backupjobs.Samples, se usar). */
function emittedByGo(engine: string): Set<string> {
  const dir = join(AGENT, engine);
  const src = readdirSync(dir)
    .filter((f) => f.endsWith('.go') && !f.endsWith('_test.go'))
    .map((f) => readFileSync(join(dir, f), 'utf8'))
    .join('\n');
  const names = new Set([...src.matchAll(/"(db_[a-z_]+)"/g)].map((m) => m[1]!));
  if (src.includes('collect.QueryDeltas(')) {
    const q = readFileSync(join(AGENT, 'collect', 'queries.go'), 'utf8');
    for (const m of q.matchAll(/"(db_[a-z_]+)"/g)) names.add(m[1]!);
  }
  if (src.includes('backupjobs.Samples(')) {
    const jobs = readFileSync(join(AGENT, '..', 'backupjobs', 'jobs.go'), 'utf8');
    for (const m of jobs.matchAll(/"(db_[a-z_]+)"/g)) names.add(m[1]!);
  }
  const allowed = new Set(
    METRIC_CATALOG.filter((d) => (d.engines as readonly string[]).includes(engine)).map(
      (d) => d.name as string,
    ),
  );
  names.delete('db_collector_up');
  return new Set([...names].filter((n) => allowed.has(n)));
}

describe('origem de cada métrica (E10-11, T-120)', () => {
  it.each(ENGINES)('%s: as métricas do mapa são as que o agente emite', (engine) => {
    const mapped = Object.values(METRIC_SOURCES[engine]).flat();
    // Só o backup do Oracle tem dois coletores (RMAN e rotina por script).
    const repeated = mapped.filter((m, i) => mapped.indexOf(m) !== i);
    expect(repeated).toEqual(
      engine === 'oracle' ? [...METRIC_SOURCES.oracle['oracle.backups']!] : [],
    );
    expect([...new Set(mapped)].sort()).toEqual([...emittedByGo(engine)].sort());
  });

  it.each(ENGINES)('%s: todo coletor do mapa existe em COLLECTOR_CYCLES', (engine) => {
    for (const c of Object.keys(METRIC_SOURCES[engine])) {
      expect(COLLECTOR_CYCLES[c], c).toBeDefined();
      expect(c.startsWith(`${engine}.`)).toBe(true);
    }
  });

  it('métrica sem coletor na engine devolve null', () => {
    expect(metricSource('postgresql', 'db_cpu_usage_ratio')).toBeNull();
    expect(metricSource('postgresql', 'db_query_duration_ms')).toBe('postgresql.statements');
    expect(metricSource('oracle', 'db_backup_age_ms')).toBe('oracle.rman');
  });
});
