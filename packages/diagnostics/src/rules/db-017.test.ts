import { describe, expect, it } from 'vitest';
import { input, MIN, series } from '../__fixtures__/builder';
import { evaluate } from '../engine';
import type { RuleId } from '../types';
import { db017 } from './db-017';

const H = 60 * MIN;
const STEP = { stepMs: 5 * MIN };
const oracle = { instanceId: 'inst-1', engine: 'oracle' as const, capabilities: [] };

const run = (o: {
  lag?: (number | null)[];
  every?: number;
  planned?: number;
  sending?: number;
  count?: number;
  open?: boolean;
  ago?: number;
}) => {
  const n = o.lag?.length ?? 3;
  const labels = { labels: { standby: 'ERP_DR' }, ...STEP };
  const flat = (v: number) => Array.from({ length: n }, () => v);
  const end = input({ series: [] }).windowEnd - (o.ago ?? 0);
  return evaluate(
    input({
      instance: oracle,
      series: [
        series('db_standby_count', flat(o.count ?? 1), { ...STEP, end }),
        ...(o.lag ? [series('db_standby_lag_ms', o.lag, { ...labels, end })] : []),
        ...(o.every ? [series('db_standby_interval_ms', flat(o.every), { ...labels, end })] : []),
        ...(o.planned
          ? [series('db_standby_planned_delay_ms', flat(o.planned), { ...labels, end })]
          : []),
        series('db_standby_destination_ok', flat(o.sending ?? 1), { ...labels, end }),
      ],
    }),
    { version: 1, rules: [db017] },
    o.open ? { openFindings: [{ ruleId: 'DB-017' as RuleId, subject: 'ERP_DR' }] } : {},
  ).results[0]!;
};

describe('DB-017 — banco de reserva defasado', () => {
  it('sem banco de reserva nunca é problema; sem coleta não conclui', () => {
    expect(run({ count: 0 })).toMatchObject({ status: 'ok', findings: [] });
    expect(run({ lag: [H, H, H], ago: 2 * H }).status).toBe('insufficient_data');
    expect(run({}).status).toBe('insufficient_data');
  });

  it('acima do limite em duas coletas → MEDIUM; no dobro → HIGH', () => {
    expect(run({ lag: [44 * MIN, 44 * MIN] }).status).toBe('ok');
    const f = run({ lag: [46 * MIN, 50 * MIN] }).findings[0]!;
    expect(f).toMatchObject({ severity: 'MEDIUM', dedupKey: 'DB-017:inst-1:ERP_DR' });
    expect(f.summary).toBe(
      'O banco de reserva ERP_DR está 50 min atrás do principal (o limite para ele é 45 min).',
    );
    expect(run({ lag: [90 * MIN, 95 * MIN] }).findings[0]?.severity).toBe('HIGH');
  });

  it('uma leitura alta isolada não abre, mas mantém o que já estava aberto', () => {
    expect(run({ lag: [10 * MIN, 50 * MIN] }).status).toBe('insufficient_data');
    expect(run({ lag: [10 * MIN, 50 * MIN], open: true }).status).toBe('triggered');
  });

  it('o limite acompanha o ritmo e o atraso combinado', () => {
    expect(run({ lag: [5 * H, 5 * H], every: 2 * H }).status).toBe('ok');
    expect(run({ lag: [6 * H, 6 * H], every: 2 * H }).findings[0]?.severity).toBe('MEDIUM');
    expect(run({ lag: [4 * H, 4 * H], planned: 4 * H }).status).toBe('ok');
  });

  it('envio com erro muda a ação sugerida', () => {
    const f = run({ lag: [2 * H, 2 * H], sending: 0 }).findings[0]!;
    expect(f.recommendation).toContain('envio de logs para ERP_DR está com erro ou desligado');
    expect(f.evidence[0]?.values).toMatchObject({ destinationOk: false });
  });
});
