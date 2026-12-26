import { describe, expect, it } from 'vitest';
import { queryTextConfigOfAgent, QueryTextsService, syncQueryTextConsents, turnOff } from './index';

const ORG = '0193f6c2-0000-7000-8000-00000000000a';
const INST = '0193f6c2-0000-7000-8000-000000000001';
const AGENT = { agentId: '0193f6c2-0000-7000-8000-0000000000a1', orgId: ORG };
const ID1 = '0193f6c2-0000-7000-8000-0000000000c1';
const ID2 = '0193f6c2-0000-7000-8000-0000000000c2';
const NOW = new Date('2026-12-26T15:00:00Z');

interface Row {
  consent_id: string | null;
  enabled_at: Date | null;
  disabled_at: Date | null;
}
const never: Row = { consent_id: null, enabled_at: null, disabled_at: null };
const on: Row = {
  consent_id: ID1,
  enabled_at: new Date('2026-12-26T12:00:00Z'),
  disabled_at: null,
};
const off: Row = { ...on, disabled_at: new Date('2026-12-26T13:00:00Z') };

/** Pool e cliente falsos: respondem à leitura do consentimento e guardam o que foi executado. */
function fake(row: Row) {
  const seen: { sql: string; params: readonly unknown[] }[] = [];
  const query = async (sql: string, params: readonly unknown[] = []) => {
    seen.push({ sql, params });
    if (/^\s*SELECT d\.id, c\.consent_id/.test(sql)) return { rows: [{ id: INST, ...row }] };
    if (/^\s*INSERT INTO query_text_consents/.test(sql)) return { rows: [{ instance_id: INST }] };
    if (/^\s*UPDATE query_text_consents/.test(sql))
      return { rows: row.consent_id && !row.disabled_at ? [{ instance_id: INST }] : [] };
    if (/^\s*DELETE FROM query_texts/.test(sql)) return { rows: [], rowCount: 3 };
    return { rows: [], rowCount: 0 };
  };
  const did = (re: RegExp) => seen.filter((s) => re.test(s.sql));
  const audits = () => did(/INSERT INTO audit_logs?/).map((s) => JSON.stringify(s.params));
  return { client: { query } as never, did, audits };
}
const consent = (consentId: string, enabledAt = '2026-12-26T14:00:00Z') => ({
  instanceRef: INST,
  consentId,
  enabledAt,
});

describe('consentimento do texto das consultas (D-25, T-176)', () => {
  it('id novo do agente liga, apaga textos antigos e audita como agente', async () => {
    const f = fake(never);
    await syncQueryTextConsents(f.client, AGENT, [consent(ID1)], NOW);
    expect(f.did(/INSERT INTO query_text_consents/)).toHaveLength(1);
    expect(f.did(/DELETE FROM query_texts/)).toHaveLength(1);
    expect(f.audits()).toHaveLength(1);
    expect(f.audits()[0]).toContain('instance.query_text_enabled');
    expect(f.audits()[0]).toContain(AGENT.agentId);
  });

  it('o mesmo id repetido a cada heartbeat não grava nada', async () => {
    const f = fake(on);
    await syncQueryTextConsents(f.client, AGENT, [consent(ID1)], NOW);
    expect(f.did(/INSERT|DELETE|UPDATE/)).toHaveLength(0);
  });

  it('id já desligado pelo app não religa; só um consentimento novo e mais recente', async () => {
    const f = fake(off);
    await syncQueryTextConsents(f.client, AGENT, [consent(ID1)], NOW);
    await syncQueryTextConsents(f.client, AGENT, [consent(ID2, '2026-12-26T11:00:00Z')], NOW);
    expect(f.did(/INSERT|DELETE|UPDATE/)).toHaveLength(0);
    await syncQueryTextConsents(f.client, AGENT, [consent(ID2)], NOW);
    expect(f.did(/INSERT INTO query_text_consents/)).toHaveLength(1);
  });

  it('data no futuro (relógio adiantado) é limitada ao relógio da plataforma', async () => {
    const f = fake(never);
    await syncQueryTextConsents(f.client, AGENT, [consent(ID1, '2030-01-01T00:00:00Z')], NOW);
    expect(f.did(/INSERT INTO query_text_consents/)[0]!.params[3]).toEqual(NOW);
  });

  it('banco fora da lista: foi desligado no servidor; apaga os textos e audita', async () => {
    const f = fake(on);
    await syncQueryTextConsents(f.client, AGENT, [], NOW);
    expect(f.did(/UPDATE query_text_consents/)).toHaveLength(1);
    expect(f.did(/DELETE FROM query_texts/)).toHaveLength(1);
    expect(f.audits()[0]).toContain('instance.query_text_disabled');
  });

  it('sem a lista (agente antigo ou arquivo ilegível), nada muda', async () => {
    const f = fake(on);
    await syncQueryTextConsents(f.client, AGENT, undefined, NOW);
    expect(f.did(/./)).toHaveLength(0);
  });

  it('a lista só vale para bancos do próprio agente', async () => {
    const f = fake(never);
    const other = { ...consent(ID1), instanceRef: '0193f6c2-0000-7000-8000-0000000000ff' };
    await syncQueryTextConsents(f.client, AGENT, [other], NOW);
    expect(f.did(/INSERT|DELETE|UPDATE/)).toHaveLength(0);
  });

  it('config remota: reconhece o ligado, revoga o desligado e cala sobre quem nunca ligou', async () => {
    const cfg = async (row: Row) =>
      (await queryTextConfigOfAgent(fake(row).client, AGENT.agentId)).get(INST);
    expect(await cfg(on)).toEqual({ acceptedConsentId: ID1, revokedConsentId: null });
    expect(await cfg(off)).toEqual({ acceptedConsentId: null, revokedConsentId: ID1 });
    expect(await cfg(never)).toBeUndefined();
  });

  it('desligar de novo não repete a auditoria, mas garante que não sobrou texto', async () => {
    const f = fake(off);
    expect(await turnOff(f.client, ORG, INST, { type: 'user', id: 'u1' }, NOW)).toBe(false);
    expect(f.did(/DELETE FROM query_texts/)).toHaveLength(1);
    expect(f.audits()).toHaveLength(0);
  });

  it('id de banco malformado → 404 sem consultar', async () => {
    const service = new QueryTextsService({ pool: {} as never, clock: { now: () => NOW } });
    await expect(service.get(ORG, 'x', [])).rejects.toMatchObject({ kind: 'not_found' });
    await expect(service.disable({ orgId: ORG, userId: 'u1' }, 'x')).rejects.toMatchObject({
      kind: 'not_found',
    });
  });
});
