import type { FindingSeverity } from '@advisor/contracts';
import type { EmailMessage } from '../email-sender';
import { escapeHtml } from '../templates';
import type { AlertItem, AlertMessage } from './plan';

const LABEL: Record<FindingSeverity, string> = {
  CRITICAL: 'Crítico',
  HIGH: 'Alto',
  MEDIUM: 'Médio',
  LOW: 'Baixo',
  INFO: 'Informativo',
};
const ICON: Record<FindingSeverity, string> = {
  CRITICAL: '🔴',
  HIGH: '🟠',
  MEDIUM: '🟡',
  LOW: '🔵',
  INFO: '🔵',
};

/** Teto por seção: cabe no limite de 4096 caracteres do Telegram e ninguém lê mais que isso. */
const MAX_ITEMS = 6;

export interface RenderContext {
  /** Padrão: agora. */
  now?: Date;
  /** URL pública do app, sem barra no fim. */
  appUrl: string;
  orgId: string;
}

export function durationText(ms: number): string {
  const min = Math.round(ms / 60_000);
  if (min < 1) return 'menos de 1 min';
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  if (h < 24) return min % 60 ? `${h} h ${min % 60} min` : `${h} h`;
  const d = Math.floor(h / 24);
  return h % 24 ? `${d} d ${h % 24} h` : `${d} d`;
}

const SINCE_FROM_MS = 5 * 60_000;
const whereName = (i: AlertItem) => i.serverName ?? i.instanceName;
const whereLine = (i: AlertItem) => `${i.serverName ? 'Servidor' : 'Banco'}: ${whereName(i)}`;
const listUrl = (c: RenderContext) => `${c.appUrl}/orgs/${c.orgId}/diagnosticos`;
const itemUrl = (c: RenderContext, i: AlertItem) => `${listUrl(c)}/${i.findingId}`;
const heading = (i: AlertItem) =>
  `${LABEL[i.severity]}${i.escalated ? ' (ficou mais grave)' : ''}: ${i.title}`;
const closedLine = (i: AlertItem) =>
  `Resolvido: ${i.title}${i.durationMs === undefined ? '' : ` (ficou aberto por ${durationText(i.durationMs)})`}`;
/** Um alerta que demorou a sair (canal fora do ar) diz desde quando o problema existe. */
const sinceLine = (i: AlertItem, c: RenderContext): string[] => {
  const ms = i.since ? (c.now ?? new Date()).getTime() - Date.parse(i.since) : 0;
  return ms >= SINCE_FROM_MS ? [`Começou há ${durationText(ms)}`] : [];
};
const more = (n: number) => `E mais ${n}. Veja todos no Advisor.`;
const TEST_TEXT = 'Teste do Advisor: os alertas estão chegando aqui.';

export function renderTelegram(m: AlertMessage, c: RenderContext): string {
  const org = escapeHtml(m.organizationName);
  if (m.test) return `✅ <b>${TEST_TEXT}</b>\n${org}`;
  const link = (i: AlertItem) => `<a href="${escapeHtml(itemUrl(c, i))}">Ver detalhes</a>`;
  const blocks = [
    ...m.opened
      .slice(0, MAX_ITEMS)
      .map(
        (i) =>
          `${ICON[i.severity]} <b>${escapeHtml(heading(i))}</b>\n` +
          [escapeHtml(whereLine(i)), ...sinceLine(i, c), escapeHtml(i.meaning), link(i)].join('\n'),
      ),
    ...(m.opened.length > MAX_ITEMS ? [more(m.opened.length - MAX_ITEMS)] : []),
    ...m.resolved
      .slice(0, MAX_ITEMS)
      .map(
        (i) => `✅ <b>${escapeHtml(closedLine(i))}</b>\n${escapeHtml(whereLine(i))}\n${link(i)}`,
      ),
    ...(m.resolved.length > MAX_ITEMS ? [more(m.resolved.length - MAX_ITEMS)] : []),
  ];
  return [...blocks, `<i>${org}</i>`].join('\n\n');
}

function subject(m: AlertMessage): string {
  if (m.test) return 'Teste de alerta do Advisor';
  const first = m.opened[0];
  if (first) {
    const extra = m.opened.length - 1;
    return `[${LABEL[first.severity]}] ${first.title}: ${whereName(first)}${extra ? ` e mais ${extra}` : ''}`;
  }
  const done = m.resolved[0]!;
  const extra = m.resolved.length - 1;
  return `[Resolvido] ${done.title}: ${whereName(done)}${extra ? ` e mais ${extra}` : ''}`;
}

export function renderAlertEmail(to: string, m: AlertMessage, c: RenderContext): EmailMessage {
  const text: string[] = [];
  const html: string[] = [];
  const add = (title: string, lines: string[], url?: string) => {
    text.push([title, ...lines, ...(url ? [url] : [])].join('\n'));
    html.push(
      `<h2 style="font-size:16px;margin:24px 0 4px">${escapeHtml(title)}</h2>` +
        lines.map((l) => `<p style="margin:4px 0">${escapeHtml(l)}</p>`).join('') +
        (url ? `<p style="margin:4px 0"><a href="${escapeHtml(url)}">Ver detalhes</a></p>` : ''),
    );
  };
  if (m.test) add(TEST_TEXT, []);
  for (const i of m.opened.slice(0, MAX_ITEMS)) {
    add(heading(i), [whereLine(i), ...sinceLine(i, c), i.meaning], itemUrl(c, i));
  }
  if (m.opened.length > MAX_ITEMS) add(more(m.opened.length - MAX_ITEMS), [], listUrl(c));
  for (const i of m.resolved.slice(0, MAX_ITEMS)) {
    add(closedLine(i), [whereLine(i)], itemUrl(c, i));
  }
  if (m.resolved.length > MAX_ITEMS) add(more(m.resolved.length - MAX_ITEMS), [], listUrl(c));

  const settings = `${c.appUrl}/orgs/${c.orgId}/alertas`;
  const footer = `Você recebe este e-mail pela organização ${m.organizationName}. Quem administra a organização pode mudar isso em:`;
  text.push(`${footer}\n${settings}`);
  return {
    to,
    // Nome de banco vem do usuário: sem quebra de linha no cabeçalho.
    subject: subject(m)
      .replace(/[\p{Cc}\u2028\u2029]+/gu, ' ')
      .slice(0, 200),
    text: text.join('\n\n'),
    html:
      '<!doctype html><html lang="pt-BR"><body style="font-family:Arial,sans-serif;color:#1c1c1c;max-width:600px">' +
      html.join('') +
      `<p style="color:#666;font-size:13px;margin-top:32px">${escapeHtml(footer)} <a href="${escapeHtml(settings)}">Alertas</a>.</p>` +
      '</body></html>',
  };
}
