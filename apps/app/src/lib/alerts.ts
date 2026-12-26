import type {
  AlertChannel,
  AlertDestination,
  AlertDestinationState,
  FindingSeverity,
} from '@advisor/contracts';

export const CHANNEL_LABELS: Record<AlertChannel, string> = {
  email: 'E-mail',
  telegram: 'Telegram',
  teams: 'Microsoft Teams',
};

/** Escolhas de gravidade, da mais quieta para a que avisa de tudo. */
export const ALERT_LEVELS: { value: FindingSeverity; label: string }[] = [
  { value: 'CRITICAL', label: 'Só o que é crítico' },
  { value: 'HIGH', label: 'Alto e crítico (recomendado)' },
  { value: 'MEDIUM', label: 'Médio ou mais grave' },
  { value: 'INFO', label: 'Tudo, inclusive sugestões' },
];

/** LOW só chega por outra via (API): mostra a opção mais próxima que já o inclui. */
export const levelValue = (s: FindingSeverity): FindingSeverity => (s === 'LOW' ? 'INFO' : s);

export const ALERT_STATE_LABELS: Record<AlertDestinationState, string> = {
  active: 'Ativo',
  paused: 'Pausado',
  waiting_link: 'Aguardando conexão',
  link_expired: 'Link vencido',
  failing: 'Com falha',
  unavailable: 'Sem quem receber',
};

const ERRORS: Record<string, string> = {
  telegram_chat_unreachable:
    'O Telegram recusou a mensagem. O bot pode ter sido bloqueado ou removido do grupo.',
  telegram_rate_limited: 'O Telegram pediu para esperar. Tentaremos de novo.',
  telegram_chat_migrated: 'O grupo mudou no Telegram. Tentaremos de novo.',
  email_recipient_refused: 'O servidor de e-mail recusou este endereço.',
  email_send_failed: 'O servidor de e-mail não aceitou o envio. Tentaremos de novo.',
  teams_webhook_rejected:
    'O Teams recusou a mensagem. O fluxo pode ter sido desligado ou apagado. Crie outro e troque o endereço.',
  teams_rate_limited: 'O Teams pediu para esperar. Tentaremos de novo.',
  alert_webhook_unreadable: 'O endereço guardado não pôde ser lido. Troque o endereço.',
  email_daily_limit: 'O teste não saiu: o limite de e-mails do dia já tinha sido atingido.',
  alert_recipient_unavailable: 'Não havia quem recebesse este alerta.',
};

/** Explica o estado que pede atenção; null quando não há nada a dizer. */
export function alertProblem(d: AlertDestination): string | null {
  if (d.state === 'unavailable') {
    return 'A pessoa saiu da organização ou ainda não confirmou o e-mail.';
  }
  if (d.state === 'waiting_link') return 'Abra o link no Telegram para terminar.';
  if (d.state === 'link_expired') return 'O link venceu antes de ser usado. Gere outro.';
  if (d.state !== 'failing' || !d.lastError) return null;
  return ERRORS[d.lastError] ?? 'O último envio falhou. Tentaremos de novo.';
}

/** Quem deixa de receber quando o destino é pausado ou removido (T-166). */
export const alertAudience = (d: AlertDestination): string =>
  d.channel === 'email'
    ? `${d.name}. Os outros destinos continuam recebendo.`
    : `Todos que leem os alertas de ${d.name} no ${CHANNEL_LABELS[d.channel]}. Os outros destinos continuam recebendo.`;

/** Limite diário de e-mails (T-159): quantos alertas esperam e quando chegam. */
export function dailyLimitText(d: AlertDestination, timeZone?: string): string | null {
  if (!d.dailyLimit) return null;
  const { waiting, resumesAt } = d.dailyLimit;
  const when = new Date(resumesAt).toLocaleString('pt-BR', {
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    timeZone,
  });
  const queue =
    waiting === 0
      ? 'Novos alertas chegam num resumo'
      : waiting === 1
        ? '1 alerta espera e chega num resumo'
        : `${waiting} alertas esperam e chegam num resumo`;
  return `Limite de e-mails de hoje atingido. ${queue} a partir de ${when}.`;
}

/** Link devolvido pela API só é aberto se for mesmo do Telegram. */
export const isTelegramUrl = (url: string): boolean => url.startsWith('https://t.me/');
