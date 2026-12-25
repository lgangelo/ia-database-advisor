import {
  type GlobalDashboard,
  type GlobalDashboardInstance,
  panelLayoutSchema,
} from '@advisor/contracts';
import { describe, expect, it } from 'vitest';
import { hasIsolatedPoints } from '@/lib/dashboard';
import {
  needsFilterInstance,
  panelBank,
  plainAttention,
  plainSummary,
  plainSummaryLines,
  readingOrder,
  ROLE_PANELS,
} from '@/lib/panels';

const stat = (current: number | null) => ({
  current,
  first: current,
  unit: 'ratio' as const,
  lastSampleAt: current === null ? null : '2026-12-24T10:00:00Z',
});
const row = (
  id: string,
  health: GlobalDashboardInstance['health'],
  usage: number | null,
  sev: Partial<GlobalDashboardInstance['findings']['bySeverity']> = {},
): GlobalDashboardInstance => {
  const bySeverity = { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 0, INFO: 0, ...sev };
  return {
    instance: {
      id,
      agentId: id,
      name: id,
      engine: 'postgresql',
      environment: 'production',
      collectionIntervalSeconds: null,
      createdAt: '2026-12-01T00:00:00Z',
    },
    health,
    hasData: health === 'up' || health === 'down',
    lastSampleAt: null,
    stats: {
      activeSessions: stat(null),
      blockedSessions: stat(null),
      connections: stat(null),
      connectionsUsableMax: stat(null),
      connectionUsage: stat(usage),
      cpuUsage: stat(null),
    },
    collectorsFailing: 0,
    findings: { open: Object.values(bySeverity).reduce((a, b) => a + b, 0), bySeverity },
  } as GlobalDashboardInstance;
};
const global = (rows: GlobalDashboardInstance[], metricsAvailable = true): GlobalDashboard => {
  const s = { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 0, INFO: 0 };
  for (const r of rows)
    for (const k of Object.keys(s) as (keyof typeof s)[]) s[k] += r.findings.bySeverity[k];
  return {
    range: '15m',
    filters: { instanceId: null, environment: null },
    options: [],
    generatedAt: '2026-12-24T10:00:00Z',
    metricsAvailable,
    totals: {
      instances: rows.length,
      byHealth: { up: 0, down: 0, no_data: 0, unknown: 0 },
      findingsOpen: 0,
      findingsBySeverity: s,
    },
    instances: rows,
  };
};

describe('painéis prontos por papel (E10-07)', () => {
  it('os três layouts são válidos pelo mesmo schema do servidor (E10-08)', () => {
    expect(ROLE_PANELS.map((p) => p.key)).toEqual(['gestor', 'dba', 'desenvolvedor']);
    for (const p of ROLE_PANELS) expect(panelLayoutSchema.safeParse(p.layout).success).toBe(true);
  });

  it('gestor só usa widgets em linguagem simples, sem banco no filtro', () => {
    const gestor = ROLE_PANELS.find((p) => p.key === 'gestor')!;
    expect(gestor.layout.widgets.map((w) => w.type)).toEqual([
      'org.plain_summary',
      'org.plain_instances',
    ]);
    expect(needsFilterInstance(gestor.layout)).toBe(false);
    expect(needsFilterInstance(ROLE_PANELS.find((p) => p.key === 'desenvolvedor')!.layout)).toBe(
      true,
    );
  });

  it('ordem de leitura: linha, depois coluna', () => {
    expect(
      readingOrder([
        { x: 6, y: 0 },
        { x: 0, y: 2 },
        { x: 0, y: 0 },
      ]),
    ).toEqual([
      { x: 0, y: 0 },
      { x: 6, y: 0 },
      { x: 0, y: 2 },
    ]);
  });
});

describe('resumo de gestão sem jargão e sem falso "tudo bem"', () => {
  it('tudo funcionando, sem problemas, com folga', () => {
    const lines = plainSummaryLines(
      plainSummary(global([row('a', 'up', 0.2), row('b', 'up', 0.5)])),
    );
    expect(lines.map((l) => l.text)).toEqual([
      'Todos os 2 bancos estão funcionando.',
      'Nenhum problema urgente em aberto.',
      'Todos com folga de acessos simultâneos.',
    ]);
  });

  it('sem dado aparece como ausente, nunca como funcionando ou folga', () => {
    const g = global(
      [row('a', 'up', 0.9, { CRITICAL: 1, MEDIUM: 2 }), row('b', 'no_data', null)],
      false,
    );
    const p = plainSummary(g);
    expect(p).toMatchObject({
      ok: 1,
      unknown: 1,
      urgent: 1,
      watch: 2,
      nearCapacity: 1,
      capacityUnknown: 1,
    });
    const text = plainSummaryLines(p).map((l) => l.text);
    expect(text).toContain('1 de 2 bancos funcionando.');
    expect(text).toContain(
      '1 banco sem informação recente: não dá para dizer se está funcionando.',
    );
    expect(text).toContain(
      'As medições estão fora do ar agora; os problemas já encontrados continuam valendo.',
    );
    expect(text).toContain('1 problema urgente para resolver.');
    expect(text).toContain('1 banco perto do limite de acessos simultâneos.');
    expect(text.join(' ')).not.toMatch(/Todos com folga/);
  });

  it('nenhum banco informou capacidade: diz que não há informação', () => {
    const text = plainSummaryLines(plainSummary(global([row('a', 'no_data', null)]))).map(
      (l) => l.text,
    );
    expect(text).toContain('Sem informação sobre a capacidade de acessos simultâneos.');
    expect(plainSummaryLines(plainSummary(global([])))[0]!.text).toBe('Nenhum banco neste filtro.');
  });

  it('o que pede atenção num banco', () => {
    expect(plainAttention(row('a', 'up', null, { HIGH: 2 }))).toBe('2 problemas urgentes');
    expect(plainAttention(row('a', 'up', null, { LOW: 1 }))).toBe('1 ponto para acompanhar');
    expect(plainAttention(row('a', 'up', null))).toBe('Nada pendente');
    expect(plainAttention(row('a', 'unknown', null))).toBe('Sem informação para avaliar');
  });
});

describe('gráfico de linha com buracos', () => {
  it('ponto isolado pede marcador; série contínua não', () => {
    expect(
      hasIsolatedPoints([
        [0, null],
        [1, 5],
        [2, null],
      ]),
    ).toBe(true);
    expect(
      hasIsolatedPoints([
        [0, 1],
        [1, 5],
        [2, null],
      ]),
    ).toBe(false);
    expect(hasIsolatedPoints([[0, 3]])).toBe(true);
    expect(hasIsolatedPoints([])).toBe(false);
  });
});

describe('banco do painel (painel de um banco nunca abre vazio)', () => {
  const banks = [
    { id: 'a', environment: 'production' },
    { id: 'b', environment: 'development' },
  ];
  const layoutOf = (key: string) => ROLE_PANELS.find((p) => p.key === key)!.layout;
  const none = { instanceId: null, environment: null };

  it('Desenvolvimento: abre no primeiro banco e ignora o ambiente do link', () => {
    const dev = layoutOf('desenvolvedor');
    expect(panelBank(dev, none, banks)).toEqual({ single: true, id: 'a', automatic: true });
    expect(panelBank(dev, { ...none, environment: 'staging' }, banks).id).toBe('a');
    expect(panelBank(dev, { ...none, instanceId: 'b' }, banks)).toEqual({
      single: true,
      id: 'b',
      automatic: false,
    });
    expect(panelBank(dev, none, []).id).toBeNull();
  });

  it('DBA: mantém "Todos" e usa o primeiro banco do ambiente filtrado', () => {
    const dba = layoutOf('dba');
    expect(panelBank(dba, none, banks)).toEqual({ single: false, id: 'a', automatic: true });
    expect(panelBank(dba, { ...none, environment: 'development' }, banks).id).toBe('b');
    expect(panelBank(dba, { ...none, environment: 'staging' }, banks).id).toBeNull();
  });

  it('Gestão: não precisa de banco', () => {
    expect(panelBank(layoutOf('gestor'), none, banks).id).toBeNull();
  });
});
