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

  it('PostgreSQL sem rotina cadastrada: não dá para avaliar, nunca "em dia"', () => {
    const r = evaluate(
      input({
        instance: { instanceId: 'inst-1', engine: 'postgresql', capabilities: [] },
        series: [],
      }),
      SET,
    );
    expect(r.results[0]!.status).toBe('insufficient_data');
  });
});

describe('DB-013 — rotina por script (PostgreSQL e Oracle)', () => {
  const routine = (o: { age: number; every?: number; ok?: boolean; recorded?: boolean }) => {
    const opts = { labels: { routine: 'noturno' }, stepMs: 5 * MIN };
    const flat = (v: number) => [v, v, v];
    return evaluate(
      input({
        instance: { instanceId: 'inst-1', engine: 'postgresql', capabilities: [] },
        series: [
          series('db_backup_age_ms', flat(o.age), opts),
          series('db_backup_recorded', flat(o.recorded === false ? 0 : 1), opts),
          series('db_backup_interval_ms', flat(o.every ?? DAY), opts),
          series('db_backup_last_run_ok', flat(o.ok === false ? 0 : 1), opts),
        ],
      }),
      SET,
    ).results[0]!;
  };

  it('atrasou além do intervalo dela e 2 h → MEDIUM; no prazo, nada', () => {
    expect(routine({ age: 26 * H - MIN }).status).toBe('ok');
    const f = routine({ age: 26 * H }).findings[0]!;
    expect(f).toMatchObject({ severity: 'MEDIUM', dedupKey: 'DB-013:inst-1:noturno' });
    expect(f.summary).toMatch(/^A rotina de backup noturno está há .* sem terminar com sucesso/);
    expect(f.evidence[0]?.labels).toEqual({ routine: 'noturno' });
    expect(routine({ age: 3 * H, every: H }).findings[0]?.severity).toBe('MEDIUM');
  });

  it('o prazo vem do cron: semanal e mensal não viram problema antes da hora', () => {
    expect(routine({ age: 7 * DAY + H, every: 7 * DAY }).status).toBe('ok');
    expect(routine({ age: 20 * DAY, every: 31 * DAY }).status).toBe('ok');
    expect(routine({ age: 32 * DAY, every: 31 * DAY }).findings[0]?.severity).toBe('HIGH');
    expect(routine({ age: 7 * DAY }).findings[0]?.severity).toBe('HIGH');
  });

  it('última execução com erro avisa na hora, mesmo com backup de ontem', () => {
    const f = routine({ age: 20 * H, ok: false }).findings[0]!;
    expect(f.severity).toBe('MEDIUM');
    expect(f.summary).toBe('A rotina de backup noturno falhou na última execução.');
    expect(f.evidence[0]?.values).toMatchObject({ lastRunOk: false });
  });

  it('nunca deu sinal: lembra da linha do cron; só vira HIGH depois de 7 dias', () => {
    expect(routine({ age: 5 * H, recorded: false }).status).toBe('ok');
    const f = routine({ age: 27 * H, recorded: false }).findings[0]!;
    expect(f.severity).toBe('MEDIUM');
    expect(f.recommendation).toContain('advisor-agent backup run noturno --');
    expect(routine({ age: 8 * DAY, recorded: false }).findings[0]?.severity).toBe('HIGH');
  });
});

describe('DB-013 — Oracle com RMAN (T-173)', () => {
  const rman = (
    o: { age: number; every?: number; log?: number; logEvery?: number; ok?: number; has?: number },
    extra: ReturnType<typeof backup> = [],
  ) => {
    const opts = { labels: { database: 'ERP' }, stepMs: 5 * MIN };
    const flat = (v: number) => [v, v, v];
    return evaluate(
      input({
        instance: { instanceId: 'inst-1', engine: 'oracle', capabilities: [] },
        series: [
          series('db_backup_age_ms', flat(o.age), opts),
          series('db_backup_recorded', flat(o.has ?? 1), opts),
          series('db_backup_last_run_ok', flat(o.ok ?? 1), opts),
          ...(o.every ? [series('db_backup_interval_ms', flat(o.every), opts)] : []),
          ...(o.log === undefined ? [] : [series('db_backup_log_age_ms', flat(o.log), opts)]),
          ...(o.logEvery
            ? [
                series('db_backup_kind_interval_ms', flat(o.logEvery), {
                  ...opts,
                  labels: { database: 'ERP', kind: 'log' },
                }),
              ]
            : []),
          ...extra,
        ],
      }),
      SET,
    ).results[0]!;
  };

  it('o prazo acompanha o ritmo observado; sem ritmo, vale a rotina diária', () => {
    expect(rman({ age: 3 * DAY, every: 3 * DAY }).status).toBe('ok');
    const f = rman({ age: 27 * H }).findings[0]!;
    expect(f).toMatchObject({ severity: 'MEDIUM', dedupKey: 'DB-013:inst-1:ERP' });
    expect(f.summary).toMatch(/^O banco ERP está sem backup há 27 h/);
    expect(f.evidence[0]?.labels).toEqual({ database: 'ERP' });
    expect(rman({ age: 6 * H, every: 2 * H }).findings[0]?.summary).toContain(
      'o ritmo observado é um a cada 2 h',
    );
  });

  it('nenhum backup no RMAN → HIGH; com rotina por script que já funcionou, não', () => {
    expect(rman({ age: 35 * DAY, has: 0 }).findings[0]?.severity).toBe('HIGH');
    const opts = { labels: { routine: 'externa' }, stepMs: 5 * MIN };
    const r = rman({ age: 35 * DAY, has: 0 }, [
      series('db_backup_age_ms', [H, H, H], opts),
      series('db_backup_recorded', [1, 1, 1], opts),
      series('db_backup_interval_ms', [DAY, DAY, DAY], opts),
    ]);
    expect(r.status).toBe('ok');
  });

  it('erro no último backup avisa na hora', () => {
    expect(rman({ age: 20 * H, ok: 0 }).findings[0]?.summary).toBe(
      'O banco ERP teve erro no último backup do RMAN.',
    );
  });

  it('log parado: 3 vezes o ritmo observado dele', () => {
    expect(rman({ age: 20 * H, log: 5 * H }).status).toBe('ok');
    const f = rman({ age: 20 * H, log: 5 * H, logEvery: H }).findings[0]!;
    expect(f.summary).toContain('arquivos de log estão sem backup há 5 h');
  });
});
