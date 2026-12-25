import { AppError } from '@advisor/core';

/** Mensagem recebida pelo bot; só o que o fluxo de conexão usa. */
export interface TelegramIncoming {
  updateId: number;
  chatId: string;
  chatType: string;
  /** Nome da pessoa ou do grupo. */
  chatName: string;
  text: string;
}

export interface TelegramApi {
  sendMessage(chatId: string, html: string): Promise<void>;
  getUpdates(offset: number, timeoutSec: number, signal?: AbortSignal): Promise<TelegramIncoming[]>;
}

interface ApiResponse {
  ok?: boolean;
  result?: unknown;
  error_code?: number;
  parameters?: { retry_after?: number; migrate_to_chat_id?: number };
}

/**
 * Cliente mínimo da Bot API. A URL leva o token do bot, então nenhum erro daqui inclui URL,
 * resposta crua ou o erro original do fetch.
 */
export class TelegramClient implements TelegramApi {
  constructor(
    private readonly token: string,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly baseUrl = 'https://api.telegram.org',
  ) {}

  private async call(
    method: string,
    body: Record<string, unknown>,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<unknown> {
    let res: Response;
    let json: ApiResponse;
    try {
      const timeout = AbortSignal.timeout(timeoutMs);
      res = await this.fetchImpl(`${this.baseUrl}/bot${this.token}/${method}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
      json = (await res.json()) as ApiResponse;
    } catch {
      throw new AppError('unavailable', 'telegram_unreachable', 'Telegram fora de alcance');
    }
    if (json.ok) return json.result;
    const status = json.error_code ?? res.status;
    if (json.parameters?.migrate_to_chat_id) {
      throw new AppError('conflict', 'telegram_chat_migrated', 'O grupo mudou de identificador', {
        chatId: String(json.parameters.migrate_to_chat_id),
      });
    }
    if (status === 429) {
      throw new AppError('rate_limited', 'telegram_rate_limited', 'Limite de envio do Telegram', {
        retryAfterSec: json.parameters?.retry_after ?? 60,
      });
    }
    // 401/404: token errado. É da plataforma, não do destino: tenta de novo depois do conserto.
    if (status === 401 || status === 404) {
      throw new AppError('unavailable', 'telegram_token_invalid', 'Token do bot recusado');
    }
    if (status === 409) {
      throw new AppError('unavailable', 'telegram_conflict', 'Outro processo lê este bot');
    }
    if (status === 400 || status === 403) {
      throw new AppError('forbidden', 'telegram_chat_unreachable', 'A conversa recusou o bot');
    }
    throw new AppError('unavailable', 'telegram_failed', 'Falha no Telegram', { status });
  }

  async sendMessage(chatId: string, html: string): Promise<void> {
    await this.call(
      'sendMessage',
      {
        chat_id: chatId,
        text: html,
        parse_mode: 'HTML',
        link_preview_options: { is_disabled: true },
      },
      15_000,
    );
  }

  async getUpdates(
    offset: number,
    timeoutSec: number,
    signal?: AbortSignal,
  ): Promise<TelegramIncoming[]> {
    const result = await this.call(
      'getUpdates',
      { offset, timeout: timeoutSec, allowed_updates: ['message'] },
      (timeoutSec + 10) * 1000,
      signal,
    );
    return (Array.isArray(result) ? result : []).map(parseUpdate);
  }
}

interface RawUpdate {
  update_id: number;
  message?: {
    text?: string;
    chat?: { id?: number; type?: string; title?: string; first_name?: string; last_name?: string };
  };
}

/** Atualização que não é texto vira mensagem vazia: o `updateId` ainda precisa avançar. */
function parseUpdate(raw: RawUpdate): TelegramIncoming {
  const chat = raw.message?.chat;
  const name = chat?.title ?? [chat?.first_name, chat?.last_name].filter(Boolean).join(' ');
  return {
    updateId: raw.update_id,
    chatId: chat?.id === undefined ? '' : String(chat.id),
    chatType: chat?.type ?? '',
    chatName: name
      .replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, ' ')
      .trim()
      .slice(0, 100),
    text: raw.message?.text ?? '',
  };
}
