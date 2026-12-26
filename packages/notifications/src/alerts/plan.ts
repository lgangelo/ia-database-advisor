import {
  type FindingSeverity,
  PLAIN_FINDINGS,
  plainFinding,
  SEVERITY_RANK,
} from '@advisor/contracts';

/** Evento do ciclo de vida de um achado, já com o que a mensagem precisa. */
export interface AlertEvent {
  findingId: string;
  kind: 'opened' | 'escalated' | 'resolved';
  severity: FindingSeverity;
  ruleId: string;
  subject: string;
  instanceName: string;
  /** Só em problema do servidor (T-148): a mensagem cita o servidor, não o banco. */
  serverName?: string | undefined;
  firstSeenAt: Date;
  resolvedAt: Date | null;
}

export interface AlertItem {
  findingId: string;
  severity: FindingSeverity;
  title: string;
  meaning: string;
  instanceName: string;
  serverName?: string;
  /** Só nos abertos: quando começou (ISO). */
  since?: string;
  /** Só nos resolvidos. */
  durationMs?: number;
  escalated?: boolean;
}

export interface AlertMessage {
  test?: boolean;
  /** Junta os alertas que esperaram o limite diário de e-mails (T-159): lista todos. */
  summary?: boolean;
  organizationName: string;
  opened: AlertItem[];
  resolved: AlertItem[];
}

export interface AlertTarget {
  id: string;
  minSeverity: FindingSeverity;
  notifyResolved: boolean;
  /** Achados cuja abertura este destino já recebeu. */
  announced: ReadonlySet<string>;
}

export interface PlannedDelivery {
  destinationId: string;
  announced: string[];
  message: AlertMessage;
}

/**
 * Só o texto em linguagem comum e o nome do banco ou do servidor saem da plataforma. O texto técnico do achado
 * pode citar tabela, consulta ou usuário, então nunca é usado, nem para regra sem texto próprio.
 */
function toItem(e: AlertEvent): AlertItem {
  const text = Object.hasOwn(PLAIN_FINDINGS, e.ruleId)
    ? plainFinding({ ruleId: e.ruleId, subject: e.subject, title: '', summary: '' })
    : { title: 'Novo problema encontrado', meaning: 'Abra o Advisor para ver os detalhes.' };
  return {
    findingId: e.findingId,
    severity: e.severity,
    instanceName: e.instanceName,
    ...(e.serverName && { serverName: e.serverName }),
    ...text,
  };
}

/**
 * Quem recebe o quê. Função pura.
 * - Abertura ou agravamento: destinos cuja gravidade mínima foi alcançada.
 * - Agravamento que só agora alcança a gravidade mínima conta como abertura para aquele destino.
 * - Resolução: só para quem recebeu a abertura (senão a pessoa lê "resolvido" de algo que nunca viu).
 * - Abriu e resolveu no mesmo grupo: uma linha só, já como resolvido, mesmo para quem desligou os
 *   resolvidos (é a primeira notícia do problema).
 */
export function planDeliveries(
  organizationName: string,
  events: readonly AlertEvent[],
  targets: readonly AlertTarget[],
): PlannedDelivery[] {
  const byFinding = new Map<string, AlertEvent[]>();
  for (const e of events) byFinding.set(e.findingId, [...(byFinding.get(e.findingId) ?? []), e]);

  const out: PlannedDelivery[] = [];
  for (const target of targets) {
    const opened: AlertItem[] = [];
    const resolved: AlertItem[] = [];
    const announced: string[] = [];
    for (const [findingId, list] of byFinding) {
      const problems = list
        .filter(
          (e) =>
            e.kind !== 'resolved' && SEVERITY_RANK[e.severity] >= SEVERITY_RANK[target.minSeverity],
        )
        .sort((a, b) => SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity]);
      const end = list.find((e) => e.kind === 'resolved');
      const known = target.announced.has(findingId);
      if (end) {
        if (problems.length === 0 && !(known && target.notifyResolved)) continue;
        if (known && !target.notifyResolved) continue;
        resolved.push({
          ...toItem(end),
          ...(end.resolvedAt
            ? { durationMs: Math.max(0, end.resolvedAt.getTime() - end.firstSeenAt.getTime()) }
            : {}),
        });
      } else if (problems[0]) {
        opened.push({
          ...toItem(problems[0]),
          since: problems[0].firstSeenAt.toISOString(),
          ...(known ? { escalated: true } : {}),
        });
        announced.push(findingId);
      }
    }
    if (!opened.length && !resolved.length) continue;
    const bySeverity = (a: AlertItem, b: AlertItem) =>
      SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity] ||
      a.instanceName.localeCompare(b.instanceName, 'pt-BR');
    out.push({
      destinationId: target.id,
      announced,
      message: {
        organizationName,
        opened: opened.sort(bySeverity),
        resolved: resolved.sort(bySeverity),
      },
    });
  }
  return out;
}
