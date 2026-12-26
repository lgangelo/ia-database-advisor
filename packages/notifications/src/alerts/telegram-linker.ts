import { createHash } from 'node:crypto';
import { recordAudit } from '@advisor/audit';
import type { Logger } from '@advisor/core';
import { withTenant } from '@advisor/database';
import type pg from 'pg';
import { escapeHtml } from '../templates';
import type { TelegramApi, TelegramIncoming } from './telegram';

/** pg_try_advisory_lock: só um processo lê as mensagens do bot (o Telegram recusa dois). */
const LOCK_KEY = 4_242_012;
const POLL_SECONDS = 25;
const RETRY_MS = 15_000;

export const hashLinkToken = (token: string): string =>
  createHash('sha256').update(token).digest('hex');

const START = /^\/start(?:@\w+)?\s+([A-Za-z0-9_-]{43})$/;

/**
 * Conecta conversas aos destinos: a pessoa abre o link do app, o Telegram manda `/start <código>`
 * ao bot, e o código de uso único liga a conversa. Só consulta para fora (getUpdates): nenhuma
 * porta ou rota pública nova. O texto recebido nunca é guardado nem vai para o log.
 */
export class TelegramLinker {
  private readonly abort = new AbortController();
  private loop: Promise<void> | undefined;

  constructor(
    private readonly deps: { pool: pg.Pool; telegram: TelegramApi; logger: Logger },
    private readonly retryMs = RETRY_MS,
  ) {}

  start(): void {
    this.loop ??= this.run();
  }

  async stop(): Promise<void> {
    this.abort.abort();
    await this.loop;
  }

  private async run(): Promise<void> {
    while (!this.abort.signal.aborted) {
      try {
        await this.session();
      } catch (err) {
        if (this.abort.signal.aborted) return;
        this.deps.logger.warn(
          { code: (err as { code?: string }).code ?? 'desconhecido' },
          'leitura do bot do Telegram interrompida; nova tentativa em breve',
        );
      }
      await this.sleep();
    }
  }

  private sleep(): Promise<void> {
    const { signal } = this.abort;
    if (signal.aborted) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', done);
        resolve();
      };
      const timer = setTimeout(done, this.retryMs);
      signal.addEventListener('abort', done);
    });
  }

  /** Segura a trava numa conexão própria enquanto lê; perder a conexão encerra a sessão. */
  private async session(): Promise<void> {
    const client = await this.deps.pool.connect();
    let lost: Error | undefined;
    const onError = (err: Error) => {
      lost = err;
    };
    client.on('error', onError);
    let locked = false;
    try {
      const { rows } = await client.query<{ ok: boolean }>(
        'SELECT pg_try_advisory_lock($1) AS ok',
        [LOCK_KEY],
      );
      locked = rows[0]?.ok === true;
      if (!locked) return;
      let offset = 0;
      while (!this.abort.signal.aborted && !lost) {
        const updates = await this.deps.telegram.getUpdates(
          offset,
          POLL_SECONDS,
          this.abort.signal,
        );
        for (const u of updates) {
          await this.handle(u);
          offset = Math.max(offset, u.updateId + 1);
        }
        // Confirma que a conexão (e a trava) ainda existe.
        await client.query('SELECT 1');
      }
    } finally {
      if (locked && !lost) {
        await client.query('SELECT pg_advisory_unlock($1)', [LOCK_KEY]).catch((err: Error) => {
          lost = err;
        });
      }
      client.off('error', onError);
      client.release(lost);
    }
  }

  async handle(u: TelegramIncoming): Promise<void> {
    if (!u.chatId || !u.text.startsWith('/start')) return;
    const token = START.exec(u.text.trim())?.[1];
    let reply: string;
    if (token) {
      const { rows } = await this.deps.pool.query<{
        result: string;
        organization_name: string;
        organization_id: string;
        destination_id: string;
      }>(
        'SELECT result, organization_name, organization_id, destination_id FROM advisor.link_telegram_destination($1, $2, $3)',
        [hashLinkToken(token), u.chatId, u.chatName || 'Conversa do Telegram'],
      );
      const link = rows[0];
      if (link?.result === 'linked') {
        // Quem conectou é quem tinha o link; o Telegram não diz qual usuário do Advisor é.
        await withTenant(this.deps.pool, { orgId: link.organization_id }, ({ client }) =>
          recordAudit(client, {
            organizationId: link.organization_id,
            actorType: 'system',
            action: 'alert_destination.linked',
            targetType: 'alert_destination',
            targetId: link.destination_id,
          }),
        ).catch((err: Error) =>
          // O código já foi gasto: repetir a leitura só diria à pessoa que o link venceu.
          this.deps.logger.error(
            { destinationId: link.destination_id, err: { message: err.message } },
            'conexão do Telegram sem registro de auditoria',
          ),
        );
      }
      const org = escapeHtml(link?.organization_name ?? '');
      reply =
        rows[0]?.result === 'linked'
          ? `✅ Pronto! Os alertas de <b>${org}</b> vão chegar nesta conversa.`
          : rows[0]?.result === 'already_linked'
            ? `Esta conversa já recebe os alertas de <b>${org}</b>.`
            : 'Este link venceu ou já foi usado. Gere outro no Advisor, em Alertas.';
    } else if (u.chatType === 'private') {
      reply =
        'Para receber alertas aqui, abra o Advisor, entre em Alertas e use Conectar Telegram.';
    } else {
      return;
    }
    // A conexão já foi gravada; falhar em responder não pode repetir a leitura para sempre.
    await this.deps.telegram.sendMessage(u.chatId, reply).catch(() => undefined);
  }
}
