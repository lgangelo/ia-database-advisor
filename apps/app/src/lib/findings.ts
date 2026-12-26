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

/** Problemas por página em Diagnósticos (a API aceita até 100). */
export const FINDINGS_PAGE = 50;

export type FindingsState = 'open' | 'resolved' | 'all';
export interface FindingsFilter {
  state: FindingsState;
  severity: FindingSeverity | null;
  instanceId: string | null;
  page: number;
}

const STATE_PARAM: Record<string, FindingsState> = { resolvidos: 'resolved', todos: 'all' };
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** Filtro da URL; valor inválido volta ao padrão, nunca vira erro. */
export function findingsFilter(q: URLSearchParams): FindingsFilter {
  const severity = q.get('gravidade')?.toUpperCase();
  const bank = q.get('banco');
  return {
    state: STATE_PARAM[q.get('situacao') ?? ''] ?? 'open',
    severity: SEVERITY_ORDER.find((s) => s === severity) ?? null,
    instanceId: bank && UUID.test(bank) ? bank : null,
    page: Math.min(200, Math.max(1, Math.trunc(Number(q.get('pagina'))) || 1)),
  };
}

/** O filtro e a página valem no servidor: a lista cobre todos os problemas, não os primeiros. */
export function findingsQuery(f: FindingsFilter): string {
  const q = new URLSearchParams({ state: f.state, limit: String(FINDINGS_PAGE) });
  if (f.severity) q.set('severity', f.severity);
  if (f.instanceId) q.set('instanceId', f.instanceId);
  if (f.page > 1) q.set('offset', String((f.page - 1) * FINDINGS_PAGE));
  return q.toString();
}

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
