import type {
  GlobalDashboardInstance,
  InstanceLiveStatus,
  OnboardingResponse,
} from '@advisor/contracts';
import { describe, expect, it } from 'vitest';
import {
  capacityRows,
  connectionText,
  ENGINE_OPTIONS,
  pickVersion,
  progressOf,
  severityRows,
  stepState,
} from '@/lib/onboarding';
import { activeNav, orgNav } from '@/lib/workspace';

const ORG = '0193f6c2-0000-7000-8000-00000000000a';

const onboarding = (over: Partial<OnboardingResponse> = {}): OnboardingResponse => ({
  completed: false,
  completedAt: null,
  current: 'agent_installed',
  steps: [
    { key: 'organization', done: true, at: null },
    { key: 'server_registered', done: true, at: '2026-12-21T10:00:00.000Z' },
    { key: 'agent_installed', done: false, at: null },
    { key: 'agent_online', done: false, at: null },
    { key: 'instance_added', done: false, at: null },
    { key: 'first_collection', done: false, at: null },
  ],
  agents: [],
  instances: [],
  ...over,
});

const live = (over: Partial<InstanceLiveStatus> = {}): InstanceLiveStatus => ({
  instance: {
    id: '0193f6a0-1111-7222-8333-000000000001',
    agentId: '0193f6c2-0000-7000-8000-0000000000a1',
    name: 'ERP',
    engine: 'sqlserver',
    environment: 'production',
    collectionIntervalSeconds: null,
    createdAt: '2026-12-21T10:00:00.000Z',
  },
  agentName: 'Servidor',
  agentStatus: 'online',
  firstCollectionAt: null,
  lastCollectionAt: null,
  connection: { state: 'unknown', error: null },
  permissionErrors: [],
  partialCoverage: [],
  collectors: { ok: 0, error: 0, disabled: 0, starting: 0 },
  ...over,
});

describe('primeiros passos (E08)', () => {
  it('progresso e passo atual vêm da API (retomada)', () => {
    const o = onboarding();
    expect(progressOf(o)).toEqual({ done: 2, total: 6 });
    expect(stepState(o, 'server_registered')).toBe('done');
    expect(stepState(o, 'agent_installed')).toBe('current');
    expect(stepState(o, 'first_collection')).toBe('pending');
  });

  it('Oracle habilitado e marcado como prévia; versão antiga (19c) volta à padrão', () => {
    expect(ENGINE_OPTIONS.find((e) => e.engine === 'oracle')).toMatchObject({
      disabled: false,
      label: 'Oracle (prévia)',
    });
    expect(pickVersion('oracle', '19c')).toBe('19');
    expect(pickVersion('oracle', '26')).toBe('26');
    expect(ENGINE_OPTIONS.find((e) => e.engine === 'sqlserver')?.disabled).toBe(false);
  });

  it('versão lembrada só se for da D-17; senão a padrão', () => {
    expect(pickVersion('sqlserver', '2019')).toBe('2019');
    expect(pickVersion('sqlserver', '2016')).toBe('2022');
    expect(pickVersion('postgresql', null)).toBe('17');
  });

  it('texto da conexão no status ao vivo', () => {
    expect(connectionText(live())).toMatch(/Sem relato/);
    expect(connectionText(live({ agentStatus: 'pending_install' }))).toMatch(/não instalado/);
    expect(connectionText(live({ connection: { state: 'ok', error: null } }))).toBe('Conectado');
    expect(
      connectionText(
        live({
          connection: {
            state: 'failed',
            error: { code: 'AUTH_FAILED', message: 'login recusado' },
          },
        }),
      ),
    ).toBe('Falha: login recusado');
  });

  it('Primeiros passos sai do menu ao concluir, volta se reabrir e não pisca sem saber', () => {
    const keys = (done: boolean | null) => orgNav(ORG, 'viewer', done).map((i) => i.key);
    expect(keys(true)).not.toContain('primeiros-passos');
    expect(keys(null)).toEqual(keys(true));
    expect(keys(false)).toContain('primeiros-passos');
    expect(keys(true)).toEqual(keys(false).filter((k) => k !== 'primeiros-passos'));
  });

  it('menu tem um só item de painéis, e o item ativo é reconhecido', () => {
    const keys = orgNav(ORG, 'viewer', false).map((i) => i.key);
    expect(keys.slice(0, 3)).toEqual(['visao-geral', 'primeiros-passos', 'paineis']);
    expect(activeNav(`/orgs/${ORG}/primeiros-passos`, ORG)).toBe('primeiros-passos');
    expect(keys).not.toContain('painel');
    expect(activeNav(`/orgs/${ORG}/painel`, ORG)).toBe('paineis');
    expect(activeNav(`/orgs/${ORG}/paineis/dba`, ORG)).toBe('paineis');
  });
});

describe('painel global (E10-04)', () => {
  it('achados por severidade em ordem de gravidade, só os que existem', () => {
    expect(severityRows({ CRITICAL: 1, HIGH: 0, MEDIUM: 3, LOW: 0, INFO: 0 })).toEqual([
      { label: 'Crítico', value: 1 },
      { label: 'Médio', value: 3 },
    ]);
  });

  it('capacidade: maior uso primeiro, sem dado (ou sem limite) fora', () => {
    const row = (name: string, usage: number | null) =>
      ({
        instance: { name },
        stats: { connectionUsage: { current: usage } },
      }) as unknown as GlobalDashboardInstance;
    expect(capacityRows([row('a', 0.2), row('b', null), row('c', 0.9)])).toEqual([
      { label: 'c', value: 0.9 },
      { label: 'a', value: 0.2 },
    ]);
  });
});
