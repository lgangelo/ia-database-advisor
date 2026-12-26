import type { AgentSummary, FindingSummary, GlobalDashboard } from '@advisor/contracts';
import { describe, expect, it } from 'vitest';
import { bankSituation, serverBanks, serverSituation } from '@/lib/situation';

const NOW = '2026-12-26T12:00:00.000Z';
const ago = (min: number) => new Date(Date.parse(NOW) - min * 60_000).toISOString();
const f = (id: string, severity: FindingSummary['severity'], over: Partial<FindingSummary> = {}) =>
  ({
    id,
    ruleId: 'DB-002',
    title: 'T',
    summary: 'S',
    subject: 'instance',
    severity,
    status: 'OPEN',
    firstSeenAt: ago(12),
    ...over,
  }) as FindingSummary;
const bank = (up: boolean | null, min: number | null, findings: FindingSummary[] | null) =>
  bankSituation(
    { generatedAt: NOW, availability: { up, lastSampleAt: min === null ? null : ago(min) } },
    findings,
  );

describe('situação do banco (T-147)', () => {
  it('só diz "tudo certo" com dado recente e lista carregada', () => {
    expect(bank(true, 1, []).level).toBe('ok');
    expect(bank(true, 1, null).level).toBe('unknown');
    expect(bank(true, 60, []).level).toBe('attention');
    expect(bank(true, 60, []).detail).toContain('há 1 h');
    expect(bank(null, null, []).headline).toContain('Não estamos recebendo');
  });
  it('fora do ar e problema grave pedem ação; médio pede atenção', () => {
    expect(bank(false, 1, []).headline).toBe('Este banco está fora do ar');
    const s = bank(true, 1, [
      f('a', 'HIGH'),
      f('b', 'MEDIUM', { ruleId: 'DB-006', status: 'ACKNOWLEDGED' }),
    ]);
    expect(s.level).toBe('problem');
    expect(s.problems.map((p) => p.href)).toEqual(['/diagnosticos/a', '/diagnosticos/b']);
    expect(s.problems[1]!.note).toContain('em tratamento');
    expect(bank(true, 1, [f('b', 'MEDIUM')]).level).toBe('attention');
  });
  it('silenciado e sugestão não contam; lista longa avisa que foi cortada', () => {
    expect(bank(true, 1, [f('a', 'HIGH', { status: 'SUPPRESSED' }), f('b', 'LOW')]).level).toBe(
      'ok',
    );
    const s = bank(
      true,
      1,
      ['DB-002', 'DB-003', 'DB-004', 'DB-006'].map((ruleId) => f(ruleId, 'HIGH', { ruleId })),
    );
    expect(s.problems).toHaveLength(3);
    expect(s.detail).toContain('3 mais graves de 4');
  });
  it('o mesmo problema em vários bancos vira uma linha, com os nomes', () => {
    const backup = (subject: string) =>
      f(subject, 'HIGH', { ruleId: 'DB-013', subject, instanceId: 'i1' });
    const s = bank(true, 1, ['um', 'dois', 'tres', 'quatro', 'cinco'].map(backup));
    expect(s.detail).toBe('5 problemas abertos. Comece pelo primeiro.');
    expect(s.problems).toHaveLength(1);
    expect(s.problems[0]).toMatchObject({
      title: 'Backup atrasado ou ausente (5 casos)',
      href: '/diagnosticos?banco=i1',
    });
    expect(s.problems[0]!.note).toContain('um, dois, tres e mais 2 · detectado');
    const one = bank(true, 1, [backup('um')]).problems[0]!;
    expect([one.title, one.href]).toEqual(['Backup atrasado ou ausente: um', '/diagnosticos/um']);
  });
});

describe('situação do servidor (T-147)', () => {
  const row = (id: string, agentId: string, health: string, open = 0) => ({
    instance: { id, agentId, name: id },
    health,
    collectorsFailing: 0,
    findings: { open, bySeverity: { CRITICAL: 0, HIGH: open, MEDIUM: 0, LOW: 0, INFO: 0 } },
  });
  const data = {
    instances: [row('ok', 's1', 'up'), row('ruim', 's1', 'up', 1), row('outro', 's2', 'down')],
  } as unknown as GlobalDashboard;
  const agent = (status: AgentSummary['status']) => ({ status, lastHeartbeatAt: ago(30) });
  const at = new Date(NOW);

  it('lista só os bancos deste servidor, do pior para o melhor', () => {
    expect(serverBanks('s1', data, null).map((b) => b.id)).toEqual(['ruim', 'ok']);
  });
  it('sem sinal vence os bancos; sem lista não confirma', () => {
    const banks = serverBanks('s1', data, null);
    expect(serverSituation(agent('online'), banks, [], at).level).toBe('problem');
    expect(serverSituation(agent('offline'), banks, [], at).headline).toBe('Servidor sem sinal');
    expect(serverSituation(agent('online'), [banks[1]!], [f('d', 'HIGH')], at).headline).toBe(
      'Este servidor precisa de você agora',
    );
    expect(serverSituation(agent('online'), [banks[1]!], [f('d', 'MEDIUM')], at).level).toBe(
      'attention',
    );
    expect(serverSituation(agent('online'), [banks[1]!], null, at).level).toBe('unknown');
    expect(serverSituation(agent('online'), null, [], at).level).toBe('unknown');
    expect(serverSituation(agent('online'), [banks[1]!], [], at).level).toBe('ok');
    expect(serverSituation(agent('online'), [], [], at).detail).toContain('Nenhum banco');
  });
});
