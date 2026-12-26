import type {
  AgentSummary,
  FindingDimension,
  FindingEvidence,
  FindingSeverity,
  FindingsCounts,
  FindingStatus,
  Role,
} from '@advisor/contracts';

/** Espelho, só para a interface, da permissão `findings.update` (a API sempre revalida). */
export function canUpdateFindings(role: Role): boolean {
  return role === 'owner' || role === 'admin' || role === 'member';
}

export const SEVERITY_LABELS: Record<FindingSeverity, string> = {
  CRITICAL: 'Crítico',
  HIGH: 'Alto',
  MEDIUM: 'Médio',
  LOW: 'Baixo',
  INFO: 'Informativo',
};

export const SEVERITY_ORDER: FindingSeverity[] = ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW', 'INFO'];

export const STATUS_LABELS: Record<FindingStatus, string> = {
  NEW: 'Novo',
  OPEN: 'Aberto',
  ACKNOWLEDGED: 'Em tratamento',
  SUPPRESSED: 'Silenciado',
  RESOLVED: 'Resolvido',
};

export const DIMENSION_LABELS: Record<FindingDimension, string> = {
  disponibilidade: 'Disponibilidade',
  performance: 'Performance',
  concorrencia: 'Concorrência',
  capacidade: 'Capacidade',
  saude_operacional: 'Saúde operacional',
};

export const EVIDENCE_ROLE_LABELS: Record<FindingEvidence['role'], string> = {
  detected: 'Detectado',
  escalated: 'Severidade aumentou',
  resolved: 'Resolvido',
};

export interface StatusAction {
  to: 'ACKNOWLEDGED' | 'SUPPRESSED' | 'OPEN';
  label: string;
}

/**
 * Ações manuais possíveis a partir do status (mesma tabela do servidor). Resolver nunca é
 * manual: só uma avaliação sem o problema resolve, com evidência.
 */
export function statusActions(status: FindingStatus): StatusAction[] {
  switch (status) {
    case 'NEW':
    case 'OPEN':
      return [
        { to: 'ACKNOWLEDGED', label: 'Estou cuidando' },
        { to: 'SUPPRESSED', label: 'Silenciar' },
      ];
    case 'ACKNOWLEDGED':
      return [
        { to: 'OPEN', label: 'Não estou mais cuidando' },
        { to: 'SUPPRESSED', label: 'Silenciar' },
      ];
    case 'SUPPRESSED':
      return [
        { to: 'OPEN', label: 'Voltar a mostrar' },
        { to: 'ACKNOWLEDGED', label: 'Estou cuidando' },
      ];
    case 'RESOLVED':
      return [];
  }
}

/** Valor de evidência legível: números com vírgula decimal, nulos como "—". */
export function formatEvidenceValue(v: number | string | boolean | null): string {
  if (v === null) return '—';
  if (typeof v === 'boolean') return v ? 'sim' : 'não';
  if (typeof v === 'number') return v.toLocaleString('pt-BR', { maximumFractionDigits: 2 });
  return v;
}

/** Parâmetro da regra (ms viram "1 min", "30 s"); marca quando ainda é provisório (P-29). */
export function formatParam(name: string, value: number): string {
  if (/Ms$/.test(name)) {
    if (value % 60_000 === 0) return `${value / 60_000} min`;
    return `${(value / 1000).toLocaleString('pt-BR')} s`;
  }
  return value.toLocaleString('pt-BR', { maximumFractionDigits: 2 });
}

/** Legenda do card "Achados abertos": diz de onde vem o número (ou por que não há). */
export function findingsNote(counts: FindingsCounts | null, agents: AgentSummary[] | null): string {
  if (!counts) return 'Ver diagnósticos →';
  if (counts.open > 0) {
    const critical = counts.bySeverity.CRITICAL;
    return critical > 0 ? `${critical} crítico(s) · ver diagnósticos →` : 'Ver diagnósticos →';
  }
  if (!agents || !agents.some((a) => a.lastHeartbeatAt))
    return 'Aparecem depois do primeiro agente.';
  return 'Nenhum problema detectado · ver diagnósticos →';
}
