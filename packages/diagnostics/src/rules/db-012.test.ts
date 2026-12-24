import { describe, expect, it } from 'vitest';
import { MIN, input, repeat, series } from '../__fixtures__/builder';
import { evaluate } from '../engine';
import { db012 } from './db-012';

const SET = { version: 1, rules: [db012] };
const GIB = 1024 ** 3;
const ORACLE = { instanceId: 'inst-1', engine: 'oracle' as const, capabilities: [] };
const lbl = (tablespace: string, database = 'PDB1', contents: string | null = 'permanent') => ({
  labels: {
    database,
    tablespace,
    ...(contents === null ? {} : { contents }),
  },
  stepMs: 15 * MIN,
});
const ratio = (ts: string, v: (number | null)[], db?: string, contents?: string | null) =>
  series('db_tablespace_used_ratio', v, lbl(ts, db, contents));
const bytes = (ts: string, v: (number | null)[], db?: string) =>
  series('db_tablespace_used_bytes', v, lbl(ts, db));
/** 25 coletas a cada 15 min = 6 h. */
const flat = (v: number) => repeat(v, 25);

function run(list: Parameters<typeof input>[0]['series'], open: string[] = []) {
  return evaluate(input({ instance: ORACLE, series: list }), SET, {
    openFindings: open.map((subject) => ({ ruleId: 'DB-012', subject })),
  }).results[0]!;
}

describe('DB-012 — tablespace quase cheia', () => {
  it('positivo: 90% estável → MEDIUM, um achado por tablespace e contêiner', () => {
    const r = run([
      ratio('USERS', flat(0.9)),
      bytes('USERS', flat(9 * GIB)),
      ratio('USERS', flat(0.9), 'CDB$ROOT'),
    ]);
    expect(r.status).toBe('triggered');
    expect(r.findings.map((f) => f.dedupKey)).toEqual([
      'DB-012:inst-1:CDB$ROOT:USERS',
      'DB-012:inst-1:PDB1:USERS',
    ]);
    const f = r.findings[1]!;
    expect(f).toMatchObject({ severity: 'MEDIUM', dimension: 'capacidade' });
    expect(f.summary).toBe(
      'A tablespace USERS do contêiner PDB1 está com 90,0% do tamanho máximo ocupado (9 GiB de 10 GiB); o uso não cresceu na janela, sem previsão de encher.',
    );
    // Sem bytes no CDB$ROOT: ainda avalia, sem projeção.
    expect(r.findings[0]?.summary).toContain('sem histórico suficiente na janela para projetar');
  });

  it('positivo: crescendo e com projeção de encher em menos de 1 dia → HIGH', () => {
    // 8,6 → 9,0 GiB em 6 h (1,6 GiB/dia), máximo 10 GiB: enche em ~15 h.
    const used = Array.from({ length: 25 }, (_, i) => 8.6 * GIB + (0.4 * GIB * i) / 24);
    const r = run([ratio('DADOS', [...repeat(0.86, 23), 0.9, 0.9]), bytes('DADOS', used)]);
    expect(r.findings[0]?.severity).toBe('HIGH');
    expect(r.findings[0]?.summary).toContain('(1,6 GiB por dia), enche em cerca de 15 h');
  });

  it('positivo: 97% ou mais → HIGH', () => {
    expect(run([ratio('USERS', flat(0.97))]).findings[0]?.severity).toBe('HIGH');
  });

  it('negativo: abaixo de 85%, ou TEMP e UNDO (fora do rótulo permanent)', () => {
    expect(run([ratio('USERS', flat(0.6))])).toMatchObject({
      status: 'ok',
      reason: '1 tablespace(s) abaixo de 85,0%',
    });
    expect(
      run([ratio('UNDOTBS1', flat(0.99), 'PDB1', 'undo'), ratio('USERS', flat(0.5))]).status,
    ).toBe('ok');
  });

  it('borda: 85% exatos nas 2 últimas coletas dispara; uma coleta só não', () => {
    expect(run([ratio('USERS', [...repeat(0.5, 23), 0.85, 0.85])]).status).toBe('triggered');
    expect(run([ratio('USERS', [...repeat(0.5, 24), 0.85])]).status).toBe('ok');
  });

  it('histerese: aberto a 82% continua; a 79% resolve', () => {
    const held = run([ratio('USERS', flat(0.82))], ['PDB1:USERS']);
    expect(held.findings[0]?.severity).toBe('MEDIUM');
    expect(held.findings[0]?.evidence[0]?.values).toMatchObject({ heldByHysteresis: true });
    expect(run([ratio('USERS', flat(0.79))], ['PDB1:USERS']).status).toBe('ok');
    // Sem achado aberto, 82% não abre.
    expect(run([ratio('USERS', flat(0.82))]).status).toBe('ok');
  });

  it('dados ausentes: sem métrica, sem rótulo contents, coleta velha; outras engines não se aplicam', () => {
    expect(run([]).status).toBe('insufficient_data');
    expect(run([ratio('USERS', flat(0.99), 'PDB1', null)])).toMatchObject({
      status: 'insufficient_data',
      reason:
        'nenhuma série com o rótulo contents="permanent": o agente ainda não separa TEMP e UNDO (T-108)',
    });
    // Última coleta há 1 h (saiu do top 20 ou parou): não avalia.
    const old = series('db_tablespace_used_ratio', repeat(0.99, 10), {
      ...lbl('USERS'),
      end: Date.UTC(2026, 11, 20, 11, 0),
    });
    expect(run([old]).status).toBe('insufficient_data');
    const pg = evaluate(input({ series: [] }), SET).results[0]!;
    expect(pg.status).toBe('not_applicable');
  });
});

describe('DB-012 — ciclo lento acima de 5 min (T-110)', () => {
  it('intervalo da instância de 20 min: última coleta há 50 min ainda é recente', () => {
    const list = [
      series('db_tablespace_used_ratio', [0.9, 0.9], {
        labels: { database: 'PDB1', tablespace: 'USERS', contents: 'permanent' },
        stepMs: 20 * MIN,
        end: Date.UTC(2026, 11, 20, 11, 10),
      }),
    ];
    const at = (intervalMs: number) =>
      evaluate(
        input({
          instance: { instanceId: 'inst-1', engine: 'oracle', capabilities: [] },
          expectedCollectors: [{ collector: 'oracle.tablespaces', intervalMs, cycle: 'slow' }],
          series: list,
        }),
        { version: 1, rules: [db012] },
      ).results[0]!.status;
    expect(at(20 * MIN)).toBe('triggered');
    expect(at(5 * MIN)).toBe('insufficient_data');
  });
});
