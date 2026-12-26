import { type FindingSeverity, teamsWebhookUrl } from '@advisor/contracts';
import { AppError } from '@advisor/core';
import type { AlertItem, AlertMessage } from './plan';
import {
  closedLine,
  heading,
  ICON,
  itemUrl,
  listUrl,
  MAX_ITEMS,
  more,
  type RenderContext,
  sinceLine,
  TEST_TEXT,
  whereLine,
} from './render';

export type TeamsCard = Record<string, unknown>;

export interface TeamsSender {
  send(url: string, card: TeamsCard): Promise<void>;
}

/**
 * Nome de banco vem do usuário e o cartão aceita Markdown: sem colchete não há link disfarçado, e
 * sem quebra de linha não há título nem lista. `{{` abriria uma função de data do cartão.
 */
const plain = (s: string) =>
  s
    .replace(/[\p{Cc}\p{Cf}\u2028\u2029]+/gu, ' ')
    .replaceAll('[', '(')
    .replaceAll(']', ')')
    .replaceAll('{', '(')
    .replaceAll('}', ')');

const COLOR: Partial<Record<FindingSeverity, string>> = {
  CRITICAL: 'Attention',
  HIGH: 'Warning',
  MEDIUM: 'Warning',
};

/** Cartão adaptável no formato que o gatilho de webhook dos Fluxos de trabalho aceita (T-160). */
export function renderTeams(m: AlertMessage, c: RenderContext): TeamsCard {
  const text = (value: string, extra: object = {}) => ({
    type: 'TextBlock',
    text: value,
    wrap: true,
    ...extra,
  });
  const block = (title: string, color: string | undefined, lines: string[], i: AlertItem) => [
    text(plain(title), {
      weight: 'Bolder',
      separator: true,
      spacing: 'Medium',
      ...(color && { color }),
    }),
    ...lines.map((l) => text(plain(l), { spacing: 'None' })),
    text(`[Ver detalhes](${itemUrl(c, i)})`, { spacing: 'None' }),
  ];
  const body = m.test
    ? [text(`✅ ${TEST_TEXT}`, { weight: 'Bolder' })]
    : [
        ...m.opened
          .slice(0, MAX_ITEMS)
          .flatMap((i) =>
            block(
              `${ICON[i.severity]} ${heading(i)}`,
              COLOR[i.severity],
              [whereLine(i), ...sinceLine(i, c), i.meaning],
              i,
            ),
          ),
        ...(m.opened.length > MAX_ITEMS ? [text(more(m.opened.length - MAX_ITEMS))] : []),
        ...m.resolved
          .slice(0, MAX_ITEMS)
          .flatMap((i) => block(`✅ ${closedLine(i)}`, 'Good', [whereLine(i)], i)),
        ...(m.resolved.length > MAX_ITEMS ? [text(more(m.resolved.length - MAX_ITEMS))] : []),
      ];
  return {
    type: 'message',
    attachments: [
      {
        contentType: 'application/vnd.microsoft.card.adaptive',
        contentUrl: null,
        content: {
          $schema: 'http://adaptivecards.io/schemas/adaptive-card.json',
          type: 'AdaptiveCard',
          version: '1.2',
          body: [...body, text(plain(m.organizationName), { isSubtle: true, size: 'Small' })],
          actions: [{ type: 'Action.OpenUrl', title: 'Abrir no Advisor', url: listUrl(c) }],
        },
      },
    ],
  };
}

/**
 * Envio ao webhook dos Fluxos de trabalho. O endereço é segredo e vem de fora: confere o domínio de
 * novo a cada envio, não segue redirecionamento, não lê a resposta e não o cita em erro nenhum.
 */
export class TeamsWebhookClient implements TeamsSender {
  constructor(private readonly fetchImpl: typeof fetch = fetch) {}

  async send(url: string, card: TeamsCard): Promise<void> {
    const target = teamsWebhookUrl(url);
    if (!target) throw rejected();
    let res: Response;
    try {
      res = await this.fetchImpl(target, {
        method: 'POST',
        redirect: 'manual',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(card),
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      throw new AppError('unavailable', 'teams_unreachable', 'Microsoft Teams fora de alcance');
    }
    await res.body?.cancel().catch(() => undefined);
    if (res.ok) return;
    if (res.status === 429) {
      const asked = Number(res.headers.get('retry-after'));
      throw new AppError('rate_limited', 'teams_rate_limited', 'Limite de envio do Teams', {
        retryAfterSec: Number.isFinite(asked) && asked > 0 ? asked : 60,
      });
    }
    // 3xx também: um webhook de verdade responde direto, e seguir levaria a mensagem a outro lugar.
    if (res.status < 500 && res.status !== 408) throw rejected();
    throw new AppError('unavailable', 'teams_failed', 'Falha no Teams', { status: res.status });
  }
}

const rejected = () =>
  new AppError('forbidden', 'teams_webhook_rejected', 'O endereço do Teams recusou a mensagem');
