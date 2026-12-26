import { AppError } from '@advisor/core';
import { type EmailJob, type EmailTemplate, monthLabel } from '@advisor/contracts';
import type { EmailMessage } from './email-sender';

/** Escapa texto para uso em HTML (conteúdo e atributos entre aspas). */
export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

interface RenderedContent {
  subject: string;
  /** Parágrafos de texto simples; viram <p> no HTML. */
  paragraphs: string[];
  action: { label: string; url: string };
  footer: string;
}

interface TemplateDefinition {
  /** Chaves obrigatórias em `job.data`. */
  required: readonly string[];
  /** Chaves de `required` que são links (só http/https). */
  urls: readonly string[];
  render(data: Readonly<Record<string, string>>): RenderedContent;
}

const ROLE_LABELS: Readonly<Record<string, string>> = {
  owner: 'proprietário',
  admin: 'administrador',
  member: 'membro',
  viewer: 'leitor',
  billing: 'responsável pelo faturamento',
};

const day = (iso: string | undefined) =>
  iso
    ? new Intl.DateTimeFormat('pt-BR', { timeZone: 'America/Sao_Paulo', dateStyle: 'long' }).format(
        new Date(iso),
      )
    : 'a data combinada';

const READ_ONLY =
  'Seus dados continuam guardados e disponíveis para consulta, mas a coleta parou e nada novo pode ser cadastrado.';

/** Avisos da assinatura, por `data.kind` (ver `NoticeKind` em packages/billing). */
const BILLING_NOTICES: Readonly<Record<string, (date: string | undefined) => [string, string[]]>> =
  {
    trial_ending: (d) => [
      'Seu período de teste está acabando',
      [
        `O teste termina em ${day(d)}. Para continuar monitorando seus bancos, escolha um plano até lá.`,
      ],
    ],
    trial_ended: () => [
      'Seu período de teste terminou',
      [READ_ONLY, 'Para voltar a monitorar, escolha um plano.'],
    ],
    invoice_open: (d) => [
      'Há uma nova fatura da sua assinatura',
      [`A fatura da renovação vence em ${day(d)}.`],
    ],
    payment_confirmed: (d) => [
      'Pagamento confirmado',
      [`Sua assinatura está ativa até ${day(d)}, quando será renovada.`],
    ],
    past_due: (d) => [
      'Sua fatura está em atraso',
      [
        `A fatura venceu em ${day(d)} e ainda não recebemos o pagamento.`,
        'O acesso continua normal por enquanto. Pague a fatura para evitar a suspensão.',
      ],
    ],
    suspended: () => [
      'Sua assinatura foi suspensa',
      [
        'A fatura continua em aberto.',
        READ_ONLY,
        'Assim que o pagamento for confirmado, tudo volta.',
      ],
    ],
    cancelled: () => [
      'Sua assinatura foi encerrada',
      [READ_ONLY, 'Você pode contratar de novo quando quiser.'],
    ],
  };

/** Templates pt-BR (único locale do contrato por enquanto). */
const TEMPLATES: Readonly<Record<EmailTemplate, TemplateDefinition>> = {
  email_verification: {
    required: ['name', 'verificationUrl'],
    urls: ['verificationUrl'],
    render: (d) => ({
      subject: 'Confirme seu e-mail no AI Database Advisor',
      paragraphs: [
        `Olá, ${d.name}!`,
        'Para ativar sua conta no AI Database Advisor, confirme seu endereço de e-mail. O link vale por 24 horas.',
      ],
      action: { label: 'Confirmar e-mail', url: d.verificationUrl! },
      footer: 'Se você não criou esta conta, ignore esta mensagem.',
    }),
  },
  password_reset: {
    required: ['name', 'resetUrl'],
    urls: ['resetUrl'],
    render: (d) => ({
      subject: 'Redefinição de senha no AI Database Advisor',
      paragraphs: [
        `Olá, ${d.name}!`,
        'Recebemos um pedido para redefinir a senha da sua conta. O link vale por 1 hora e só pode ser usado uma vez.',
        'Ao definir a nova senha, todas as sessões abertas da sua conta serão encerradas.',
      ],
      action: { label: 'Definir nova senha', url: d.resetUrl! },
      footer:
        'Se você não pediu a redefinição, ignore esta mensagem: sua senha atual continua valendo.',
    }),
  },
  organization_invitation: {
    required: ['inviterName', 'organizationName', 'invitationUrl'],
    urls: ['invitationUrl'],
    render: (d) => {
      const role = d.role ? (ROLE_LABELS[d.role] ?? d.role) : undefined;
      return {
        subject: `Convite para a organização ${d.organizationName} no AI Database Advisor`,
        paragraphs: [
          'Olá!',
          `${d.inviterName} convidou você para participar da organização ${d.organizationName}` +
            (role ? ` como ${role}.` : '.'),
          'O convite vale por 7 dias. Se você ainda não tem conta, o link mostra como criar uma.',
        ],
        action: { label: 'Aceitar convite', url: d.invitationUrl! },
        footer: 'Se você não esperava este convite, ignore esta mensagem.',
      };
    },
  },
  billing_notice: {
    required: ['kind', 'organizationName', 'billingUrl'],
    urls: ['billingUrl'],
    render: (d) => {
      const notice = BILLING_NOTICES[d.kind!];
      if (!notice) {
        throw new AppError('validation', 'email_template_data_missing', 'Aviso desconhecido', {
          kind: d.kind,
        });
      }
      const [title, paragraphs] = notice(d.date);
      const simulated = d.simulated === 'true';
      return {
        subject: `${simulated ? '[Simulação] ' : ''}${title}: ${d.organizationName}`,
        paragraphs: [
          ...(simulated ? ['Esta é uma simulação: nenhuma cobrança real foi ou será feita.'] : []),
          `Organização: ${d.organizationName}.`,
          ...paragraphs,
        ],
        action: { label: 'Ver assinatura', url: d.billingUrl! },
        footer: 'Você recebe este aviso por ser proprietário ou responsável financeiro.',
      };
    },
  },
  monthly_summary: {
    required: ['month', 'organizationName', 'summaryUrl'],
    urls: ['summaryUrl'],
    render: (d) => ({
      subject: `Resumo de ${monthLabel(d.month!)}: ${d.organizationName}`,
      paragraphs: [
        'Olá!',
        `O resumo de ${monthLabel(d.month!)} da organização ${d.organizationName} está pronto. A leitura leva cerca de dois minutos.`,
        'Por segurança, os números ficam só no sistema: é preciso entrar para ver.',
      ],
      action: { label: 'Ver o resumo', url: d.summaryUrl! },
      footer:
        'Você recebe este e-mail porque pediu. Para parar, desligue o envio na página do resumo.',
    }),
  },
};

function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' || url.protocol === 'http:';
  } catch {
    return false;
  }
}

/**
 * Renderiza um job de e-mail em texto e HTML. Todo dado vindo do job é escapado no HTML,
 * e links só são aceitos com http/https (bloqueia `javascript:` e afins).
 * Dados ausentes ou inválidos geram `AppError` de validação (o job não deve ser repetido).
 */
export function renderEmail(job: EmailJob): EmailMessage {
  const def = TEMPLATES[job.template];
  const missing = def.required.filter((k) => !job.data[k]?.trim());
  if (missing.length > 0) {
    throw new AppError('validation', 'email_template_data_missing', 'Dados do template ausentes', {
      template: job.template,
      missing,
    });
  }
  const badUrls = def.urls.filter((k) => !isHttpUrl(job.data[k]!));
  if (badUrls.length > 0) {
    throw new AppError('validation', 'email_template_url_invalid', 'Link do template inválido', {
      template: job.template,
      fields: badUrls,
    });
  }

  const c = def.render(job.data);
  const text = [
    ...c.paragraphs,
    `${c.action.label}: ${c.action.url}`,
    c.footer,
    '— Equipe AI Database Advisor',
  ].join('\n\n');

  const html = [
    '<!DOCTYPE html>',
    '<html lang="pt-BR">',
    '<head><meta charset="utf-8"><title>' + escapeHtml(c.subject) + '</title></head>',
    '<body style="font-family: Arial, Helvetica, sans-serif; line-height: 1.5; color: #1f2937;">',
    ...c.paragraphs.map((p) => `<p>${escapeHtml(p)}</p>`),
    `<p><a href="${escapeHtml(c.action.url)}">${escapeHtml(c.action.label)}</a></p>`,
    `<p style="font-size: 12px; color: #6b7280;">${escapeHtml(c.footer)}</p>`,
    '<p>— Equipe AI Database Advisor</p>',
    '</body>',
    '</html>',
  ].join('\n');

  return { to: job.to, subject: c.subject, text, html };
}
