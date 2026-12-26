import type { MeResponse, Role } from '@advisor/contracts';
import { billingPath } from './billing';

/** Guarda a última organização aberta, para o app voltar direto para ela. */
export const LAST_ORG_KEY = 'adv:ultima-org';

type Membership = MeResponse['memberships'][number];

/** O papel Financeiro não lê a organização: só abre a assinatura. */
export function readableMemberships(me: MeResponse): Membership[] {
  return me.memberships.filter((m) => m.role !== 'billing');
}

/** Organização a abrir: a preferida, se o usuário ainda tiver acesso; senão a primeira. */
export function pickCurrentOrg(me: MeResponse, preferredId?: string | null): Membership | null {
  const readable = readableMemberships(me);
  return readable.find((m) => m.organization.id === preferredId) ?? readable[0] ?? null;
}

export type NavKey =
  | 'visao-geral'
  | 'primeiros-passos'
  | 'painel'
  | 'paineis'
  | 'coletas'
  | 'resumo'
  | 'servidores'
  | 'diagnosticos'
  | 'alertas'
  | 'membros'
  | 'atividade'
  | 'configuracoes';

export type NavGroupKey = 'acompanhar' | 'problemas' | 'administrar';

export interface NavItem {
  key: NavKey;
  label: string;
  group: NavGroupKey;
  /** Sem href: a área ainda não existe e aparece como "em breve" (nada fictício como pronto). */
  href: string | null;
}

/**
 * Menu da organização conforme o papel (a API sempre revalida). "Primeiros passos" só aparece com
 * o onboarding em andamento; sem saber ainda (`null`) ou concluído, fica fora do menu.
 */
export function orgNav(orgId: string, role: Role, onboardingDone: boolean | null): NavItem[] {
  const base = `/orgs/${encodeURIComponent(orgId)}`;
  if (role === 'billing') {
    return [
      {
        key: 'configuracoes',
        label: 'Configurações',
        group: 'administrar',
        href: billingPath(orgId),
      },
    ];
  }
  const items: NavItem[] = [
    { key: 'visao-geral', label: 'Visão geral', group: 'acompanhar', href: base },
    ...(onboardingDone === false
      ? [
          {
            key: 'primeiros-passos' as const,
            label: 'Primeiros passos',
            group: 'acompanhar' as const,
            href: `${base}/primeiros-passos`,
          },
        ]
      : []),
    { key: 'painel', label: 'Painel geral', group: 'acompanhar', href: `${base}/painel` },
    { key: 'paineis', label: 'Meus painéis', group: 'acompanhar', href: `${base}/paineis` },
    { key: 'resumo', label: 'Resumo do mês', group: 'acompanhar', href: `${base}/resumo` },
    { key: 'coletas', label: 'Últimas coletas', group: 'acompanhar', href: `${base}/coletas` },
    {
      key: 'diagnosticos',
      label: 'Diagnósticos',
      group: 'problemas',
      href: `${base}/diagnosticos`,
    },
    { key: 'alertas', label: 'Alertas', group: 'problemas', href: `${base}/alertas` },
    {
      key: 'servidores',
      label: 'Servidores e agentes',
      group: 'administrar',
      href: `${base}/servidores`,
    },
    { key: 'membros', label: 'Membros', group: 'administrar', href: `${base}/membros` },
  ];
  if (role === 'owner' || role === 'admin') {
    items.push({
      key: 'atividade',
      label: 'Atividade',
      group: 'administrar',
      href: `${base}/atividade`,
    });
  }
  items.push({
    key: 'configuracoes',
    label: 'Configurações',
    group: 'administrar',
    href: `${base}/configuracoes`,
  });
  return items;
}

const NAV_GROUPS: { key: NavGroupKey; label: string }[] = [
  { key: 'acompanhar', label: 'Acompanhar' },
  { key: 'problemas', label: 'Problemas' },
  { key: 'administrar', label: 'Administrar' },
];

/** O menu em grupos, na ordem da tela; grupo sem item para o papel não aparece. */
export function navGroups(items: readonly NavItem[]) {
  return NAV_GROUPS.map((g) => ({ ...g, items: items.filter((i) => i.group === g.key) })).filter(
    (g) => g.items.length > 0,
  );
}

/** Item ativo a partir do caminho da URL. */
export function activeNav(pathname: string, orgId: string): NavKey | null {
  const base = `/orgs/${encodeURIComponent(orgId)}`;
  if (pathname === base || pathname === `${base}/`) return 'visao-geral';
  const rest = pathname.startsWith(`${base}/`) ? pathname.slice(base.length + 1).split('/')[0] : '';
  const keys: NavKey[] = [
    'primeiros-passos',
    'painel',
    'paineis',
    'servidores',
    'diagnosticos',
    'alertas',
    'coletas',
    'resumo',
    'membros',
    'atividade',
    'configuracoes',
  ];
  return (keys as string[]).includes(rest ?? '') ? (rest as NavKey) : null;
}

/** Ações da auditoria em português; ação desconhecida aparece como veio. */
export const AUDIT_ACTION_LABELS: Record<string, string> = {
  'organization.created': 'Organização criada',
  'organization.updated': 'Organização alterada',
  'organization.closed': 'Organização encerrada',
  'organization.reopened': 'Organização reaberta',
  'invitation.created': 'Convite enviado',
  'invitation.revoked': 'Convite revogado',
  'invitation.accepted': 'Convite aceito',
  'member.role_changed': 'Papel alterado',
  'member.removed': 'Membro removido',
  'agent.created': 'Servidor cadastrado',
  'agent.enrollment_issued': 'Comando de instalação gerado',
  'agent.enrolled': 'Agente conectado',
  'agent.enrollment_reused': 'Tentativa de reusar comando de instalação',
  'agent.revoked': 'Agente revogado',
  'instance.created': 'Banco cadastrado',
  'instance.updated': 'Banco alterado',
  'instance.removed': 'Banco removido',
  'instance.query_text_enabled': 'Texto das consultas ligado no servidor',
  'instance.query_text_disabled': 'Texto das consultas desligado e apagado',
  'finding.status_changed': 'Situação de problema alterada',
  'alert_destination.created': 'Destino de alerta criado',
  'alert_destination.linked': 'Telegram conectado aos alertas',
  'alert_destination.link_renewed': 'Link do Telegram gerado de novo',
  'alert_destination.updated': 'Destino de alerta alterado',
  'alert_destination.removed': 'Destino de alerta removido',
  'maintenance_window.created': 'Janela de manutenção criada',
  'maintenance_window.updated': 'Janela de manutenção alterada',
  'maintenance_window.removed': 'Janela de manutenção removida',
  'report.generated': 'Laudo técnico gerado',
  'monthly_summary.email_enabled': 'Resumo mensal por e-mail ligado',
  'monthly_summary.email_disabled': 'Resumo mensal por e-mail desligado',
  'panel.created': 'Painel criado',
  'panel.shared': 'Painel compartilhado com a organização',
  'panel.unshared': 'Painel deixou de ser compartilhado',
  'panel.removed': 'Painel removido',
  'organization.external_data_purged': 'Dados coletados apagados',
  'subscription.trial_started': 'Período de teste iniciado',
  'subscription.trial_ended': 'Período de teste encerrado',
  'subscription.contract_started': 'Contratação iniciada',
  'subscription.payment_confirmed': 'Assinatura ativada',
  'subscription.payment_overdue': 'Fatura em atraso',
  'subscription.grace_ended': 'Assinatura suspensa por falta de pagamento',
  'subscription.cancelled': 'Assinatura cancelada',
  'subscription.cancel_scheduled': 'Cancelamento da assinatura agendado',
  'subscription.cancel_undone': 'Cancelamento da assinatura desfeito',
  'subscription.period_ended': 'Assinatura encerrada no fim do período',
  'subscription.plan_change_scheduled': 'Troca de plano agendada',
  'subscription.plan_change_undone': 'Troca de plano desfeita',
  'billing.checkout_started': 'Pagamento iniciado',
  'billing.payment_review': 'Pagamento aguardando conferência',
};

export function auditActionLabel(action: string): string {
  return AUDIT_ACTION_LABELS[action] ?? action;
}

/** Chave (por organização) de quem escolheu convidar a equipe depois. */
export function inviteSkippedKey(orgId: string): string {
  return `adv:convite-depois:${orgId}`;
}

export type InviteStep = 'done' | 'skipped' | 'pending';

/**
 * Passo "Convidar a equipe" da visão geral. Não é pré-requisito de nada: pode ser deixado
 * para depois, e conta como feito assim que houver mais alguém na organização.
 */
export function inviteStepState(memberCount: number | null, skipped: boolean): InviteStep {
  if (memberCount !== null && memberCount > 1) return 'done';
  return skipped ? 'skipped' : 'pending';
}
