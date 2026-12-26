import { newId } from '@advisor/core';
import { SEVERITY_RANK } from '@advisor/contracts';
import type pg from 'pg';
import type { AlertItem, AlertMessage } from './plan';

type Queryable = Pick<pg.PoolClient, 'query'>;

/** Limite diário de e-mails de AVISO. Ausente = sem limite. E-mail de conta não passa por aqui. */
export interface EmailDailyLimits {
  perOrganization?: number | undefined;
  /** Por pessoa, dentro da organização. */
  perRecipient?: number | undefined;
}

/** O dia do limite vira à meia-noite deste fuso, o mesmo para todas as organizações. */
export const ALERT_DAY_ZONE = 'America/Sao_Paulo';
/** Itens por resumo: cabe na coluna `message` e no corpo de um e-mail. O que passar vai em outro. */
export const SUMMARY_MAX_ITEMS = 100;

export type EmailDecision = 'send' | 'last' | 'hold';

/**
 * Função pura. `last` é o último e-mail do dia: leva o alerta e diz que o resto vem num resumo.
 * A cota da organização guarda uma vaga para cada pessoa que ainda não soube do limite, para
 * ninguém parar de receber sem explicação.
 */
export function decideEmail(p: {
  limits: EmailDailyLimits;
  organizationSent: number;
  recipientSent: number;
  /** Esta pessoa já recebeu o último do dia, ou já tem alerta esperando o resumo. */
  waiting: boolean;
  /** Outras pessoas que recebem alertas e ainda não souberam do limite hoje. */
  othersUntold: number;
}): EmailDecision {
  const org = (p.limits.perOrganization ?? Infinity) - p.organizationSent;
  const person = (p.limits.perRecipient ?? Infinity) - p.recipientSent;
  if (p.waiting || org <= 0 || person <= 0) return 'hold';
  return person === 1 || org <= p.othersUntold + 1 ? 'last' : 'send';
}

export interface EmailReservation {
  decision: EmailDecision;
  day: string;
  /** Começo do dia seguinte, quando o resumo sai. */
  nextDay: Date;
}

/** Reserva uma vaga antes do envio: dois workers ao mesmo tempo não passam juntos do limite. */
export async function reserveEmail(
  client: Queryable,
  orgId: string,
  destination: { id: string; userId: string },
  limits: EmailDailyLimits,
  recipientSql: string,
): Promise<EmailReservation> {
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
    `alert-email:${orgId}`,
  ]);
  const { rows } = await client.query<{
    day: string;
    next_day: Date;
    org_sent: number;
    own_sent: number;
    waiting: boolean;
    others: number;
  }>(
    `SELECT t.day::text AS day, (t.day + 1)::timestamp AT TIME ZONE '${ALERT_DAY_ZONE}' AS next_day,
            (SELECT coalesce(sum(u.sent), 0)::int FROM alert_email_usage u
              WHERE u.organization_id = $1 AND u.day = t.day) AS org_sent,
            (SELECT coalesce(max(u.sent), 0) FROM alert_email_usage u
              WHERE u.organization_id = $1 AND u.day = t.day AND u.user_id = $2) AS own_sent,
            (EXISTS (SELECT 1 FROM alert_email_usage u
                      WHERE u.organization_id = $1 AND u.day = t.day AND u.user_id = $2
                        AND u.limit_reached_at IS NOT NULL)
              OR EXISTS (SELECT 1 FROM alert_deliveries h
                          WHERE h.destination_id = $3 AND h.status = 'held'
                            AND h.next_attempt_at > now())) AS waiting,
            (SELECT count(*)::int FROM alert_destinations d
              WHERE d.organization_id = $1 AND d.kind = 'email' AND d.enabled AND d.user_id <> $2
                AND EXISTS (${recipientSql})
                AND NOT EXISTS (SELECT 1 FROM alert_email_usage u
                                 WHERE u.organization_id = $1 AND u.day = t.day
                                   AND u.user_id = d.user_id AND u.limit_reached_at IS NOT NULL)
            ) AS others
       FROM (SELECT (now() AT TIME ZONE '${ALERT_DAY_ZONE}')::date AS day) t`,
    [orgId, destination.userId, destination.id],
  );
  const r = rows[0]!;
  const decision = decideEmail({
    limits,
    organizationSent: r.org_sent,
    recipientSent: r.own_sent,
    waiting: r.waiting,
    othersUntold: r.others,
  });
  await client.query(
    `INSERT INTO alert_email_usage AS u (organization_id, day, user_id, sent, limit_reached_at)
     VALUES ($1, $2, $3, $4, CASE WHEN $5 THEN now() END)
     ON CONFLICT (organization_id, day, user_id) DO UPDATE
        SET sent = u.sent + excluded.sent,
            limit_reached_at = coalesce(u.limit_reached_at, excluded.limit_reached_at)`,
    [orgId, r.day, destination.userId, decision === 'hold' ? 0 : 1, decision !== 'send'],
  );
  return { decision, day: r.day, nextDay: r.next_day };
}

/** O envio falhou: devolve a vaga e, se era o último do dia, a pessoa ainda não soube do limite. */
export async function refundEmail(
  client: Queryable,
  orgId: string,
  userId: string,
  reservation: EmailReservation,
): Promise<void> {
  await client.query(
    `UPDATE alert_email_usage
        SET sent = greatest(sent - 1, 0),
            limit_reached_at = CASE WHEN $4 THEN NULL ELSE limit_reached_at END
      WHERE organization_id = $1 AND day = $2 AND user_id = $3`,
    [orgId, reservation.day, userId, reservation.decision === 'last'],
  );
}

interface FindingState {
  status: string;
  first_seen_at: Date;
  resolved_at: Date | null;
}

/**
 * Junta mensagens que esperaram num resumo só, em ordem de chegada: cada problema aparece uma vez,
 * com o estado de agora. Nenhum fica de fora; o que não couber num resumo vai no seguinte.
 */
export function summarize(
  messages: readonly AlertMessage[],
  findings: ReadonlyMap<string, FindingState>,
): AlertMessage[] {
  const items = new Map<string, { item: AlertItem; open: boolean }>();
  for (const m of messages) {
    for (const item of m.opened) items.set(item.findingId, { item, open: true });
    for (const item of m.resolved) items.set(item.findingId, { item, open: false });
  }
  const list = [...items.values()].map(({ item, open }) => {
    // O texto longo fica de fora: o resumo pode ter muitos itens, e cada um leva o link.
    const { since, durationMs, ...rest } = { ...item, meaning: '' };
    const f = findings.get(item.findingId);
    if (open && f?.status !== 'RESOLVED') {
      return { open: true, item: { ...rest, ...(since && { since }) } };
    }
    const ms = f?.resolved_at ? f.resolved_at.getTime() - f.first_seen_at.getTime() : durationMs;
    return {
      open: false,
      item: { ...rest, ...(ms !== undefined && { durationMs: Math.max(0, ms) }) },
    };
  });
  list.sort(
    (a, b) =>
      Number(b.open) - Number(a.open) ||
      SEVERITY_RANK[b.item.severity] - SEVERITY_RANK[a.item.severity] ||
      a.item.instanceName.localeCompare(b.item.instanceName, 'pt-BR'),
  );
  const out: AlertMessage[] = [];
  for (let i = 0; i < list.length; i += SUMMARY_MAX_ITEMS) {
    const part = list.slice(i, i + SUMMARY_MAX_ITEMS);
    out.push({
      organizationName: messages[0]!.organizationName,
      summary: true,
      opened: part.filter((x) => x.open).map((x) => x.item),
      resolved: part.filter((x) => !x.open).map((x) => x.item),
    });
  }
  return out;
}

/** Virou o dia: o que esperava vira resumo na fila normal, na frente dos alertas novos. */
export async function releaseHeld(client: Queryable, orgId: string): Promise<number> {
  const { rows } = await client.query<{
    id: string;
    destination_id: string;
    announced: string[];
    message: AlertMessage;
    created_at: Date;
  }>(
    `SELECT id, destination_id, announced::text[] AS announced, message, created_at
       FROM alert_deliveries
      WHERE organization_id = $1 AND status = 'held' AND next_attempt_at <= now()
      ORDER BY created_at, id
        FOR UPDATE`,
    [orgId],
  );
  if (!rows.length) return 0;
  const { rows: found } = await client.query<FindingState & { id: string }>(
    'SELECT id, status, first_seen_at, resolved_at FROM findings WHERE id = ANY($1::uuid[])',
    [
      [
        ...new Set(
          rows.flatMap((r) => [...r.message.opened, ...r.message.resolved].map((i) => i.findingId)),
        ),
      ],
    ],
  );
  const findings = new Map(found.map((f) => [f.id, f]));
  const byDestination = new Map<string, typeof rows>();
  for (const r of rows) {
    byDestination.set(r.destination_id, [...(byDestination.get(r.destination_id) ?? []), r]);
  }
  let released = 0;
  for (const [destinationId, held] of byDestination) {
    const announced = new Set(held.flatMap((r) => r.announced));
    const parts = summarize(
      held.map((r) => r.message),
      findings,
    );
    for (const [n, message] of parts.entries()) {
      const here = [...message.opened, ...message.resolved].map((i) => i.findingId);
      await client.query(
        `INSERT INTO alert_deliveries
           (id, organization_id, destination_id, announced, message, created_at)
         VALUES ($1, $2, $3, $4::uuid[], $5, $6::timestamptz + make_interval(secs => $7))`,
        [
          newId(),
          orgId,
          destinationId,
          here.filter((id) => announced.has(id)),
          JSON.stringify(message),
          held[0]!.created_at,
          n / 1000,
        ],
      );
      released += 1;
    }
  }
  await client.query('DELETE FROM alert_deliveries WHERE id = ANY($1::uuid[])', [
    rows.map((r) => r.id),
  ]);
  return released;
}
