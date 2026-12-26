import {
  type AgentSummary,
  type GlobalDashboardInstance,
  type InstanceLiveStatus,
  supportedEngine,
} from '@advisor/contracts';
import { AGENT_OS_LABELS } from './agents';
import { ENGINE_LABELS } from './dashboard';
import type { ListSpec } from './fleet';
import { ENVIRONMENT_LABELS } from './onboarding';
import { type BankState, LEVEL_ORDER } from './summary';

/** Maior primeiro; sem dado vai para o fim, nunca vale zero. */
const desc = (a: number | null, b: number | null) =>
  a === b ? 0 : a === null ? 1 : b === null ? -1 : b - a;
const time = (iso: string | null) => (iso ? Date.parse(iso) : 0);

const AGENT_ORDER = { offline: 0, pending_install: 1, online: 2, revoked: 3 } as const;

export const SERVER_LIST: ListSpec<AgentSummary> = {
  prefix: 'servidor-',
  size: 10,
  id: (a) => a.id,
  name: (a) => a.name,
  fields: (a) => [a.name, a.hostname, AGENT_OS_LABELS[a.os], a.agentVersion],
  states: [
    { key: 'sem-sinal', label: 'Sem sinal', test: (a) => a.status === 'offline' },
    { key: 'online', label: 'Online', test: (a) => a.status === 'online' },
    {
      key: 'aguardando',
      label: 'Aguardando instalação',
      test: (a) => a.status === 'pending_install',
    },
    { key: 'revogado', label: 'Revogados', test: (a) => a.status === 'revoked' },
  ],
  sorts: [
    {
      key: 'pior',
      label: 'Sem sinal primeiro',
      compare: (a, b) => AGENT_ORDER[a.status] - AGENT_ORDER[b.status],
    },
    { key: 'nome', label: 'Nome', compare: () => 0 },
    {
      key: 'sinal',
      label: 'Sinal mais antigo',
      compare: (a, b) => time(a.lastHeartbeatAt) - time(b.lastHeartbeatAt),
    },
  ],
};

/** O que impede ou atrapalha a coleta deste banco; null = coletando. */
export function collectionIssue(s: InstanceLiveStatus): string | null {
  if (s.agentStatus === 'revoked') return 'Agente revogado';
  if (s.agentStatus === 'offline') return 'Servidor sem sinal';
  if (s.connection.state === 'failed') return 'Falha ao conectar no banco';
  if (!s.firstCollectionAt) return 'Ainda sem coleta';
  if (s.permissionErrors.length > 0) return 'Falta permissão';
  return null;
}

export const DATABASE_LIST: ListSpec<InstanceLiveStatus> = {
  prefix: 'banco-',
  size: 20,
  id: (s) => s.instance.id,
  name: (s) => s.instance.name,
  fields: (s) => [
    s.instance.name,
    s.agentName,
    supportedEngine(s.instance.engine).label,
    ENVIRONMENT_LABELS[s.instance.environment],
  ],
  states: [
    {
      key: 'pendente',
      label: 'Coleta com pendência',
      test: (s) => collectionIssue(s) !== null,
    },
    { key: 'coletando', label: 'Coletando', test: (s) => collectionIssue(s) === null },
    {
      key: 'producao',
      label: 'Só produção',
      test: (s) => s.instance.environment === 'production',
    },
  ],
  sorts: [
    {
      key: 'pior',
      label: 'Pendências primeiro',
      compare: (a, b) => Number(collectionIssue(b) !== null) - Number(collectionIssue(a) !== null),
    },
    { key: 'nome', label: 'Nome', compare: () => 0 },
    {
      key: 'servidor',
      label: 'Servidor',
      compare: (a, b) => a.agentName.localeCompare(b.agentName, 'pt-BR', { numeric: true }),
    },
    {
      key: 'coleta',
      label: 'Coleta mais antiga',
      compare: (a, b) => time(a.lastCollectionAt) - time(b.lastCollectionAt),
    },
  ],
};

export interface FleetBank {
  row: GlobalDashboardInstance;
  state: BankState;
}

const noData = ({ row }: FleetBank) => row.health === 'no_data' || row.health === 'unknown';

export const BANK_LIST: ListSpec<FleetBank> = {
  prefix: '',
  size: 20,
  id: (b) => b.row.instance.id,
  name: (b) => b.row.instance.name,
  fields: ({ row, state }) => [
    row.instance.name,
    ENGINE_LABELS[row.instance.engine],
    ENVIRONMENT_LABELS[row.instance.environment],
    state.label,
  ],
  states: [
    { key: 'problema', label: 'Com problema', test: (b) => b.state.level === 'problem' },
    { key: 'atencao', label: 'Pede atenção', test: (b) => b.state.level === 'attention' },
    { key: 'sem-dados', label: 'Sem dados agora', test: noData },
    { key: 'saudavel', label: 'Saudável', test: (b) => b.state.level === 'ok' },
  ],
  sorts: [
    {
      key: 'pior',
      label: 'Piores primeiro',
      compare: (a, b) =>
        LEVEL_ORDER[a.state.level] - LEVEL_ORDER[b.state.level] ||
        Number(b.row.health === 'down') - Number(a.row.health === 'down') ||
        b.row.findings.bySeverity.CRITICAL - a.row.findings.bySeverity.CRITICAL ||
        b.row.findings.bySeverity.HIGH - a.row.findings.bySeverity.HIGH,
    },
    { key: 'nome', label: 'Nome', compare: () => 0 },
    {
      key: 'conexoes',
      label: 'Mais perto do limite de conexões',
      compare: (a, b) =>
        desc(a.row.stats.connectionUsage.current, b.row.stats.connectionUsage.current),
    },
    {
      key: 'sessoes',
      label: 'Mais sessões ativas',
      compare: (a, b) =>
        desc(a.row.stats.activeSessions.current, b.row.stats.activeSessions.current),
    },
    {
      key: 'amostra',
      label: 'Dado mais antigo',
      compare: (a, b) => time(a.row.lastSampleAt) - time(b.row.lastSampleAt),
    },
  ],
};
