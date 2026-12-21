import type { AgentOs, AgentStatus, Role } from '@advisor/contracts';

/** Espelho, só para a interface, da permissão `instances.manage` (a API sempre revalida). */
export function canManageAgents(role: Role): boolean {
  return role === 'owner' || role === 'admin' || role === 'member';
}

export const AGENT_STATUS_LABELS: Record<AgentStatus, string> = {
  pending_install: 'Aguardando instalação',
  online: 'Online',
  offline: 'Sem sinal',
  revoked: 'Revogado',
};

export const AGENT_OS_LABELS: Record<AgentOs, string> = {
  linux: 'Linux',
  windows: 'Windows',
};

/** "há 2 min", "há 3 h"… para o último sinal; null → "nunca". */
export function timeAgo(iso: string | null, now: Date = new Date()): string {
  if (!iso) return 'nunca';
  const sec = Math.max(0, Math.round((now.getTime() - new Date(iso).getTime()) / 1000));
  if (sec < 60) return 'agora há pouco';
  const min = Math.round(sec / 60);
  if (min < 60) return `há ${min} min`;
  const h = Math.round(min / 60);
  if (h < 48) return `há ${h} h`;
  return `há ${Math.round(h / 24)} dias`;
}
