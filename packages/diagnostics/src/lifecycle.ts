import type { EpochMs, EvaluationReport, Finding, RuleId, Severity } from './types';

/**
 * Deduplicação e ciclo de vida (E11-11, PRODUCT §10.4). Função pura: recebe os achados não
 * resolvidos do banco e o relatório de uma avaliação, devolve o que gravar.
 *
 * - Achado novo (dedupKey sem achado aberto) → `open` com status NEW.
 * - Detectado de novo numa avaliação posterior → `touch`: NEW vira OPEN, ACKNOWLEDGED e
 *   SUPPRESSED ficam como estão; a severidade só sobe (nunca desce sozinha).
 * - Resolução automática só com evidência objetiva: a regra rodou com dados e devolveu `ok`
 *   para a instância inteira. `insufficient_data` e `not_applicable` nunca resolvem.
 * - Avaliação repetida da mesma janela (retry do job) não conta de novo nem resolve.
 */

export type FindingStatus = 'NEW' | 'OPEN' | 'ACKNOWLEDGED' | 'RESOLVED' | 'SUPPRESSED';

export interface UnresolvedFinding {
  readonly id: string;
  readonly dedupKey: string;
  readonly ruleId: RuleId;
  readonly severity: Severity;
  readonly status: Exclude<FindingStatus, 'RESOLVED'>;
  readonly lastSeenAt: EpochMs;
}

export type LifecycleAction =
  | { readonly type: 'open'; readonly finding: Finding }
  | {
      readonly type: 'touch';
      readonly id: string;
      readonly finding: Finding;
      readonly status: Exclude<FindingStatus, 'RESOLVED'>;
      readonly severity: Severity;
      /** true quando a severidade subiu: grava as evidências novas. */
      readonly escalated: boolean;
    }
  | {
      readonly type: 'resolve';
      readonly id: string;
      readonly ruleId: RuleId;
      readonly ruleVersion: number;
      /** Motivo objetivo devolvido pela regra (ex.: "db_up = 1 em todas as amostras"). */
      readonly reason: string;
      readonly window: { readonly start: EpochMs; readonly end: EpochMs };
    };

const RANK: Record<Severity, number> = { INFO: 0, LOW: 1, MEDIUM: 2, HIGH: 3, CRITICAL: 4 };

export function maxSeverity(a: Severity, b: Severity): Severity {
  return RANK[a] >= RANK[b] ? a : b;
}

export function planLifecycle(
  unresolved: readonly UnresolvedFinding[],
  report: EvaluationReport,
): LifecycleAction[] {
  const byKey = new Map(unresolved.map((f) => [f.dedupKey, f]));
  const actions: LifecycleAction[] = [];

  for (const finding of report.findings) {
    const current = byKey.get(finding.dedupKey);
    if (!current) {
      actions.push({ type: 'open', finding });
      continue;
    }
    if (report.windowEnd <= current.lastSeenAt) continue;
    const severity = maxSeverity(current.severity, finding.severity);
    actions.push({
      type: 'touch',
      id: current.id,
      finding,
      status: current.status === 'NEW' ? 'OPEN' : current.status,
      severity,
      escalated: RANK[severity] > RANK[current.severity],
    });
  }

  for (const result of report.results) {
    if (result.status !== 'ok') continue;
    for (const f of unresolved) {
      if (f.ruleId !== result.ruleId || report.windowEnd <= f.lastSeenAt) continue;
      actions.push({
        type: 'resolve',
        id: f.id,
        ruleId: result.ruleId,
        ruleVersion: result.ruleVersion,
        reason: result.reason,
        window: { start: result.windowStart, end: report.windowEnd },
      });
    }
  }
  return actions;
}
