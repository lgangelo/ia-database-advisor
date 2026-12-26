import type { AgentSummary, GlobalDashboardInstance, InstanceLiveStatus } from '@advisor/contracts';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { bankLabels, BankPicker } from '@/components/BankPicker';
import { Pager } from '@/components/FleetTools';
import { findingsFilter, findingsQuery } from '@/lib/findings';
import { arrange, matches, pageOf } from '@/lib/fleet';
import { BANK_LIST, collectionIssue, DATABASE_LIST, SERVER_LIST } from '@/lib/fleet-specs';
import { bankState } from '@/lib/summary';

const all = { query: '', state: '', sort: '', page: 1 };

describe('busca em listas longas (T-153)', () => {
  it('ignora acento e maiúscula; todas as palavras, em qualquer campo', () => {
    expect(matches('producao erp', ['ERP Vendas', 'Produção'])).toBe(true);
    expect(matches('erp teste', ['ERP Vendas', 'Produção'])).toBe(false);
    expect(matches('  ', ['x', null])).toBe(true);
  });
  it('página inexistente cai na mais próxima', () => {
    const n = Array.from({ length: 45 }, (_, i) => i);
    expect(pageOf(n, 3, 20)).toEqual({ items: [40, 41, 42, 43, 44], page: 3, pages: 3 });
    expect(pageOf(n, 99, 20).page).toBe(3);
    expect(pageOf(n, NaN, 20).page).toBe(1);
    expect(pageOf([], 2, 20)).toEqual({ items: [], page: 1, pages: 1 });
  });
});

const agent = (name: string, status: AgentSummary['status']) =>
  ({ id: name, name, os: 'linux', status, hostname: null, agentVersion: null }) as AgentSummary;

describe('servidores', () => {
  const items = [
    agent('b', 'online'),
    agent('z', 'revoked'),
    agent('srv 10', 'offline'),
    agent('srv 2', 'offline'),
  ];
  const names = (c: object, pin?: string) =>
    arrange(items, SERVER_LIST, { ...all, ...c }, pin).items.map((a) => a.name);
  it('sem sinal primeiro, nome em ordem natural, revogado por último', () => {
    expect(names({})).toEqual(['srv 2', 'srv 10', 'b', 'z']);
  });
  it('filtra pela situação; opção desconhecida na URL não esconde nada', () => {
    expect(names({ state: 'online' })).toEqual(['b']);
    expect(names({ state: 'inventado', sort: 'inventado' })).toHaveLength(4);
  });
  it('o recém-criado aparece no topo mesmo fora do filtro', () => {
    expect(names({ state: 'online' }, 'z')).toEqual(['z', 'b']);
  });
});

const live = (x: object) =>
  ({
    instance: { id: 'i', name: 'ERP', engine: 'postgresql', environment: 'production' },
    agentName: 'srv',
    agentStatus: 'online',
    firstCollectionAt: '2026-12-24T10:00:00Z',
    connection: { state: 'ok', error: null },
    permissionErrors: [],
    ...x,
  }) as unknown as InstanceLiveStatus;

describe('bancos', () => {
  it('diz o que impede a coleta', () => {
    expect(collectionIssue(live({}))).toBeNull();
    expect(collectionIssue(live({ agentStatus: 'offline' }))).toBe('Servidor sem sinal');
    expect(collectionIssue(live({ connection: { state: 'failed' } }))).toContain('Falha');
    expect(collectionIssue(live({ firstCollectionAt: null }))).toBe('Ainda sem coleta');
    expect(collectionIssue(live({ permissionErrors: [{}] }))).toBe('Falta permissão');
  });
  it('a busca encontra pelo servidor, tipo e ambiente', () => {
    for (const query of ['srv', 'postgres', 'producao'])
      expect(arrange([live({})], DATABASE_LIST, { ...all, query }).found).toBe(1);
  });

  const bank = (
    name: string,
    health: GlobalDashboardInstance['health'],
    high = 0,
    use: number | null = null,
  ) => {
    const row = {
      instance: { id: name, name, engine: 'sqlserver', environment: 'production' },
      health,
      collectorsFailing: 0,
      lastSampleAt: null,
      stats: { connectionUsage: { current: use }, activeSessions: { current: null } },
      findings: {
        open: high,
        bySeverity: { CRITICAL: 0, HIGH: high, MEDIUM: 0, LOW: 0, INFO: 0 },
      },
    } as unknown as GlobalDashboardInstance;
    return { row, state: bankState(row, null) };
  };
  const rows = [
    bank('a', 'up', 0, 0.2),
    bank('b', 'up', 1),
    bank('c', 'down'),
    bank('d', 'no_data', 0, 0.9),
  ];
  const order = (c: object) =>
    arrange(rows, BANK_LIST, { ...all, ...c }).items.map((b) => b.row.instance.name);
  it('piores primeiro: fora do ar, com problema, sem dados, saudável', () => {
    expect(order({})).toEqual(['c', 'b', 'd', 'a']);
  });
  it('conexões: maior uso primeiro; sem dado vai para o fim, não vale zero', () => {
    expect(order({ sort: 'conexoes' })).toEqual(['d', 'a', 'b', 'c']);
  });
  it('filtros batem com a situação mostrada', () => {
    expect(order({ state: 'problema' })).toEqual(['c', 'b']);
    expect(order({ state: 'sem-dados' })).toEqual(['d']);
  });
});

describe('escolha de banco', () => {
  const options = (n: number) =>
    Array.from({ length: n }, (_, i) => ({
      id: `id${i}`,
      name: `Banco ${i}`,
      environment: 'production' as const,
    }));
  const render = (n: number) =>
    renderToStaticMarkup(
      <BankPicker id="x" options={options(n)} value={null} none="Todos" onChange={() => {}} />,
    );
  it('poucos: lista; muitos: campo com busca', () => {
    expect(render(5)).toContain('<select');
    expect(render(40)).toContain('<datalist');
    expect(render(40)).not.toContain('<select');
  });
  it('nome repetido não vira a mesma opção', () => {
    const twin = { id: 'z', name: 'Banco 0', environment: 'production' as const };
    const labels = bankLabels([...options(1), twin]).map((o) => o.label);
    expect(labels).toEqual(['Banco 0 · Produção', 'Banco 0 · Produção (2)']);
  });
  it('páginas: some com uma só; o botão sem destino continua focável', () => {
    const pager = (pages: number) =>
      renderToStaticMarkup(<Pager page={1} pages={pages} goTo={() => {}} label="x" />);
    expect(pager(1)).toBe('');
    expect(pager(3)).toContain('aria-disabled="true"');
    expect(pager(3)).not.toContain('disabled=""');
  });
});

describe('filtro de Diagnósticos', () => {
  const q = (s: string) => findingsQuery(findingsFilter(new URLSearchParams(s)));
  it('vai para o servidor, com página', () => {
    const id = '0193f6c2-0000-7000-8000-000000000001';
    expect(q(`situacao=todos&gravidade=high&banco=${id}&pagina=3`)).toBe(
      `state=all&limit=50&severity=HIGH&instanceId=${id}&offset=100`,
    );
  });
  it('valor inválido volta ao padrão', () => {
    expect(q('situacao=x&gravidade=x&banco=x&pagina=-4')).toBe('state=open&limit=50');
  });
});
