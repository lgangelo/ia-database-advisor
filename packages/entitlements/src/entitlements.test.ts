import { describe, expect, it } from 'vitest';
import {
  DEFAULT_PILOT_POLICY,
  EntitlementService,
  pilotPolicyFromConfig,
  policyFromTerms,
  StaticPolicySource,
  SubscriptionPolicySource,
} from './index';

const org = '0193f6c2-0000-7000-8000-000000000001';

describe('política piloto (configuração)', () => {
  it('sem configuração usa o padrão: agentes e bancos sem limite, volume protegido', () => {
    const p = pilotPolicyFromConfig(undefined);
    expect(p).toBe(DEFAULT_PILOT_POLICY);
    expect(p.limits['agents.max']).toBeNull();
    expect(p.limits['telemetry.max_samples_per_batch']).toBe(5000);
  });

  it('aceita sobrescritas parciais', () => {
    const p = pilotPolicyFromConfig(
      JSON.stringify({ limits: { 'agents.max': 3 }, features: { 'telemetry.ingest': false } }),
    );
    expect(p.limits['agents.max']).toBe(3);
    expect(p.limits['instances.max']).toBeNull();
    expect(p.features['telemetry.ingest']).toBe(false);
    expect(p.features['agents.enroll']).toBe(true);
  });

  it('falha rápido com chave desconhecida, JSON inválido ou valor fora do contrato', () => {
    expect(() => pilotPolicyFromConfig('{"limits":{"plano.pro":1}}')).toThrow(/inválida/);
    expect(() => pilotPolicyFromConfig('{')).toThrow(/JSON/);
    expect(() =>
      pilotPolicyFromConfig('{"limits":{"telemetry.max_samples_per_batch":9000}}'),
    ).toThrow(/5000/);
    expect(() => pilotPolicyFromConfig('{"limits":{"collection.min_interval_seconds":5}}')).toThrow(
      /15/,
    );
  });
});

describe('EntitlementService', () => {
  const service = (json?: string) =>
    new EntitlementService(new StaticPolicySource(pilotPolicyFromConfig(json)));

  it('limite nulo nunca bloqueia', async () => {
    await expect(service().assertWithinLimit(org, 'agents.max', 10_000)).resolves.toBeUndefined();
  });

  it('bloqueia quando o uso + o pedido passa do limite', async () => {
    const s = service('{"limits":{"agents.max":2}}');
    await expect(s.assertWithinLimit(org, 'agents.max', 1)).resolves.toBeUndefined();
    await expect(s.assertWithinLimit(org, 'agents.max', 2)).rejects.toMatchObject({
      code: 'ENTITLEMENT_LIMIT_EXCEEDED',
      kind: 'forbidden',
    });
  });

  it('feature desligada → ENTITLEMENT_FEATURE_LOCKED (distinto de limite)', async () => {
    const s = service('{"features":{"agents.enroll":false}}');
    await expect(s.assertFeature(org, 'agents.enroll')).rejects.toMatchObject({
      code: 'ENTITLEMENT_FEATURE_LOCKED',
    });
    await expect(s.assertFeature(org, 'telemetry.ingest')).resolves.toBeUndefined();
  });
});

describe('política da assinatura', () => {
  const terms = {
    name: 'Plano fictício',
    features: { 'agents.enroll': true, 'telemetry.ingest': true },
    limits: { 'agents.max': 2, 'instances.max': null },
  };

  it('recurso que o contrato não cita fica desligado; limite não citado usa o teto técnico', () => {
    const p = policyFromTerms({ ...terms, readOnly: false });
    expect(p.features).toMatchObject({ 'agents.enroll': true, 'host_metrics.collect': false });
    expect(p.limits['agents.max']).toBe(2);
    expect(p.limits['instances.max']).toBeNull();
    expect(p.limits['panels.max']).toBe(DEFAULT_PILOT_POLICY.limits['panels.max']);
  });

  it('só consulta: sem coleta nem cadastro, com um erro que explica o motivo', async () => {
    const p = policyFromTerms({ ...terms, readOnly: true });
    expect(Object.values(p.features).some(Boolean)).toBe(false);
    expect(p.limits['instances.max']).toBe(0);
    const s = new EntitlementService(new StaticPolicySource(p));
    const blocked = { code: 'ENTITLEMENT_READ_ONLY', kind: 'forbidden' };
    await expect(s.assertFeature(org, 'telemetry.ingest')).rejects.toMatchObject(blocked);
    await expect(s.assertWithinLimit(org, 'panels.max_widgets', 0)).rejects.toMatchObject(blocked);
  });

  it('dentro de uma transação, lê pela conexão dela', async () => {
    const pool = {
      connect: () => {
        throw new Error('não pode abrir outra conexão');
      },
    } as never;
    const tx = { query: async () => ({ rows: [] }) } as never;
    const s = new EntitlementService(new SubscriptionPolicySource(pool, DEFAULT_PILOT_POLICY));
    await expect(s.assertWithinLimit(org, 'agents.max', 1, 1, tx)).resolves.toBeUndefined();
  });

  it('política fixada: uma leitura para várias perguntas', async () => {
    let reads = 0;
    const s = new EntitlementService({
      policyFor: async () => {
        reads += 1;
        return DEFAULT_PILOT_POLICY;
      },
    });
    const p = await s.pinned(org);
    await p.limit(org, 'agents.max');
    await p.assertFeature(org, 'telemetry.ingest');
    expect(reads).toBe(1);
  });
});
