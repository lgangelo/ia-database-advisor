import { describe, expect, it } from 'vitest';
import { MIN, input, series } from '../__fixtures__/builder';
import { evaluate } from '../engine';
import { db013 } from './db-013';

const SET = { version: 1, rules: [db013] };
const H = 60 * MIN;
const DAY = 24 * H;

/** Três coletas a cada 5 min, terminando no fim da janela (ou `ago` antes). */
function backup(
  database: string,
  o: { age: number; recorded?: boolean; log?: number; ago?: number },
) {
  const opts = {
    labels: { database },
    stepMs: 5 * MIN,
    end: input({ series: [] }).windowEnd - (o.ago ?? 0),
  };
  const rising = (v: number) => [v - 10 * MIN, v - 5 * MIN, v];
  const has = o.recorded === false ? 0 : 1;
  return [
    series('db_backup_age_ms', rising(o.age), opts),
    series('db_backup_recorded', [has, has, has], opts),
    ...(o.log === undefined ? [] : [series('db_backup_log_age_ms', rising(o.log), opts)]),
  ];
}
const run = (...list: ReturnType<typeof backup>[]) =>
  evaluate(input({ series: list.flat() }), SET).results[0]!;

describe('DB-013 — banco sem backup recente', () => {
  it('nenhum backup no histórico → HIGH, sem inventar a data do último', () => {
    const f = run(backup('ERP', { age: 35 * DAY, recorded: false, log: 35 * DAY })).findings[0]!;
    expect(f).toMatchObject({ severity: 'HIGH', dedupKey: 'DB-013:inst-1:ERP' });
    expect(f.summary).toBe('O banco ERP não tem nenhum backup registrado há mais de 35 dias.');
    expect(f.recommendation).toContain('máquina virtual');
    expect(f.evidence[0]?.values).not.toHaveProperty('lastBackupAt');
  });

  it('último completo há 7 dias → HIGH, mesmo com o log em dia', () => {
    const f = run(backup('ERP', { age: 7 * DAY, log: 15 * MIN })).findings[0]!;
    expect(f.severity).toBe('HIGH');
    expect(f.summary).toBe('O banco ERP está sem backup completo ou diferencial há 7 dias.');
    expect(f.evidence[0]?.values).toMatchObject({ lastBackupAt: '2026-12-13T12:00:00.000Z' });
  });

  it('sem backup de nenhum tipo há 26 h → MEDIUM; log recente segura', () => {
    expect(run(backup('ERP', { age: 26 * H })).findings[0]).toMatchObject({ severity: 'MEDIUM' });
    expect(run(backup('ERP', { age: 26 * H - MIN })).status).toBe('ok');
    expect(run(backup('ERP', { age: 3 * DAY, log: H })).status).toBe('ok');
  });

  it('modelo FULL sem backup do log há 24 h → MEDIUM; modelo SIMPLE não', () => {
    const f = run(backup('ERP', { age: 6 * H, log: 10 * DAY })).findings[0]!;
    expect(f.severity).toBe('MEDIUM');
    expect(f.summary).toContain('o log de transações está sem backup há 10 dias');
    expect(f.recommendation).toContain('SIMPLE');
    expect(run(backup('ERP', { age: 6 * H })).status).toBe('ok');
  });

  it('banco novo tem o prazo do primeiro backup', () => {
    expect(run(backup('NOVO', { age: 3 * H, recorded: false, log: 3 * H })).status).toBe('ok');
    expect(run(backup('NOVO', { age: 27 * H, recorded: false })).findings[0]?.severity).toBe(
      'HIGH',
    );
  });

  it('um achado por banco; o que voltou ao normal sai em `cleared`', () => {
    const r = run(backup('A', { age: 9 * DAY }), backup('B', { age: H }));
    expect(r.findings.map((f) => f.subject)).toEqual(['A']);
    expect(r).toMatchObject({ cleared: [{ subject: 'B' }] });
  });

  it('sem coleta, coleta velha ou incompleta não conclui nada', () => {
    expect(run().status).toBe('insufficient_data');
    expect(run(backup('ERP', { age: 9 * DAY, ago: 2 * H })).status).toBe('insufficient_data');
    expect(run([backup('ERP', { age: 9 * DAY })[0]!]).status).toBe('insufficient_data');
  });

  it('só SQL Server', () => {
    const r = evaluate(
      input({
        instance: { instanceId: 'inst-1', engine: 'postgresql', capabilities: [] },
        series: [],
      }),
      SET,
    );
    expect(r.results[0]!.status).toBe('not_applicable');
  });
});
