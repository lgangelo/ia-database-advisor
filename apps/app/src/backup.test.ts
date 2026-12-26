import { describe, expect, it } from 'vitest';
import { backupRows } from '@/lib/usage';

const H = 3_600_000;
const b = (database: string, ageMs: number, logAgeMs: number | null = null, recorded = true) => ({
  database,
  recorded,
  ageMs,
  logAgeMs,
  logIntervalMs: null,
  intervalMs: null,
  lastRunOk: null,
});

describe('backup por banco (DB-013)', () => {
  it('atrasados primeiro, com a perda possível pelo backup mais recente', () => {
    const r = backupRows([
      b('em_dia', 6 * H, 0.25 * H),
      b('sem_log', 6 * H, 48 * H),
      b('nunca', 35 * 24 * H, null, false),
      b('parado', 9 * 24 * H),
      b('ontem', 30 * H),
      b('novo', 2 * H, null, false),
    ]);
    expect(r.late).toBe(4);
    expect(r.rows.map((x) => [x.database, x.status, x.last, x.loss])).toEqual([
      ['nunca', 'Sem backup', 'nenhum em 35 dias', 'tudo'],
      ['parado', 'Muito atrasado', 'há 9 d', '9 d'],
      ['ontem', 'Atrasado', 'há 1 d 6 h', '1 d 6 h'],
      ['sem_log', 'Falta backup do log', 'há 6 h', '6 h'],
      ['novo', 'Aguardando o primeiro', 'nenhum desde a criação', 'tudo'],
      ['em_dia', 'Em dia', 'há 6 h', '15 min'],
    ]);
  });

  it('rotina por script: falha aparece antes de atraso, com o prazo dela', () => {
    const r = backupRows([
      { ...b('semanal', 6 * 24 * H), intervalMs: 7 * 24 * H, lastRunOk: true },
      { ...b('noturno', 20 * H), intervalMs: 24 * H, lastRunOk: false },
      { ...b('novo', 40 * 24 * H, null, false), intervalMs: 24 * H, lastRunOk: true },
    ]);
    expect(r.rows.map((x) => [x.database, x.status, x.last])).toEqual([
      ['novo', 'Sem backup', 'nenhum desde o cadastro'],
      ['noturno', 'Falhou na última vez', 'há 20 h'],
      ['semanal', 'Em dia', 'há 6 d'],
    ]);
  });

  it('mostra até 10, mas nunca esconde um atrasado', () => {
    const many = (n: number, age: number) => Array.from({ length: n }, (_, i) => b(`d${i}`, age));
    expect(backupRows(many(25, H))).toMatchObject({ hidden: 15, late: 0 });
    expect(backupRows(many(25, 48 * H))).toMatchObject({ hidden: 0, late: 25 });
  });
});
