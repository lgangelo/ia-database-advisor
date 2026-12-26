import type { AgentSummary, FindingSummary, GlobalDashboardInstance } from '@advisor/contracts';
import { type GlobalDashboard, globalDashboardSchema } from '@advisor/contracts';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { HealthSummary } from '@/components/overview/HealthSummary';
import { type FindingsList, plainFinding, summarize } from '@/lib/summary';

const NOW = new Date('2026-12-25T12:00:00Z');
const ago = (h: number) => new Date(NOW.getTime() - h * 3_600_000).toISOString();
const uuid = (n: number) => `0193f6c2-0000-7000-8000-${String(n).padStart(12, '0')}`;
const stat = (current: number | null, unit: 'sessions' | 'connections' | 'ratio') => ({
  current,
  first: null,
  unit,
  lastSampleAt: current === null ? null : ago(0),
});

function bank(n: number, over: Partial<GlobalDashboardInstance> = {}): GlobalDashboardInstance {
  return {
    instance: {
      id: uuid(n),
      agentId: uuid(900),
      name: `Banco ${n}`,
      engine: 'postgresql',
      environment: 'production',
      collectionIntervalSeconds: null,
      createdAt: ago(100),
    },
    health: 'up',
    hasData: true,
    lastSampleAt: ago(0),
    stats: {
      activeSessions: stat(4, 'sessions'),
      blockedSessions: stat(0, 'sessions'),
      connections: stat(6, 'connections'),
      connectionsUsableMax: stat(17, 'connections'),
      connectionUsage: stat(6 / 17, 'ratio'),
      cpuUsage: stat(null, 'ratio'),
    },
    collectorsFailing: 0,
    findings: { open: 0, bySeverity: { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 0, INFO: 0 } },
    ...over,
  };
}
function dashboard(instances: GlobalDashboardInstance[], metricsAvailable = true): GlobalDashboard {
  return globalDashboardSchema.parse({
    range: '15m',
    filters: { instanceId: null, environment: null },
    options: [],
    generatedAt: ago(0),
    metricsAvailable,
    totals: {
      instances: instances.length,
      byHealth: { up: 0, down: 0, no_data: 0, unknown: 0 },
      findingsOpen: 0,
      findingsBySeverity: { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 0, INFO: 0 },
    },
    instances,
  });
}
function finding(n: number, over: Partial<FindingSummary> = {}): FindingSummary {
  return {
    id: uuid(500 + n),
    instanceId: uuid(1),
    instanceName: 'Banco 1',
    engine: 'postgresql',
    ruleId: 'DB-002',
    ruleVersion: 1,
    title: 'Sessões bloqueadas',
    summary: 'Resumo técnico.',
    subject: 'instance',
    severity: 'MEDIUM',
    dimension: 'concorrencia',
    status: 'OPEN',
    firstSeenAt: ago(1),
    lastSeenAt: ago(0),
    occurrences: 1,
    resolvedAt: null,
    ...over,
  };
}
const list = (...items: FindingSummary[]): FindingsList => ({ items, total: items.length });
const agent = (status: AgentSummary['status']) =>
  ({ id: uuid(900), name: 'Servidor 1', status, lastHeartbeatAt: ago(2) }) as AgentSummary;
const online = [agent('online')];

describe('Visão geral: problema do servidor (T-148)', () => {
  const server = { agentId: uuid(900), name: 'srv-01' };
  const disk = (over: Partial<FindingSummary> = {}) =>
    finding(1, { ruleId: 'DB-014', subject: '/dados', severity: 'HIGH', server, ...over });

  it('fala do servidor uma vez, sem culpar um banco', () => {
    const s = summarize(dashboard([bank(1), bank(2)]), list(disk()), list(), online, NOW);
    expect(s).toMatchObject({ level: 'problem', headline: '1 servidor precisa de você agora' });
    expect(s.items).toHaveLength(1);
    expect(s.items[0]).toMatchObject({
      where: 'Servidor srv-01',
      title: 'O disco do servidor está enchendo: /dados',
    });
    expect(s.banks.every((b) => b.state.level === 'ok')).toBe(true);
  });

  it('médio vira atenção; silenciado não conta; banco com problema vem primeiro', () => {
    const at = (...f: FindingSummary[]) =>
      summarize(dashboard([bank(1)]), list(...f), list(), online, NOW);
    expect(at(disk({ severity: 'MEDIUM' })).headline).toBe('1 servidor merece atenção');
    expect(at(disk({ status: 'SUPPRESSED' })).level).toBe('ok');
    expect(at(disk(), finding(2, { severity: 'HIGH' })).headline).toBe(
      '1 banco precisa de você agora',
    );
  });
});

describe('Visão geral: situação', () => {
  it('tudo certo só com dado, sem achado e com o agente respondendo', () => {
    const s = summarize(dashboard([bank(1)]), list(), list(), online, NOW);
    expect(s).toMatchObject({ level: 'ok', headline: 'Tudo certo com o seu banco', healthy: 1 });
    expect(s.items).toEqual([]);
  });

  it('backup: só é dado como verificado onde o agente leu o histórico', () => {
    const reads = (...ids: number[]) =>
      [
        {
          ...agent('online'),
          heartbeat: {
            collectors: ids.map((n) => ({
              id: 'sqlserver.backups',
              instanceRef: uuid(n),
              state: 'ok',
            })),
          },
        },
      ] as unknown as AgentSummary[];
    const detail = (agents: AgentSummary[]) =>
      summarize(dashboard([bank(1), bank(2)]), list(), list(), agents, NOW).detail;
    expect(detail(online)).toContain('O backup ainda não é verificado aqui.');
    expect(detail(reads(1))).toContain('ainda não é verificado em 1 banco.');
    expect(detail(reads(1, 2))).toContain('também está em dia');
  });

  it('achado médio pede atenção; alto é problema e o banco vem primeiro', () => {
    const medium = summarize(dashboard([bank(1)]), list(finding(1)), list(), online, NOW);
    expect(medium).toMatchObject({ level: 'attention', headline: '1 banco merece atenção' });
    const high = summarize(
      dashboard([bank(2), bank(1)]),
      list(finding(1, { severity: 'HIGH' })),
      list(),
      online,
      NOW,
    );
    expect(high).toMatchObject({ level: 'problem', headline: '1 banco precisa de você agora' });
    expect(high.banks.map((b) => b.state.label)).toEqual(['Com problema', 'Saudável']);
  });

  it('uma causa, um problema: a espera por bloqueio entra no bloqueio (T-151)', () => {
    const wait = (over = {}) =>
      finding(2, {
        ruleId: 'DB-006',
        summary: 'Em média...; principais classes de espera: lock (90%), cpu (10%).',
        ...over,
      });
    const items = (...f: FindingSummary[]) =>
      summarize(dashboard([bank(1), bank(2)]), list(...f), list(), online, NOW).items;
    const one = items(finding(1), wait());
    expect(one).toHaveLength(1);
    expect(one[0]!.also).toBe('O banco está esperando demais');
    // Outro banco, outra causa ou bloqueio ausente: cada um continua na lista.
    expect(items(finding(1), wait({ instanceId: uuid(2) }))).toHaveLength(2);
    expect(
      items(finding(1), wait({ summary: 'principais classes de espera: cpu (90%), lock (10%).' })),
    ).toHaveLength(2);
    expect(items(wait())).toHaveLength(1);
  });

  it('silenciado não pede atenção; baixo vira sugestão; reconhecido continua aberto', () => {
    const s = summarize(
      dashboard([bank(1)]),
      list(finding(1, { status: 'SUPPRESSED' }), finding(2, { severity: 'LOW' })),
      list(),
      online,
      NOW,
    );
    expect(s).toMatchObject({ level: 'ok', suggestions: 1, items: [] });
    const ack = summarize(
      dashboard([bank(1)]),
      list(finding(1, { status: 'ACKNOWLEDGED' })),
      list(),
      online,
      NOW,
    );
    expect(ack.level).toBe('attention');
  });

  it('falta de dado nunca vira saúde', () => {
    const noData = summarize(
      dashboard([bank(1, { health: 'no_data', lastSampleAt: null })]),
      list(),
      list(),
      online,
      NOW,
    );
    expect(noData.level).toBe('attention');
    expect(noData.items[0]?.title).toBe('Não estamos recebendo dados');
    const vmDown = summarize(
      dashboard([bank(1, { health: 'unknown' })], false),
      list(),
      list(),
      online,
      NOW,
    );
    expect(vmDown.level).toBe('unknown');
    // A lista de achados não carregou: não dá para dizer que está tudo certo.
    const noList = summarize(dashboard([bank(1)]), null, null, online, NOW);
    expect(noList).toMatchObject({ level: 'unknown', last24h: null });
  });

  it('banco fora do ar aparece uma vez, com ou sem o achado DB-001', () => {
    const down = dashboard([bank(1, { health: 'down' })]);
    const without = summarize(down, list(), list(), online, NOW);
    expect(without.items.map((i) => i.title)).toEqual(['O banco está fora do ar']);
    const f = finding(1, { ruleId: 'DB-001', severity: 'CRITICAL' });
    expect(summarize(down, list(f), list(), online, NOW).items).toHaveLength(1);
  });

  it('agente sem sinal pede atenção mesmo com o banco ainda no ar', () => {
    const s = summarize(dashboard([bank(1)]), list(), list(), [agent('offline')], NOW);
    expect(s).toMatchObject({ level: 'attention', headline: '1 servidor está sem sinal' });
    expect(s.servers).toEqual({ online: 0, total: 1 });
  });

  it('24 horas: conta detectados e resolvidos; lista cortada não gera número', () => {
    const old = finding(3, { firstSeenAt: ago(50), resolvedAt: ago(40), status: 'RESOLVED' });
    const fixed = finding(2, { firstSeenAt: ago(5), resolvedAt: ago(4), status: 'RESOLVED' });
    const s = summarize(dashboard([bank(1)]), list(finding(1)), list(fixed, old), online, NOW);
    expect(s.last24h).toEqual({ detected: 2, resolved: 1 });
    const cut = { items: [fixed], total: 300 };
    expect(summarize(dashboard([bank(1)]), list(), cut, online, NOW).last24h).toBeNull();
  });

  it('lista de abertos cortada: usa as contagens por banco da API', () => {
    const row = bank(1, {
      findings: { open: 1, bySeverity: { CRITICAL: 0, HIGH: 1, MEDIUM: 0, LOW: 0, INFO: 0 } },
    });
    const s = summarize(dashboard([row]), { items: [], total: 101 }, list(), online, NOW);
    expect(s.level).toBe('problem');
  });
});

describe('Visão geral: textos e tela', () => {
  it('toda regra atual tem texto simples; regra nova usa o texto do achado', () => {
    for (const id of ['01', '02', '03', '04', '05', '06', '07', '08', '09', '10', '12']) {
      const f = finding(1, { ruleId: `DB-0${id}` });
      expect(plainFinding(f).title, f.ruleId).not.toBe(f.title);
    }
    expect(plainFinding(finding(1, { ruleId: 'DB-099' }))).toEqual({
      title: 'Sessões bloqueadas',
      meaning: 'Resumo técnico.',
    });
  });

  it('DB-008: índice sem uso não é anunciado como ganho de velocidade', () => {
    const unused = finding(1, { ruleId: 'DB-008', subject: 'erp:indices-sem-uso' });
    expect(plainFinding(unused).title).toBe('Há índice que ninguém usa');
    const missing = finding(1, { ruleId: 'DB-008', subject: 'erp' });
    expect(plainFinding(missing).title).toBe('Um índice pode acelerar o banco');
  });

  it('mostra o problema em linguagem comum, com o nome técnico e o link', () => {
    const s = summarize(dashboard([bank(1)]), list(finding(1)), list(), online, NOW);
    const html = renderToStaticMarkup(<HealthSummary summary={s} base="/orgs/o1" />);
    expect(html).toContain('Consultas travadas');
    expect(html).toContain('DB-002 · Sessões bloqueadas');
    expect(html).toContain(`href="/orgs/o1/diagnosticos/${uuid(501)}"`);
    expect(html).toContain('6 de 17');
  });

  it('sem amostra mostra "sem dado", nunca zero', () => {
    const row = bank(1, { health: 'no_data', lastSampleAt: null });
    row.stats.activeSessions = stat(null, 'sessions');
    row.stats.connections = stat(null, 'connections');
    row.stats.connectionUsage = stat(null, 'ratio');
    const s = summarize(dashboard([row]), list(), list(), online, NOW);
    const html = renderToStaticMarkup(<HealthSummary summary={s} base="" />);
    expect(html).toContain('<dt>Em atividade agora</dt><dd>sem dado</dd>');
    expect(html).not.toContain('bank-meter');
  });
});
