import { randomBytes } from 'node:crypto';
import { recordAudit } from '@advisor/audit';
import {
  type AlertChannel,
  type AlertDestination,
  type AlertDestinationState,
  type CreateAlertDestinationRequest,
  type CreateAlertDestinationResponse,
  ErrorCodes,
  type FindingSeverity,
  type ListAlertDestinationsResponse,
  type TelegramLink,
  type UpdateAlertDestinationRequest,
} from '@advisor/contracts';
import { AppError, type Clock, isUuid, newId } from '@advisor/core';
import { withTenant } from '@advisor/database';
import type { EntitlementService } from '@advisor/entitlements';
import type pg from 'pg';
import { EMAIL_RECIPIENT_SQL } from './dispatcher';
import { ALERT_DAY_ZONE } from './email-quota';
import type { AlertMessage } from './plan';
import { hashLinkToken } from './telegram-linker';
import { hashWebhook, type WebhookCipher } from './webhook-cipher';

type Queryable = Pick<pg.PoolClient, 'query'>;

export const LINK_TTL_MS = 15 * 60_000;

export interface AlertDestinationsDeps {
  pool: pg.Pool;
  clock: Clock;
  entitlements: EntitlementService;
  /** O envio de e-mail real está configurado? */
  emailAvailable: boolean;
  /** Nome do bot, sem @. Ausente = Telegram não configurado. */
  telegramBot?: string | undefined;
  /** Cifra o endereço do Microsoft Teams. Ausente = canal não configurado. */
  webhookCipher?: WebhookCipher | undefined;
}

export interface AlertActor {
  orgId: string;
  userId: string;
}

export interface AlertMeta {
  requestId?: string;
  ip?: string;
}

interface Row {
  id: string;
  kind: AlertChannel;
  name: string;
  telegram_chat_id: string | null;
  telegram_chat: string | null;
  link_expires_at: Date | null;
  min_severity: FindingSeverity;
  notify_resolved: boolean;
  enabled: boolean;
  last_sent_at: Date | null;
  last_error: string | null;
  member_email: string | null;
  recipient: string | null;
  /** Fim do dia do limite, se a pessoa já não recebe e-mails hoje ou tem alerta esperando. */
  resumes_at: Date | null;
  waiting: number;
}

const SELECT = `SELECT d.id, d.kind, d.name, d.telegram_chat_id, d.telegram_chat, d.link_expires_at,
    d.min_severity, d.notify_resolved, d.enabled, d.last_sent_at, d.last_error,
    (SELECT u.email::text FROM users u JOIN memberships m ON m.user_id = u.id
        AND m.organization_id = d.organization_id AND m.status = 'active'
      WHERE u.id = d.user_id) AS member_email,
    (${EMAIL_RECIPIENT_SQL}) AS recipient,
    CASE WHEN d.kind = 'email' AND (h.n > 0 OR EXISTS (
        SELECT 1 FROM alert_email_usage u WHERE u.organization_id = d.organization_id
           AND u.day = (now() AT TIME ZONE '${ALERT_DAY_ZONE}')::date AND u.user_id = d.user_id
           AND u.limit_reached_at IS NOT NULL))
      THEN coalesce(h.until, ((now() AT TIME ZONE '${ALERT_DAY_ZONE}')::date + 1)::timestamp
                              AT TIME ZONE '${ALERT_DAY_ZONE}') END AS resumes_at,
    h.n AS waiting
  FROM alert_destinations d
  CROSS JOIN LATERAL (SELECT count(*)::int AS n, max(x.next_attempt_at) AS until
                        FROM alert_deliveries x
                       WHERE x.organization_id = d.organization_id AND x.destination_id = d.id
                         AND x.status = 'held') h`;

const notFound = () =>
  new AppError('not_found', ErrorCodes.NOT_FOUND, 'Destino de alerta não encontrado.');

const channelTaken = () =>
  new AppError(
    'conflict',
    ErrorCodes.ALERT_DESTINATION_EXISTS,
    'Este canal do Teams já recebe alertas.',
  );

export function destinationState(
  r: Pick<
    Row,
    'kind' | 'telegram_chat_id' | 'link_expires_at' | 'enabled' | 'last_error' | 'recipient'
  >,
  now: Date,
): AlertDestinationState {
  if (r.kind === 'telegram' && !r.telegram_chat_id) {
    return r.link_expires_at && r.link_expires_at > now ? 'waiting_link' : 'link_expired';
  }
  if (r.kind === 'email' && !r.recipient) return 'unavailable';
  if (!r.enabled) return 'paused';
  return r.last_error ? 'failing' : 'active';
}

/** Destinos de alerta (E14). Isolamento por RLS; o papel (`alerts.manage`) é conferido na API. */
export class AlertDestinationsService {
  constructor(private readonly deps: AlertDestinationsDeps) {}

  private toDto(r: Row): AlertDestination {
    return {
      id: r.id,
      channel: r.kind,
      name: r.name,
      // O endereço do Teams é segredo: nem parte dele sai daqui.
      target: r.kind === 'email' ? r.member_email : r.telegram_chat,
      minSeverity: r.min_severity,
      notifyResolved: r.notify_resolved,
      enabled: r.enabled,
      state: destinationState(r, this.deps.clock.now()),
      lastError: r.last_error,
      lastSentAt: r.last_sent_at?.toISOString() ?? null,
      dailyLimit: r.resumes_at
        ? { waiting: r.waiting, resumesAt: r.resumes_at.toISOString() }
        : null,
    };
  }

  private async find(client: Queryable, id: string): Promise<Row> {
    const { rows } = await client.query<Row>(`${SELECT} WHERE d.id = $1`, [id]);
    if (!rows[0]) throw notFound();
    return rows[0];
  }

  private audit(
    client: Queryable,
    actor: AlertActor,
    meta: AlertMeta,
    action: string,
    id: string,
    metadata = {},
  ) {
    return recordAudit(client as pg.PoolClient, {
      organizationId: actor.orgId,
      actorType: 'user',
      actorId: actor.userId,
      action,
      targetType: 'alert_destination',
      targetId: id,
      requestId: meta.requestId ?? null,
      ip: meta.ip ?? null,
      metadata,
    });
  }

  private channels() {
    return {
      email: this.deps.emailAvailable,
      telegram: Boolean(this.deps.telegramBot),
      teams: Boolean(this.deps.webhookCipher),
    };
  }

  private assertChannel(channel: AlertChannel): void {
    if (!this.channels()[channel]) {
      throw new AppError(
        'unprocessable',
        ErrorCodes.ALERT_CHANNEL_UNAVAILABLE,
        {
          email: 'O envio de e-mail ainda não está configurado nesta plataforma.',
          telegram: 'O Telegram ainda não está configurado nesta plataforma.',
          teams: 'O Microsoft Teams ainda não está configurado nesta plataforma.',
        }[channel],
      );
    }
  }

  private seal(actor: AlertActor, destinationId: string, url: string): Buffer {
    return this.deps.webhookCipher!.encrypt(url, { organizationId: actor.orgId, destinationId });
  }

  private newLink(): { token: string; expiresAt: Date; link: TelegramLink } {
    const token = randomBytes(32).toString('base64url');
    const expiresAt = new Date(this.deps.clock.now().getTime() + LINK_TTL_MS);
    const base = `https://t.me/${this.deps.telegramBot}`;
    return {
      token,
      expiresAt,
      link: {
        privateUrl: `${base}?start=${token}`,
        groupUrl: `${base}?startgroup=${token}`,
        expiresAt: expiresAt.toISOString(),
      },
    };
  }

  async list(actor: AlertActor): Promise<ListAlertDestinationsResponse> {
    const limit = await this.deps.entitlements.limit(actor.orgId, 'alerts.max_destinations');
    const items = await withTenant(this.deps.pool, { orgId: actor.orgId }, async ({ client }) => {
      const { rows } = await client.query<Row>(`${SELECT} ORDER BY d.created_at, d.id`);
      return rows.map((r) => this.toDto(r));
    });
    return {
      items,
      channels: this.channels(),
      limit,
    };
  }

  async create(
    actor: AlertActor,
    input: CreateAlertDestinationRequest,
    meta: AlertMeta = {},
  ): Promise<CreateAlertDestinationResponse> {
    this.assertChannel(input.channel);
    return withTenant(this.deps.pool, { orgId: actor.orgId }, async ({ client }) => {
      // Trava a organização: duas criações simultâneas não passam juntas do limite.
      await client.query('SELECT id FROM organizations WHERE id = $1 FOR UPDATE', [actor.orgId]);
      const { rows: used } = await client.query<{ n: string }>(
        'SELECT count(*) AS n FROM alert_destinations WHERE organization_id = $1',
        [actor.orgId],
      );
      await this.deps.entitlements.assertWithinLimit(
        actor.orgId,
        'alerts.max_destinations',
        Number(used[0]!.n),
        1,
        client,
      );
      const id = newId();
      let link: TelegramLink | null = null;
      if (input.channel === 'email') {
        const { rows } = await client.query<{ name: string; verified: boolean }>(
          `SELECT left(u.name, 80) AS name, u.email_verified_at IS NOT NULL AS verified
             FROM memberships m JOIN users u ON u.id = m.user_id
            WHERE m.organization_id = $1 AND m.user_id = $2 AND m.status = 'active'
              AND m.role <> 'billing'`,
          [actor.orgId, input.userId],
        );
        const member = rows[0];
        if (!member) {
          throw new AppError('not_found', ErrorCodes.NOT_FOUND, 'Membro não encontrado.');
        }
        if (!member.verified) {
          throw new AppError(
            'unprocessable',
            ErrorCodes.ALERT_DESTINATION_NOT_READY,
            'Esta pessoa ainda não confirmou o e-mail.',
          );
        }
        const { rowCount } = await client.query(
          `INSERT INTO alert_destinations
             (id, organization_id, kind, name, user_id, min_severity, notify_resolved, created_by)
           VALUES ($1, $2, 'email', $3, $4, $5, $6, $7)
           ON CONFLICT (organization_id, user_id) WHERE kind = 'email' DO NOTHING`,
          [
            id,
            actor.orgId,
            member.name,
            input.userId,
            input.minSeverity,
            input.notifyResolved,
            actor.userId,
          ],
        );
        if (!rowCount) {
          throw new AppError(
            'conflict',
            ErrorCodes.ALERT_DESTINATION_EXISTS,
            'Esta pessoa já recebe alertas por e-mail.',
          );
        }
      } else if (input.channel === 'teams') {
        const { rowCount } = await client.query(
          `INSERT INTO alert_destinations
             (id, organization_id, kind, name, webhook_ciphertext, webhook_hash, min_severity,
              notify_resolved, created_by)
           VALUES ($1, $2, 'teams', $3, $4, $5, $6, $7, $8)
           ON CONFLICT (organization_id, webhook_hash) WHERE webhook_hash IS NOT NULL DO NOTHING`,
          [
            id,
            actor.orgId,
            input.name,
            this.seal(actor, id, input.webhookUrl),
            hashWebhook(input.webhookUrl),
            input.minSeverity,
            input.notifyResolved,
            actor.userId,
          ],
        );
        if (!rowCount) throw channelTaken();
      } else {
        const created = this.newLink();
        link = created.link;
        await client.query(
          `INSERT INTO alert_destinations
             (id, organization_id, kind, name, link_token_hash, link_expires_at, min_severity,
              notify_resolved, created_by)
           VALUES ($1, $2, 'telegram', $3, $4, $5, $6, $7, $8)`,
          [
            id,
            actor.orgId,
            input.name,
            hashLinkToken(created.token),
            created.expiresAt,
            input.minSeverity,
            input.notifyResolved,
            actor.userId,
          ],
        );
      }
      await this.audit(client, actor, meta, 'alert_destination.created', id, {
        channel: input.channel,
        minSeverity: input.minSeverity,
      });
      return { destination: this.toDto(await this.find(client, id)), link };
    });
  }

  async update(
    actor: AlertActor,
    id: string,
    input: UpdateAlertDestinationRequest,
    meta: AlertMeta = {},
  ): Promise<AlertDestination> {
    if (!isUuid(id)) throw notFound();
    return withTenant(this.deps.pool, { orgId: actor.orgId }, async ({ client }) => {
      const { rowCount } = await client.query(
        `UPDATE alert_destinations
            SET name = coalesce($2, name), min_severity = coalesce($3, min_severity),
                notify_resolved = coalesce($4, notify_resolved), enabled = coalesce($5, enabled),
                updated_at = now()
          WHERE id = $1`,
        [
          id,
          input.name ?? null,
          input.minSeverity ?? null,
          input.notifyResolved ?? null,
          input.enabled ?? null,
        ],
      );
      if (!rowCount) throw notFound();
      const { webhookUrl, ...changes } = input;
      if (webhookUrl) await this.replaceWebhook(client, actor, id, webhookUrl);
      // Pausado não recebe o que ainda estava na fila.
      if (input.enabled === false) {
        await client.query(
          `DELETE FROM alert_deliveries WHERE destination_id = $1 AND status IN ('pending', 'held')`,
          [id],
        );
      }
      // O endereço novo nunca vai para a auditoria, só o fato de ter mudado.
      await this.audit(client, actor, meta, 'alert_destination.updated', id, {
        ...changes,
        ...(webhookUrl && { webhookChanged: true }),
      });
      return this.toDto(await this.find(client, id));
    });
  }

  private async replaceWebhook(
    client: Queryable,
    actor: AlertActor,
    id: string,
    url: string,
  ): Promise<void> {
    this.assertChannel('teams');
    if ((await this.find(client, id)).kind !== 'teams') {
      throw new AppError(
        'unprocessable',
        ErrorCodes.VALIDATION_FAILED,
        'Só destinos do Microsoft Teams têm endereço de webhook.',
      );
    }
    const hash = hashWebhook(url);
    // Mesma trava da criação: duas trocas simultâneas não gravam o mesmo canal.
    await client.query('SELECT id FROM organizations WHERE id = $1 FOR UPDATE', [actor.orgId]);
    const { rows } = await client.query(
      `SELECT 1 FROM alert_destinations
        WHERE organization_id = $1 AND webhook_hash = $2 AND id <> $3`,
      [actor.orgId, hash, id],
    );
    if (rows.length) throw channelTaken();
    await client.query(
      `UPDATE alert_destinations
          SET webhook_ciphertext = $2, webhook_hash = $3, last_error = NULL, last_error_at = NULL
        WHERE id = $1`,
      [id, this.seal(actor, id, url), hash],
    );
  }

  /** Remoção de verdade: apaga também o identificador da conversa e o histórico de envios. */
  async remove(actor: AlertActor, id: string, meta: AlertMeta = {}): Promise<void> {
    if (!isUuid(id)) throw notFound();
    await withTenant(this.deps.pool, { orgId: actor.orgId }, async ({ client }) => {
      const { rowCount } = await client.query('DELETE FROM alert_destinations WHERE id = $1', [id]);
      if (!rowCount) throw notFound();
      await this.audit(client, actor, meta, 'alert_destination.removed', id);
    });
  }

  /** Link novo para um Telegram ainda não conectado (o anterior deixa de valer). */
  async renewLink(actor: AlertActor, id: string, meta: AlertMeta = {}): Promise<TelegramLink> {
    if (!isUuid(id)) throw notFound();
    this.assertChannel('telegram');
    const created = this.newLink();
    return withTenant(this.deps.pool, { orgId: actor.orgId }, async ({ client }) => {
      const row = await this.find(client, id);
      const { rowCount } = await client.query(
        `UPDATE alert_destinations
            SET link_token_hash = $2, link_expires_at = $3, updated_at = now()
          WHERE id = $1 AND kind = 'telegram' AND telegram_chat_id IS NULL`,
        [id, hashLinkToken(created.token), created.expiresAt],
      );
      if (!rowCount) {
        throw new AppError(
          'conflict',
          ErrorCodes.ALERT_DESTINATION_EXISTS,
          row.kind === 'telegram'
            ? 'Esta conversa já está conectada.'
            : 'Este destino não usa link de conexão.',
        );
      }
      await this.audit(client, actor, meta, 'alert_destination.link_renewed', id);
      return created.link;
    });
  }

  /** Coloca uma mensagem de teste na mesma fila dos alertas reais. */
  async test(actor: AlertActor, id: string): Promise<void> {
    if (!isUuid(id)) throw notFound();
    await withTenant(this.deps.pool, { orgId: actor.orgId }, async ({ client }) => {
      const row = await this.find(client, id);
      this.assertChannel(row.kind);
      const state = destinationState(row, this.deps.clock.now());
      if (state !== 'active' && state !== 'failing') {
        throw new AppError(
          'unprocessable',
          ErrorCodes.ALERT_DESTINATION_NOT_READY,
          'Este destino ainda não pode receber alertas.',
        );
      }
      if (row.resumes_at) {
        throw new AppError(
          'unprocessable',
          ErrorCodes.ALERT_DAILY_LIMIT_REACHED,
          'O limite de e-mails de hoje foi atingido. Teste de novo amanhã.',
        );
      }
      const { rows } = await client.query<{ name: string }>(
        'SELECT name FROM organizations WHERE id = $1',
        [actor.orgId],
      );
      const message: AlertMessage = {
        test: true,
        organizationName: rows[0]!.name,
        opened: [],
        resolved: [],
      };
      await client.query(
        `INSERT INTO alert_deliveries (id, organization_id, destination_id, message)
         VALUES ($1, $2, $3, $4)`,
        [newId(), actor.orgId, id, JSON.stringify(message)],
      );
    });
  }
}
