import { type AlertChannel, type FindingSeverity, SERVER_RULES } from '@advisor/contracts';
import { AppError, type Logger, newId } from '@advisor/core';
import { withTenant } from '@advisor/database';
import type pg from 'pg';
import type { EmailSender } from '../email-sender';
import {
  type EmailDailyLimits,
  type EmailReservation,
  refundEmail,
  releaseHeld,
  reserveEmail,
} from './email-quota';
import { type AlertEvent, type AlertMessage, planDeliveries } from './plan';
import { renderAlertEmail, renderTelegram } from './render';
import { renderTeams, type TeamsSender } from './teams';
import type { TelegramApi } from './telegram';
import type { WebhookCipher } from './webhook-cipher';

/** Espera depois do primeiro evento, para problemas simultâneos virarem uma mensagem só. */
export const ALERT_GROUP_SECONDS = 30;
export const MAX_ATTEMPTS = 8;
/** Prazo de uma entrega já pega: se o processo cair no envio, outro tenta de novo depois disso. */
const LEASE_SECONDS = 120;
const RETENTION_DAYS = 90;
/** Eventos por rodada: a mensagem com todos eles cabe no limite de 64 KB da coluna. */
const BATCH = 100;

export interface AlertDispatcherDeps {
  pool: pg.Pool;
  logger: Logger;
  appUrl: string;
  /** Ausente = canal não configurado: a entrega fica com erro visível, nunca some. */
  email?: EmailSender | undefined;
  /** Ausente = sem limite diário (T-159). */
  emailLimits?: EmailDailyLimits | undefined;
  telegram?: TelegramApi | undefined;
  teams?: { cipher: WebhookCipher; sender: TeamsSender } | undefined;
}

/** Problema da máquina: janela de um banco não vale para ele. Valores do código, não do usuário. */
const SERVER_WIDE = `f.rule_id IN (${SERVER_RULES.map((r) => `'${r}'`).join(', ')})`;

interface ClaimedDelivery {
  id: string;
  destination_id: string;
  created_at: Date;
  attempts: number;
  message: AlertMessage;
  kind: AlertChannel;
  telegram_chat_id: string | null;
  webhook_ciphertext: Buffer | null;
  user_id: string | null;
  email: string | null;
}

/** `held`: o limite diário foi atingido e o alerta vai no resumo do dia seguinte. */
type Outcome = AppError | 'sent' | 'held';

/** 1, 2, 4… minutos, no máximo 1 h; o serviço pode pedir mais (Telegram: retry_after). */
export function retryDelaySec(attempts: number, askedSec = 0): number {
  return Math.min(3600, Math.max(askedSec, 60 * 2 ** Math.max(0, attempts - 1)));
}

/** Membro ativo, conta ativa e e-mail confirmado: só assim um destino de e-mail recebe. */
export const EMAIL_RECIPIENT_SQL = `SELECT u.email::text FROM users u
    JOIN memberships m ON m.user_id = u.id AND m.organization_id = d.organization_id
   WHERE u.id = d.user_id AND m.status = 'active' AND m.role <> 'billing'
     AND u.status = 'active' AND u.email_verified_at IS NOT NULL`;

/**
 * Envio dos alertas (E14, T-127). Duas etapas por organização: eventos → entregas (uma transação) e
 * entregas → envio, fora de transação. Entrega "pelo menos uma vez": se o processo cair entre
 * enviar e gravar, a mensagem pode repetir, mas não se perde.
 */
export class AlertDispatcher {
  constructor(private readonly deps: AlertDispatcherDeps) {}

  async runOnce(): Promise<{ planned: number; sent: number; failed: number; held: number }> {
    const { rows } = await this.deps.pool.query<{ organization_id: string }>(
      'SELECT organization_id FROM advisor.organizations_with_due_alerts($1)',
      [ALERT_GROUP_SECONDS],
    );
    const total = { planned: 0, sent: 0, failed: 0, held: 0 };
    for (const { organization_id: orgId } of rows) {
      try {
        await withTenant(this.deps.pool, { orgId }, ({ client }) => releaseHeld(client, orgId));
        total.planned += await this.plan(orgId);
        const r = await this.deliver(orgId);
        total.sent += r.sent;
        total.failed += r.failed;
        total.held += r.held;
      } catch (err) {
        // Uma organização com erro não segura os alertas das outras.
        this.deps.logger.error(
          { orgId, err: { message: err instanceof Error ? err.message : String(err) } },
          'falha ao processar alertas da organização',
        );
      }
    }
    return total;
  }

  async plan(orgId: string): Promise<number> {
    return withTenant(this.deps.pool, { orgId }, async ({ client }) => {
      const { rows: found } = await client.query<{
        id: string;
        finding_id: string;
        kind: AlertEvent['kind'];
        severity: FindingSeverity;
        rule_id: string;
        subject: string;
        instance_name: string;
        server_name: string;
        first_seen_at: Date;
        resolved_at: Date | null;
        muted: boolean;
        maintenance_until: Date | null;
      }>(
        `SELECT e.id, e.finding_id, e.kind, e.severity, f.rule_id, f.subject,
                i.name AS instance_name, g.name AS server_name, f.first_seen_at, f.resolved_at,
                (f.status = 'SUPPRESSED' OR i.deleted_at IS NOT NULL
                  -- Abriu e se resolveu dentro da janela: ninguém precisa saber (T-158).
                  OR (e.kind <> 'resolved' AND f.status = 'RESOLVED' AND (e.held_until IS NOT NULL
                    OR finding_maintenance_until(f.organization_id, i.id, g.id, ${SERVER_WIDE}, e.created_at)
                       IS NOT NULL))) AS muted,
                finding_maintenance_until(f.organization_id, i.id, g.id, ${SERVER_WIDE}, now())
                  AS maintenance_until
           FROM alert_events e
           JOIN findings f ON f.id = e.finding_id
           JOIN database_instances i ON i.id = f.instance_id
           JOIN agents g ON g.id = i.agent_id AND g.organization_id = i.organization_id
          WHERE e.processed_at IS NULL AND (e.held_until IS NULL OR e.held_until <= now())
          ORDER BY e.created_at, e.id
          LIMIT ${BATCH}
            FOR UPDATE OF e SKIP LOCKED`,
      );
      if (!found.length) return 0;
      // Em manutenção o alerta espera; no fim da janela o evento volta para cá.
      const held = found.filter((e) => !e.muted && e.maintenance_until);
      if (held.length) {
        await client.query(
          `UPDATE alert_events e SET held_until = h.until
             FROM unnest($1::uuid[], $2::timestamptz[]) AS h(id, until) WHERE e.id = h.id`,
          [held.map((e) => e.id), held.map((e) => e.maintenance_until)],
        );
      }
      const events = found.filter((e) => e.muted || !e.maintenance_until);
      if (!events.length) return 0;
      const active = events.filter((e) => !e.muted);
      const findingIds = [...new Set(active.map((e) => e.finding_id))];
      const { rows: targets } = await client.query<{
        id: string;
        min_severity: FindingSeverity;
        notify_resolved: boolean;
        announced: string[];
        organization_name: string;
      }>(
        `SELECT d.id, d.min_severity, d.notify_resolved, o.name AS organization_name,
                ARRAY(SELECT DISTINCT a.id::text FROM alert_deliveries x, unnest(x.announced) AS a(id)
                       WHERE x.destination_id = d.id AND x.status <> 'failed'
                         AND a.id = ANY($1::uuid[])) AS announced
           FROM alert_destinations d JOIN organizations o ON o.id = d.organization_id
          WHERE d.enabled
            AND (d.telegram_chat_id IS NOT NULL OR d.webhook_ciphertext IS NOT NULL
              OR EXISTS (${EMAIL_RECIPIENT_SQL}))`,
        [findingIds],
      );
      const planned = planDeliveries(
        targets[0]?.organization_name ?? '',
        active.map((e) => ({
          findingId: e.finding_id,
          kind: e.kind,
          severity: e.severity,
          ruleId: e.rule_id,
          subject: e.subject,
          instanceName: e.instance_name,
          ...(SERVER_RULES.includes(e.rule_id) && { serverName: e.server_name }),
          firstSeenAt: e.first_seen_at,
          resolvedAt: e.resolved_at,
        })),
        targets.map((t) => ({
          id: t.id,
          minSeverity: t.min_severity,
          notifyResolved: t.notify_resolved,
          announced: new Set(t.announced),
        })),
      );
      for (const p of planned) {
        await client.query(
          `INSERT INTO alert_deliveries (id, organization_id, destination_id, announced, message)
           VALUES ($1, $2, $3, $4::uuid[], $5)`,
          [newId(), orgId, p.destinationId, p.announced, JSON.stringify(p.message)],
        );
      }
      await client.query(
        'UPDATE alert_events SET processed_at = now() WHERE id = ANY($1::uuid[])',
        [events.map((e) => e.id)],
      );
      await client.query(
        `DELETE FROM alert_events
          WHERE organization_id = $1 AND processed_at < now() - interval '${RETENTION_DAYS} days'`,
        [orgId],
      );
      await client.query(
        `DELETE FROM alert_deliveries
          WHERE organization_id = $1 AND status IN ('sent', 'failed')
            AND created_at < now() - interval '${RETENTION_DAYS} days'`,
        [orgId],
      );
      await client.query(
        `DELETE FROM alert_email_usage
          WHERE organization_id = $1 AND day < current_date - ${RETENTION_DAYS}`,
        [orgId],
      );
      return planned.length;
    });
  }

  private async deliver(orgId: string): Promise<{ sent: number; failed: number; held: number }> {
    const claimed = await withTenant(this.deps.pool, { orgId }, async ({ client }) => {
      const { rows } = await client.query<ClaimedDelivery>(
        `WITH due AS (
           SELECT q.id FROM alert_deliveries q
            WHERE q.status = 'pending' AND q.next_attempt_at <= now()
              AND NOT EXISTS (
                SELECT 1 FROM alert_deliveries p
                 WHERE p.destination_id = q.destination_id AND p.status = 'pending'
                   AND p.next_attempt_at > now() AND (p.created_at, p.id) < (q.created_at, q.id))
            ORDER BY q.created_at, q.id LIMIT 50 FOR UPDATE OF q SKIP LOCKED)
         UPDATE alert_deliveries x
            SET attempts = x.attempts + 1,
                next_attempt_at = now() + interval '${LEASE_SECONDS} seconds'
           FROM due, alert_destinations d
          WHERE x.id = due.id AND d.id = x.destination_id
         RETURNING x.id, x.created_at, x.destination_id, x.attempts, x.message, d.kind, d.telegram_chat_id,
                   d.webhook_ciphertext, d.user_id,
                   (${EMAIL_RECIPIENT_SQL}) AS email`,
      );
      return rows.sort(
        (a, b) => a.created_at.getTime() - b.created_at.getTime() || (a.id < b.id ? -1 : 1),
      );
    });
    const out = { sent: 0, failed: 0, held: 0 };
    // Ordem por destino: "resolvido" nunca passa na frente de uma abertura que ainda não saiu.
    const waiting = new Set<string>();
    const notTried: string[] = [];
    // Uma de cada vez: o Telegram limita o ritmo por conversa, e o prazo de posse cobre a fila.
    const startedAt = Date.now();
    for (const d of claimed) {
      if (waiting.has(d.destination_id) || Date.now() - startedAt > (LEASE_SECONDS / 2) * 1000) {
        notTried.push(d.id);
        continue;
      }
      const outcome = await this.send(orgId, d);
      if (outcome === 'held') {
        out.held += 1;
        continue;
      }
      const error = outcome === 'sent' ? null : outcome;
      const status = await this.finish(orgId, d, error);
      if (status === 'pending') waiting.add(d.destination_id);
      out[error ? 'failed' : 'sent'] += 1;
    }
    if (notTried.length) {
      // Pega e não enviada não conta como tentativa.
      await withTenant(this.deps.pool, { orgId }, ({ client }) =>
        client.query(
          `UPDATE alert_deliveries SET attempts = attempts - 1, next_attempt_at = now()
            WHERE id = ANY($1::uuid[]) AND status = 'pending'`,
          [notTried],
        ),
      );
    }
    return out;
  }

  private async send(orgId: string, d: ClaimedDelivery): Promise<Outcome> {
    const ctx = { appUrl: this.deps.appUrl.replace(/\/+$/, ''), orgId };
    try {
      if (d.kind === 'telegram') {
        if (!this.deps.telegram) throw unavailable();
        if (!d.telegram_chat_id) throw notReady();
        await this.deps.telegram.sendMessage(d.telegram_chat_id, renderTelegram(d.message, ctx));
      } else if (d.kind === 'teams') {
        if (!this.deps.teams) throw unavailable();
        if (!d.webhook_ciphertext) throw notReady();
        const { cipher, sender } = this.deps.teams;
        const url = cipher.decrypt(d.webhook_ciphertext, {
          organizationId: orgId,
          destinationId: d.destination_id,
        });
        await sender.send(url, renderTeams(d.message, ctx));
      } else {
        if (!this.deps.email) throw unavailable();
        if (!d.email || !d.user_id) throw notReady();
        const quota = await this.reserve(orgId, d, d.user_id);
        if (quota.decision === 'hold') {
          // Teste não espera o dia seguinte: quem pediu precisa da resposta agora.
          if (d.message.test) throw dailyLimit();
          return 'held';
        }
        const lastToday = quota.decision === 'last';
        try {
          await this.deps.email.send(renderAlertEmail(d.email, d.message, { ...ctx, lastToday }));
        } catch (err) {
          const userId = d.user_id;
          await withTenant(this.deps.pool, { orgId }, ({ client }) =>
            refundEmail(client, orgId, userId, quota),
          );
          throw err;
        }
      }
      return 'sent';
    } catch (err) {
      return err instanceof AppError
        ? err
        : new AppError('unavailable', 'alert_send_failed', 'Falha ao enviar');
    }
  }

  /** Reserva a vaga do dia; sem vaga, o alerta passa a esperar o resumo na mesma transação. */
  private reserve(orgId: string, d: ClaimedDelivery, userId: string): Promise<EmailReservation> {
    return withTenant(this.deps.pool, { orgId }, async ({ client }) => {
      const quota = await reserveEmail(
        client,
        orgId,
        { id: d.destination_id, userId },
        this.deps.emailLimits ?? {},
        EMAIL_RECIPIENT_SQL,
      );
      if (quota.decision === 'hold' && !d.message.test) {
        await client.query(
          `UPDATE alert_deliveries
              SET status = 'held', attempts = 0, error = NULL, next_attempt_at = $2 WHERE id = $1`,
          [d.id, quota.nextDay],
        );
      }
      return quota;
    });
  }

  private async finish(
    orgId: string,
    d: ClaimedDelivery,
    error: AppError | null,
  ): Promise<'sent' | 'pending' | 'failed'> {
    const permanent = error?.kind === 'forbidden' || error?.kind === 'validation';
    const status = !error ? 'sent' : permanent || d.attempts >= MAX_ATTEMPTS ? 'failed' : 'pending';
    await withTenant(this.deps.pool, { orgId }, async ({ client }) => {
      if (!error) {
        await client.query(
          `UPDATE alert_deliveries SET status = 'sent', sent_at = now(), error = NULL WHERE id = $1`,
          [d.id],
        );
        await client.query(
          `UPDATE alert_destinations SET last_sent_at = now(), last_error = NULL, last_error_at = NULL
            WHERE id = $1`,
          [d.destination_id],
        );
        return;
      }
      if (error.code === 'telegram_chat_migrated' && typeof error.details?.chatId === 'string') {
        await client.query(
          `UPDATE alert_destinations SET telegram_chat_id = $2 WHERE id = $1
              AND NOT EXISTS (SELECT 1 FROM alert_destinations o WHERE o.telegram_chat_id = $2)`,
          [d.destination_id, error.details.chatId],
        );
      }
      const asked = Number(error.details?.retryAfterSec ?? 0);
      await client.query(
        `UPDATE alert_deliveries
            SET status = $2, error = $3, next_attempt_at = now() + make_interval(secs => $4)
          WHERE id = $1`,
        [d.id, status, error.code, retryDelaySec(d.attempts, Number.isFinite(asked) ? asked : 0)],
      );
      await client.query(
        'UPDATE alert_destinations SET last_error = $2, last_error_at = now() WHERE id = $1',
        [d.destination_id, error.code],
      );
    });
    if (error) {
      this.deps.logger.warn(
        { orgId, deliveryId: d.id, channel: d.kind, attempts: d.attempts, code: error.code },
        'alerta não entregue',
      );
    }
    return status;
  }
}

const unavailable = () =>
  new AppError('unavailable', 'alert_channel_unavailable', 'Canal não configurado');
const dailyLimit = () =>
  new AppError('validation', 'email_daily_limit', 'Limite diário de e-mails atingido');
const notReady = () =>
  new AppError('validation', 'alert_recipient_unavailable', 'Destino sem quem receber');
