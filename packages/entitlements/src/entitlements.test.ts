import { describe, expect, it } from 'vitest';
import {
  DEFAULT_PILOT_POLICY,
  EntitlementService,
  pilotPolicyFromConfig,
  StaticPolicySource,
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
