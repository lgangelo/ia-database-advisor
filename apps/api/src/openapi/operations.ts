import {
  agentConfigResponseSchema,
  agentEnrollmentResponseSchema,
  agentEnrollRequestSchema,
  agentEnrollResponseSchema,
  agentHeartbeatRequestSchema,
  agentHeartbeatResponseSchema,
  agentSummarySchema,
  alertDestinationSchema,
  alertTestResponseSchema,
  auditLogEntrySchema,
  billingAccessSchema,
  billingEntitlementsSchema,
  billingOverviewSchema,
  checkoutSchema,
  blockingResponseSchema,
  queryTextsResponseSchema,
  closedOrganizationSchema,
  createAlertDestinationResponseSchema,
  databaseInstanceSchema,
  findingDetailSchema,
  findingsCountsSchema,
  findingSummarySchema,
  globalDashboardSchema,
  managementOverviewSchema,
  monthlySummaryListSchema,
  monthlySummarySchema,
  hostDashboardSchema,
  instanceDashboardSchema,
  invitationPreviewSchema,
  invitationSchema,
  listAlertDestinationsResponseSchema,
  listMaintenanceWindowsResponseSchema,
  maintenanceWindowSchema,
  listPanelsResponseSchema,
  latestDataHistorySchema,
  latestDataResponseSchema,
  listClosedOrganizationsResponseSchema,
  listInstancesResponseSchema,
  listInvoicesResponseSchema,
  listPlansResponseSchema,
  listSessionsResponseSchema,
  memberSchema,
  meResponseSchema,
  onboardingResponseSchema,
  organizationSchema,
  organizationWithRoleSchema,
  panelSchema,
  revokeOtherSessionsResponseSchema,
  technicalReportSchema,
  telegramLinkSchema,
  telemetryAcceptedResponseSchema,
  telemetryBatchSchema,
  userSchema,
  webhookAcceptedSchema,
} from '@advisor/contracts';
import { z } from 'zod';

/**
 * O que o OpenAPI não consegue ler dos controllers (T-116): resumo, grupo e o schema da resposta.
 * Corpo e query vêm dos `ZodPipe` das próprias rotas; método, caminho, status, autenticação,
 * permissão e limite de taxa vêm dos decorators. Todos os schemas são os de `@advisor/contracts`:
 * nada aqui é uma segunda definição de formato (as listas só embrulham o schema do item).
 *
 * Chave: `MÉTODO /caminho/:param`, como o Express registra. Rota nova sem entrada aqui faz o teste
 * `openapi.http.test.ts` falhar.
 */
export interface OperationDoc {
  summary: string;
  tag: string;
  /** Schema da resposta de sucesso; `null` = sem corpo (204) ou corpo que não é JSON. */
  response: z.ZodType | null;
  /** Rotas que não usam ZodPipe (o agente lê o corpo cru para o HMAC, T-35). */
  body?: z.ZodType;
  /** Corpo de resposta que não é JSON (ex.: script do instalador). */
  responseContentType?: string;
  /** Respostas além do sucesso e do problem+json padrão (ex.: 304). */
  extraResponses?: Record<string, string>;
}

const items = (schema: z.ZodType) => z.object({ items: z.array(schema) });
const page = (schema: z.ZodType) =>
  z.object({ items: z.array(schema), nextCursor: z.string().nullable() });
const status = <T extends string>(value: T) => z.object({ status: z.literal(value) });

const AUTH = 'Autenticação';
const ME = 'Conta';
const ORGS = 'Organizações';
const MEMBERS = 'Membros e convites';
const AGENTS = 'Servidores e agentes';
const INSTANCES = 'Bancos e painéis';
const ALERTS = 'Alertas';
const FINDINGS = 'Achados';
const GATEWAY = 'Agent Gateway (/agent/v1)';
const BILLING = 'Assinatura e faturas';
const PLATFORM = 'Plataforma';

export const OPERATION_DOCS: Record<string, OperationDoc> = {
  // Plataforma
  'GET /health/live': {
    summary: 'Liveness',
    tag: PLATFORM,
    response: status('ok'),
  },
  'GET /health/ready': {
    summary: 'Readiness (PostgreSQL e Redis)',
    tag: PLATFORM,
    response: z.object({ status: z.literal('ok'), checks: z.record(z.string(), z.literal('ok')) }),
  },
  'GET /api/v1/openapi.json': {
    summary: 'Este documento (só em desenvolvimento; desligado em produção por padrão)',
    tag: PLATFORM,
    response: z.record(z.string(), z.unknown()),
  },

  // Autenticação
  'POST /api/v1/auth/register': {
    summary: 'Cadastro (sempre 202, não revela se o e-mail existe)',
    tag: AUTH,
    response: status('pending_verification'),
  },
  'POST /api/v1/auth/verify-email/resend': {
    summary: 'Reenviar e-mail de verificação (sempre 202)',
    tag: AUTH,
    response: status('verification_resent'),
  },
  'POST /api/v1/auth/password/forgot': {
    summary: 'Pedir redefinição de senha (sempre 202)',
    tag: AUTH,
    response: status('reset_requested'),
  },
  'POST /api/v1/auth/password/reset': {
    summary: 'Redefinir senha com o token do e-mail',
    tag: AUTH,
    response: null,
  },
  'POST /api/v1/auth/verify-email': {
    summary: 'Confirmar e-mail com o token',
    tag: AUTH,
    response: null,
  },
  'POST /api/v1/auth/login': {
    summary: 'Entrar (cookies de sessão HttpOnly)',
    tag: AUTH,
    response: z.object({ user: userSchema }),
  },
  'POST /api/v1/auth/refresh': {
    summary: 'Renovar a sessão (refresh rotativo)',
    tag: AUTH,
    response: null,
  },
  'POST /api/v1/auth/logout': { summary: 'Sair', tag: AUTH, response: null },

  // Conta
  'GET /api/v1/me': { summary: 'Usuário e organizações', tag: ME, response: meResponseSchema },
  'GET /api/v1/me/sessions': {
    summary: 'Sessões abertas (uma por aparelho)',
    tag: ME,
    response: listSessionsResponseSchema,
  },
  'POST /api/v1/me/sessions/revoke-others': {
    summary: 'Sair dos outros aparelhos',
    tag: ME,
    response: revokeOtherSessionsResponseSchema,
  },
  'DELETE /api/v1/me/sessions/:sessionId': {
    summary: 'Encerrar uma sessão',
    tag: ME,
    response: null,
  },

  // Organizações
  'GET /api/v1/orgs': {
    summary: 'Organizações do usuário',
    tag: ORGS,
    response: items(organizationWithRoleSchema),
  },
  'POST /api/v1/orgs': {
    summary: 'Criar organização (criador vira owner)',
    tag: ORGS,
    response: organizationWithRoleSchema,
  },
  'GET /api/v1/closed-orgs': {
    summary: 'Organizações encerradas ainda reabríveis',
    tag: ORGS,
    response: listClosedOrganizationsResponseSchema,
  },
  'POST /api/v1/closed-orgs/:orgId/reopen': {
    summary: 'Reabrir organização encerrada',
    tag: ORGS,
    response: organizationWithRoleSchema,
  },
  'GET /api/v1/orgs/:orgId': {
    summary: 'Organização e papel do usuário',
    tag: ORGS,
    response: organizationWithRoleSchema,
  },
  'PATCH /api/v1/orgs/:orgId': {
    summary: 'Renomear organização',
    tag: ORGS,
    response: z.object({ organization: organizationSchema }),
  },
  'POST /api/v1/orgs/:orgId/close': {
    summary: 'Encerrar organização (dados apagados após 30 dias)',
    tag: ORGS,
    response: closedOrganizationSchema,
  },
  'GET /api/v1/orgs/:orgId/audit-logs': {
    summary: 'Auditoria da organização',
    tag: ORGS,
    response: page(auditLogEntrySchema),
  },

  // Membros e convites
  'GET /api/v1/orgs/:orgId/members': {
    summary: 'Membros',
    tag: MEMBERS,
    response: page(memberSchema),
  },
  'PATCH /api/v1/orgs/:orgId/members/:membershipId': {
    summary: 'Mudar papel de um membro',
    tag: MEMBERS,
    response: z.object({ member: memberSchema }),
  },
  'DELETE /api/v1/orgs/:orgId/members/:membershipId': {
    summary: 'Remover membro',
    tag: MEMBERS,
    response: null,
  },
  'GET /api/v1/orgs/:orgId/invitations': {
    summary: 'Convites pendentes',
    tag: MEMBERS,
    response: items(invitationSchema),
  },
  'POST /api/v1/orgs/:orgId/invitations': {
    summary: 'Convidar por e-mail',
    tag: MEMBERS,
    response: z.object({ invitation: invitationSchema }),
  },
  'DELETE /api/v1/orgs/:orgId/invitations/:invitationId': {
    summary: 'Revogar convite',
    tag: MEMBERS,
    response: null,
  },
  'POST /api/v1/invitations/preview': {
    summary: 'Ver o convite do link, antes de entrar (público)',
    tag: MEMBERS,
    response: invitationPreviewSchema,
  },
  'POST /api/v1/invitations/accept': {
    summary: 'Aceitar convite (só o e-mail convidado)',
    tag: MEMBERS,
    response: organizationWithRoleSchema,
  },

  // Servidores e agentes
  'GET /api/v1/orgs/:orgId/agents': {
    summary: 'Agentes da organização',
    tag: AGENTS,
    response: items(agentSummarySchema),
  },
  'POST /api/v1/orgs/:orgId/agents': {
    summary: 'Pré-cadastrar servidor',
    tag: AGENTS,
    response: agentSummarySchema,
  },
  'GET /api/v1/orgs/:orgId/agents/:agentId': {
    summary: 'Um agente',
    tag: AGENTS,
    response: agentSummarySchema,
  },
  'GET /api/v1/orgs/:orgId/agents/:agentId/host-dashboard': {
    summary: 'Métricas do servidor do agente (CPU, memória, disco, rede)',
    tag: AGENTS,
    response: hostDashboardSchema,
  },
  'POST /api/v1/orgs/:orgId/agents/:agentId/enrollments': {
    summary: 'Gerar comando de instalação (token de uso único, revoga o anterior)',
    tag: AGENTS,
    response: agentEnrollmentResponseSchema,
  },
  'POST /api/v1/orgs/:orgId/agents/:agentId/revoke': {
    summary: 'Revogar agente (credencial para de valer na hora)',
    tag: AGENTS,
    response: agentSummarySchema,
  },
  'GET /api/v1/orgs/:orgId/agents/:agentId/instances': {
    summary: 'Bancos de um agente',
    tag: AGENTS,
    response: items(databaseInstanceSchema),
  },
  'POST /api/v1/orgs/:orgId/agents/:agentId/instances': {
    summary: 'Cadastrar banco (sem credencial do banco)',
    tag: AGENTS,
    response: databaseInstanceSchema,
  },

  // Bancos e painéis
  'GET /api/v1/orgs/:orgId/instances': {
    summary: 'Bancos da organização',
    tag: INSTANCES,
    response: listInstancesResponseSchema,
  },
  'GET /api/v1/orgs/:orgId/instances/:instanceId': {
    summary: 'Um banco',
    tag: INSTANCES,
    response: databaseInstanceSchema,
  },
  'PATCH /api/v1/orgs/:orgId/instances/:instanceId': {
    summary: 'Editar banco (engine só antes da primeira coleta)',
    tag: INSTANCES,
    response: databaseInstanceSchema,
  },
  'DELETE /api/v1/orgs/:orgId/instances/:instanceId': {
    summary: 'Remover banco (séries já gravadas ficam)',
    tag: INSTANCES,
    response: null,
  },
  'GET /api/v1/orgs/:orgId/panels': {
    summary: 'Painéis personalizados: os próprios e os compartilhados, com os limites',
    tag: INSTANCES,
    response: listPanelsResponseSchema,
  },
  'POST /api/v1/orgs/:orgId/panels': {
    summary: 'Criar painel personalizado',
    tag: INSTANCES,
    response: panelSchema,
  },
  'GET /api/v1/orgs/:orgId/panels/:panelId': {
    summary: 'Um painel personalizado, com o layout',
    tag: INSTANCES,
    response: panelSchema,
  },
  'PATCH /api/v1/orgs/:orgId/panels/:panelId': {
    summary: 'Salvar painel (nome, compartilhamento, layout) com a revisão lida',
    tag: INSTANCES,
    response: panelSchema,
  },
  'DELETE /api/v1/orgs/:orgId/panels/:panelId': {
    summary: 'Remover painel (só o dono)',
    tag: INSTANCES,
    response: null,
  },
  'GET /api/v1/orgs/:orgId/alerts': {
    summary: 'Destinos de alerta (e-mail, Telegram e Microsoft Teams) e canais disponíveis',
    tag: ALERTS,
    response: listAlertDestinationsResponseSchema,
  },
  'POST /api/v1/orgs/:orgId/alerts': {
    summary: 'Criar destino de alerta (Telegram devolve o link de conexão, uma vez)',
    tag: ALERTS,
    response: createAlertDestinationResponseSchema,
  },
  'PATCH /api/v1/orgs/:orgId/alerts/:destinationId': {
    summary: 'Alterar gravidade mínima, nome, alertas de resolução, endereço do Teams ou pausar',
    tag: ALERTS,
    response: alertDestinationSchema,
  },
  'DELETE /api/v1/orgs/:orgId/alerts/:destinationId': {
    summary: 'Remover destino de alerta',
    tag: ALERTS,
    response: null,
  },
  'POST /api/v1/orgs/:orgId/alerts/:destinationId/link': {
    summary: 'Gerar novo link de conexão do Telegram',
    tag: ALERTS,
    response: telegramLinkSchema,
  },
  'POST /api/v1/orgs/:orgId/alerts/:destinationId/test': {
    summary: 'Enviar mensagem de teste (entra na fila do worker)',
    tag: ALERTS,
    response: alertTestResponseSchema,
  },
  'GET /api/v1/orgs/:orgId/maintenance-windows': {
    summary: 'Janelas de manutenção (o problema aparece, o alerta espera)',
    tag: ALERTS,
    response: listMaintenanceWindowsResponseSchema,
  },
  'POST /api/v1/orgs/:orgId/maintenance-windows': {
    summary: 'Criar janela única ou semanal para um banco ou servidor',
    tag: ALERTS,
    response: maintenanceWindowSchema,
  },
  'PATCH /api/v1/orgs/:orgId/maintenance-windows/:windowId': {
    summary: 'Trocar nome, alvo e horário da janela (corpo inteiro)',
    tag: ALERTS,
    response: maintenanceWindowSchema,
  },
  'DELETE /api/v1/orgs/:orgId/maintenance-windows/:windowId': {
    summary: 'Remover janela; o alerta segurado de problema ainda aberto sai em seguida',
    tag: ALERTS,
    response: null,
  },

  // Cobrança (simulada até haver provedor, P-02)
  'GET /api/v1/public/plans': {
    summary: 'Planos à venda (público)',
    tag: BILLING,
    response: listPlansResponseSchema,
  },
  'GET /api/v1/orgs/:orgId/billing/access': {
    summary: 'Situação do acesso (sem valores)',
    tag: BILLING,
    response: billingAccessSchema,
  },
  'GET /api/v1/orgs/:orgId/billing/entitlements': {
    summary: 'Recursos e limites em vigor',
    tag: BILLING,
    response: billingEntitlementsSchema,
  },
  'GET /api/v1/orgs/:orgId/billing/overview': {
    summary: 'Assinatura, fatura em aberto e contratação em andamento',
    tag: BILLING,
    response: billingOverviewSchema,
  },
  'GET /api/v1/orgs/:orgId/billing/plans': {
    summary: 'Planos que a organização pode contratar',
    tag: BILLING,
    response: listPlansResponseSchema,
  },
  'GET /api/v1/orgs/:orgId/billing/invoices': {
    summary: 'Faturas (as 100 mais recentes)',
    tag: BILLING,
    response: listInvoicesResponseSchema,
  },
  'POST /api/v1/orgs/:orgId/billing/checkout': {
    summary: 'Contratar um preço ou pagar uma fatura (exige Idempotency-Key)',
    tag: BILLING,
    response: checkoutSchema,
  },
  'GET /api/v1/orgs/:orgId/billing/checkout/:checkoutId': {
    summary: 'Situação da contratação',
    tag: BILLING,
    response: checkoutSchema,
  },
  'POST /api/v1/orgs/:orgId/billing/checkout/:checkoutId/cancel': {
    summary: 'Desistir da contratação',
    tag: BILLING,
    response: checkoutSchema,
  },
  'POST /api/v1/orgs/:orgId/billing/checkout/:checkoutId/simulate': {
    summary: 'Simular o resultado do pagamento (só com o provedor de simulação)',
    tag: BILLING,
    response: webhookAcceptedSchema,
  },
  'POST /api/v1/orgs/:orgId/billing/subscription/cancel': {
    summary: 'Cancelar no fim do período ou agora',
    tag: BILLING,
    response: billingOverviewSchema,
  },
  'POST /api/v1/orgs/:orgId/billing/subscription/reactivate': {
    summary: 'Desfazer o cancelamento agendado',
    tag: BILLING,
    response: billingOverviewSchema,
  },
  'POST /api/v1/orgs/:orgId/billing/subscription/change-plan': {
    summary: 'Agendar a troca de plano para a próxima fatura (null desfaz)',
    tag: BILLING,
    response: billingOverviewSchema,
  },
  'POST /api/v1/webhooks/:provider': {
    summary: 'Evento do provedor de pagamento (assinado sobre o corpo cru)',
    tag: BILLING,
    response: webhookAcceptedSchema,
  },
  'GET /api/v1/orgs/:orgId/instances/:instanceId/dashboard': {
    summary: 'Painel do banco',
    tag: INSTANCES,
    response: instanceDashboardSchema,
  },
  'GET /api/v1/orgs/:orgId/instances/:instanceId/blocking': {
    summary: 'Quem causa o bloqueio: a última foto do banco (sem histórico)',
    tag: INSTANCES,
    response: blockingResponseSchema,
  },
  'GET /api/v1/orgs/:orgId/instances/:instanceId/query-texts': {
    summary: 'Texto das consultas, sem valores: situação e comandos pedidos em ids',
    tag: INSTANCES,
    response: queryTextsResponseSchema,
  },
  'DELETE /api/v1/orgs/:orgId/instances/:instanceId/query-texts': {
    summary: 'Desligar o texto das consultas e apagar os guardados (dono e administrador)',
    tag: INSTANCES,
    response: null,
  },
  'GET /api/v1/orgs/:orgId/instances/:instanceId/report': {
    summary: 'Laudo técnico do banco (auditado)',
    tag: INSTANCES,
    response: technicalReportSchema,
  },
  'GET /api/v1/orgs/:orgId/latest-data': {
    summary: 'Últimas coletas de um banco: último valor, situação e motivo da falta',
    tag: INSTANCES,
    response: latestDataResponseSchema,
  },
  'GET /api/v1/orgs/:orgId/latest-data/history': {
    summary: 'Histórico de uma série das últimas coletas (15 min a 24 h)',
    tag: INSTANCES,
    response: latestDataHistorySchema,
  },
  'GET /api/v1/orgs/:orgId/dashboard': {
    summary: 'Painel global (todos os bancos)',
    tag: INSTANCES,
    response: globalDashboardSchema,
  },
  'GET /api/v1/orgs/:orgId/management': {
    summary: 'Painel de gestão (7 ou 30 dias)',
    tag: INSTANCES,
    response: managementOverviewSchema,
  },
  'GET /api/v1/orgs/:orgId/monthly-summary': {
    summary: 'Meses com resumo e a preferência de e-mail de quem pergunta',
    tag: INSTANCES,
    response: monthlySummaryListSchema,
  },
  'GET /api/v1/orgs/:orgId/monthly-summary/:month': {
    summary: 'Resumo de um mês (AAAA-MM); o mês atual vem parcial',
    tag: INSTANCES,
    response: monthlySummarySchema,
  },
  'PATCH /api/v1/orgs/:orgId/monthly-summary/email': {
    summary: 'Ligar ou desligar o próprio e-mail do resumo mensal',
    tag: INSTANCES,
    response: monthlySummaryListSchema.shape.email,
  },
  'GET /api/v1/orgs/:orgId/onboarding': {
    summary: 'Onboarding derivado do estado real',
    tag: INSTANCES,
    response: onboardingResponseSchema,
  },

  // Achados
  'GET /api/v1/orgs/:orgId/findings': {
    summary: 'Achados de diagnóstico',
    tag: FINDINGS,
    response: z.object({ items: z.array(findingSummarySchema), total: z.number().int() }),
  },
  'GET /api/v1/orgs/:orgId/findings/counts': {
    summary: 'Contagem de achados abertos',
    tag: FINDINGS,
    response: findingsCountsSchema,
  },
  'GET /api/v1/orgs/:orgId/findings/:findingId': {
    summary: 'Um achado com evidências',
    tag: FINDINGS,
    response: findingDetailSchema,
  },
  'POST /api/v1/orgs/:orgId/findings/:findingId/status': {
    summary: 'Reconhecer, suprimir ou reabrir achado',
    tag: FINDINGS,
    response: findingSummarySchema,
  },

  // Agent Gateway
  'POST /agent/v1/enroll': {
    summary: 'Trocar token de uso único pela credencial (única rota sem assinatura)',
    tag: GATEWAY,
    body: agentEnrollRequestSchema,
    response: agentEnrollResponseSchema,
  },
  'POST /agent/v1/heartbeat': {
    summary: 'Heartbeat assinado',
    tag: GATEWAY,
    body: agentHeartbeatRequestSchema,
    response: agentHeartbeatResponseSchema,
  },
  'GET /agent/v1/config': {
    summary: 'Config remota (ETag = configVersion)',
    tag: GATEWAY,
    response: agentConfigResponseSchema,
    extraResponses: { '304': 'If-None-Match igual ao configVersion atual' },
  },
  'POST /agent/v1/telemetry': {
    summary: 'Lote de telemetria (gzip aceito; lote repetido → duplicate: true)',
    tag: GATEWAY,
    body: telemetryBatchSchema,
    response: telemetryAcceptedResponseSchema,
  },
  'GET /agent/install.sh': {
    summary: 'Instalador Linux da release publicada',
    tag: GATEWAY,
    response: null,
    responseContentType: 'text/plain',
  },
  'GET /agent/install.ps1': {
    summary: 'Instalador Windows da release publicada',
    tag: GATEWAY,
    response: null,
    responseContentType: 'text/plain',
  },
  'GET /agent/install.sh.asc': {
    summary: 'Assinatura OpenPGP do install.sh',
    tag: GATEWAY,
    response: null,
    responseContentType: 'text/plain',
  },
};
