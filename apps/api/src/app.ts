import 'reflect-metadata';
import {
  AgentsService,
  CredentialCipher,
  MemoryNonceStore,
  type NonceStore,
} from '@advisor/agents';
import { AuthService, type EmailOutbox } from '@advisor/auth';
import { BillingService } from '@advisor/billing';
import {
  EntitlementService,
  pilotPolicyFromConfig,
  recalculateEntitlements,
  SubscriptionPolicySource,
} from '@advisor/entitlements';
import { InstancesService, QueryTextsService } from '@advisor/instances';
import {
  BlockingService,
  type CounterStore,
  DASHBOARD_QUERY_MAX_RANGE_MS,
  IngestionService,
  GlobalDashboardService,
  ManagementService,
  InstanceDashboardService,
  LatestDataService,
  HostDashboardService,
  MemoryCounterStore,
  MemorySeriesLimiter,
  MetricsQueryService,
  type MetricsReader,
  type MetricsWriter,
  type SeriesLimiter,
  VictoriaMetricsReader,
  VictoriaMetricsWriter,
} from '@advisor/telemetry';
import { OrganizationsService } from '@advisor/organizations';
import type { Clock, Logger } from '@advisor/core';
import { FakePaymentProvider, type PaymentProvider } from '@advisor/payments';
import {
  FindingsService,
  MonthlySummaryService,
  TechnicalReportService,
} from '@advisor/diagnostics';
import { OnboardingService } from '@advisor/onboarding';
import {
  AlertDestinationsService,
  MaintenanceWindowsService,
  webhookCipher,
} from '@advisor/notifications';
import { PanelsService } from '@advisor/panels';
import type { HttpMetrics } from '@advisor/monitoring';
import { type DynamicModule, Module, type Type } from '@nestjs/common';
import { APP_GUARD, NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import cookieParser from 'cookie-parser';
import helmet from 'helmet';
import type pg from 'pg';
import { agentCredentialKeys, type ApiConfig, openApiEnabled } from './config';
import { openApiController } from './openapi/openapi.controller';
import { AgentEnrollController, AgentGatewayController } from './agents/agent-gateway.controller';
import {
  AgentInstallerController,
  assertInstallersPresent,
} from './agents/agent-installer.controller';
import { AgentsController } from './agents/agents.controller';
import { FindingsController } from './findings/findings.controller';
import { BlockingController } from './instances/blocking.controller';
import { QueryTextsController } from './instances/query-texts.controller';
import { InstancesController } from './instances/instances.controller';
import { OrgOverviewController } from './instances/overview.controller';
import { AlertsController } from './alerts/alerts.controller';
import { MaintenanceController } from './alerts/maintenance.controller';
import { PanelsController } from './panels/panels.controller';
import { MonthlySummaryController } from './reports/monthly-summary.controller';
import { ReportController } from './reports/report.controller';
import { LatestDataController } from './latest-data/latest-data.controller';
import { signedRawBody } from './agents/raw-body';
import { AuthController, MeController } from './auth/auth.controller';
import { AuthGuard, CsrfGuard } from './auth/guards';
import {
  BillingController,
  PaymentWebhookController,
  PublicPlansController,
} from './billing/billing.controller';
import { HealthController } from './health/health.controller';
import {
  ClosedOrgsController,
  InvitationsController,
  OrgController,
  OrgsRootController,
} from './orgs/orgs.controller';
import { TenantGuard } from './orgs/tenant.guard';
import { accessLog } from './http/access-log';
import { httpMetrics } from './http/metrics';
import { ProblemFilter } from './http/problem.filter';
import { RateLimitGuard, type RateLimitStore } from './http/rate-limit';
import { requestOriginGuard } from './http/request-origin';
import { requestContext } from './http/request-context';
import {
  AGENTS_SERVICE,
  BLOCKING_SERVICE,
  QUERY_TEXTS_SERVICE,
  DASHBOARD_SERVICE,
  GLOBAL_DASHBOARD_SERVICE,
  MANAGEMENT_SERVICE,
  ONBOARDING_SERVICE,
  REPORT_SERVICE,
  MONTHLY_SUMMARY_SERVICE,
  HOST_DASHBOARD_SERVICE,
  PANELS_SERVICE,
  ALERTS_SERVICE,
  MAINTENANCE_SERVICE,
  BILLING_SERVICE,
  ENTITLEMENTS_SERVICE,
  PAYMENT_PROVIDER,
  LATEST_DATA_SERVICE,
  FINDINGS_SERVICE,
  AUTH_SERVICE,
  INGESTION_SERVICE,
  INSTANCES_SERVICE,
  ORGS_SERVICE,
  CLOCK,
  CONFIG,
  LOGGER,
  PG_POOL,
  RATE_LIMIT_STORE,
  REDIS,
  type RedisLike,
} from './tokens';

/** Dependências de infraestrutura injetadas de fora (main.ts em produção, fakes nos testes). */
export interface AppDeps {
  config: ApiConfig;
  logger: Logger;
  pool: pg.Pool;
  redis: RedisLike;
  rateLimitStore: RateLimitStore;
  clock: Clock;
  emailOutbox: EmailOutbox;
  /** Métricas HTTP (E01-24). Ausente: nada é medido (testes que não tratam de métricas). */
  httpMetrics?: HttpMetrics;
  /** Substitui o AuthService real (testes HTTP sem banco). */
  authService?: Pick<AuthService, keyof AuthService>;
  /** Substitui o OrganizationsService real (testes HTTP sem banco). */
  orgsService?: Pick<OrganizationsService, keyof OrganizationsService>;
  /** Anti-replay dos agentes (produção: Redis). Padrão: memória. */
  nonceStore?: NonceStore;
  /** Escrita de telemetria. Padrão: VictoriaMetrics de VICTORIAMETRICS_URL (ou indisponível). */
  metricsWriter?: MetricsWriter;
  /** Cardinalidade por banco (produção: Redis). Padrão: memória. */
  seriesLimiter?: SeriesLimiter;
  /** Lotes por agente por minuto (produção: Redis). Padrão: memória. */
  telemetryCounters?: CounterStore;
  /** Leitura de métricas do dashboard. Padrão: VictoriaMetrics de VICTORIAMETRICS_URL (ou indisponível). */
  metricsReader?: MetricsReader;
  /** Provedor de pagamento. Padrão: o de BILLING_PROVIDER. */
  paymentProvider?: PaymentProvider;
  /** Controllers/módulos extras (ex.: rotas de teste). */
  extraModules?: DynamicModule[];
}

/** Sem VICTORIAMETRICS_URL a ingestão responde 503 (o agente guarda o lote e tenta depois). */
const unavailableWriter: MetricsWriter = {
  write: async () => {
    throw new Error('VICTORIAMETRICS_URL não configurado');
  },
};

/** Sem VICTORIAMETRICS_URL o dashboard responde 503 METRICS_UNAVAILABLE. */
const unavailableReader: MetricsReader = {
  exportRaw: async () => {
    throw new Error('VICTORIAMETRICS_URL não configurado');
  },
  sampleLast: async () => {
    throw new Error('VICTORIAMETRICS_URL não configurado');
  },
};

function agentGatewayServices(deps: AppDeps) {
  const { config } = deps;
  const entitlements = new EntitlementService(
    new SubscriptionPolicySource(
      deps.pool,
      pilotPolicyFromConfig(config.ENTITLEMENTS_PILOT_POLICY),
    ),
  );
  const paymentProvider =
    deps.paymentProvider ??
    (config.BILLING_PROVIDER === 'fake'
      ? new FakePaymentProvider(undefined, deps.clock)
      : undefined);
  const billing = new BillingService({
    pool: deps.pool,
    clock: deps.clock,
    logger: deps.logger,
    provider: paymentProvider,
    appUrl: config.APP_URL,
    // Billing não conhece os entitlements: quem liga os dois é a aplicação, na mesma transação.
    onChanged: recalculateEntitlements,
  });
  /** No modo só consulta a coleta para, mas o que já foi coletado continua visível. */
  const hostMetricsVisible = async (orgId: string) => {
    const policy = await entitlements.policyFor(orgId);
    return policy.readOnly === true || policy.features['host_metrics.collect'];
  };
  const instances = new InstancesService({ pool: deps.pool, entitlements });
  const agents = new AgentsService({
    pool: deps.pool,
    clock: deps.clock,
    logger: deps.logger,
    entitlements,
    cipher: new CredentialCipher(agentCredentialKeys(config), config.AGENT_CREDENTIAL_KEY_VERSION),
    nonces: deps.nonceStore ?? new MemoryNonceStore(() => deps.clock.now().getTime()),
    settings: {
      enrollmentTokenTtlSec: config.AGENT_ENROLLMENT_TTL_SEC,
      heartbeatIntervalSec: config.AGENT_HEARTBEAT_INTERVAL_SEC,
      // D-15: scripts no domínio da plataforma (GET /agent/install.sh), binários no GitHub Releases.
      installBaseUrl:
        config.AGENT_INSTALL_BASE_URL ?? `${config.APP_URL.replace(/\/+$/, '')}/agent`,
      apiUrl: config.AGENT_API_URL ?? config.APP_URL,
      installerPlatforms: {
        linux: config.AGENT_INSTALLER_AVAILABLE,
        windows: config.AGENT_INSTALLER_AVAILABLE && config.AGENT_INSTALLER_TARGETS !== 'linux',
        windowsTest: config.AGENT_INSTALLER_TARGETS === 'windows-teste',
      },
    },
  });
  const ingestion = new IngestionService({
    pool: deps.pool,
    clock: deps.clock,
    logger: deps.logger,
    entitlements,
    writer:
      deps.metricsWriter ??
      (config.VICTORIAMETRICS_URL
        ? new VictoriaMetricsWriter(config.VICTORIAMETRICS_URL)
        : unavailableWriter),
    counters: deps.telemetryCounters ?? new MemoryCounterStore(() => deps.clock.now().getTime()),
    series: deps.seriesLimiter ?? new MemorySeriesLimiter(),
  });
  // Dashboard por banco (E10-03): só pelo MetricsQueryService (escopo de tenant, E10-02).
  const metrics = new MetricsQueryService({
    pool: deps.pool,
    reader:
      deps.metricsReader ??
      (config.VICTORIAMETRICS_URL
        ? new VictoriaMetricsReader(config.VICTORIAMETRICS_URL)
        : unavailableReader),
    maxRangeMs: DASHBOARD_QUERY_MAX_RANGE_MS,
  });
  const dashboard = new InstanceDashboardService({ instances, metrics, clock: deps.clock });
  // Página do servidor (E09-25, T-121): agente conferido sob RLS, recurso pelo Entitlements.
  const hostDashboard = new HostDashboardService({
    agents,
    metrics,
    isEnabled: hostMetricsVisible,
    clock: deps.clock,
  });
  const findings = new FindingsService({ pool: deps.pool });
  // Painel global (E10-04): os mesmos números do painel do banco, banco a banco, mais os achados.
  const globalDashboard = new GlobalDashboardService({
    instances,
    dashboard,
    clock: deps.clock,
    findingsByInstance: (orgId) => findings.countsByInstance(orgId),
    findingsByServer: (orgId) => findings.countsByServer(orgId),
  });
  // Painel de gestão (T-132): 7 ou 30 dias, achados gravados e métricas com o mesmo escopo.
  const management = new ManagementService({
    instances,
    agents,
    metrics,
    clock: deps.clock,
    findings: (orgId, sinceMs) => findings.history(orgId, sinceMs),
    hostMetricsEnabled: hostMetricsVisible,
  });
  // Onboarding (E08): derivado de agentes, bancos, heartbeat e primeira coleta válida.
  const onboarding = new OnboardingService({ pool: deps.pool, agents });
  // Laudo técnico (D-06, T-114): mesmas métricas (fatias de 24 h) e os achados do banco.
  // Últimas coletas (E10-11): só pelo MetricsQueryService, banco e agente lidos sob RLS.
  const latestData = new LatestDataService({ instances, agents, metrics, clock: deps.clock });
  const reports = new TechnicalReportService({
    pool: deps.pool,
    instances,
    metrics,
    findings,
    clock: deps.clock,
  });
  // Resumo mensal (E10-33): só PostgreSQL; quem guarda as leituras e fecha o mês é o worker.
  const monthlySummary = new MonthlySummaryService({
    pool: deps.pool,
    findings,
    clock: deps.clock,
    emailAvailable: Boolean(config.SMTP_HOST),
  });
  // Painéis personalizáveis (E10-08); limites pelo EntitlementService (E10-10).
  const panels = new PanelsService({ pool: deps.pool, entitlements });
  // Avisos de problema (E14): só cadastra destinos; o envio é do worker.
  const alerts = new AlertDestinationsService({
    pool: deps.pool,
    clock: deps.clock,
    entitlements,
    emailAvailable: Boolean(config.SMTP_HOST),
    telegramBot: config.TELEGRAM_BOT_USERNAME,
    webhookCipher: config.ALERT_WEBHOOK_KEY ? webhookCipher(config.ALERT_WEBHOOK_KEY) : undefined,
  });
  const maintenance = new MaintenanceWindowsService({ pool: deps.pool });
  return {
    billing,
    entitlements,
    paymentProvider,
    alerts,
    maintenance,
    panels,
    agents,
    instances,
    ingestion,
    dashboard,
    findings,
    globalDashboard,
    management,
    onboarding,
    reports,
    monthlySummary,
    latestData,
    hostDashboard,
  };
}

/** Controllers da API (o gerador do OpenAPI lê os mesmos, T-116). */
export const API_CONTROLLERS: readonly Type[] = [
  HealthController,
  AuthController,
  MeController,
  OrgsRootController,
  ClosedOrgsController,
  OrgController,
  InvitationsController,
  AgentsController,
  AgentEnrollController,
  AgentGatewayController,
  AgentInstallerController,
  FindingsController,
  InstancesController,
  BlockingController,
  QueryTextsController,
  OrgOverviewController,
  ReportController,
  MonthlySummaryController,
  PanelsController,
  AlertsController,
  MaintenanceController,
  LatestDataController,
  BillingController,
  PublicPlansController,
  PaymentWebhookController,
];

@Module({})
export class AppModule {
  static forRoot(deps: AppDeps): DynamicModule {
    const gateway = agentGatewayServices(deps);
    return {
      module: AppModule,
      global: true,
      imports: deps.extraModules ?? [],
      controllers: [
        ...API_CONTROLLERS,
        ...(openApiEnabled(deps.config) ? [openApiController(API_CONTROLLERS, deps.config)] : []),
      ],
      providers: [
        { provide: CONFIG, useValue: deps.config },
        { provide: LOGGER, useValue: deps.logger },
        { provide: PG_POOL, useValue: deps.pool },
        { provide: REDIS, useValue: deps.redis },
        { provide: RATE_LIMIT_STORE, useValue: deps.rateLimitStore },
        { provide: CLOCK, useValue: deps.clock },
        {
          provide: AUTH_SERVICE,
          useValue:
            deps.authService ??
            new AuthService({
              pool: deps.pool,
              clock: deps.clock,
              logger: deps.logger,
              outbox: deps.emailOutbox,
              jwtSecret: deps.config.JWT_SECRET,
              appUrl: deps.config.APP_URL,
            }),
        },
        {
          provide: ORGS_SERVICE,
          useValue:
            deps.orgsService ??
            new OrganizationsService({
              pool: deps.pool,
              clock: deps.clock,
              logger: deps.logger,
              outbox: deps.emailOutbox,
              appUrl: deps.config.APP_URL,
              hooks: {
                ...(deps.config.BILLING_NEW_ORGS === 'trial'
                  ? {
                      created: (client, actor, meta) =>
                        gateway.billing.startTrial(client, actor, meta),
                    }
                  : {}),
                closing: (client, actor, meta) =>
                  gateway.billing.onOrganizationClosing(client, actor, meta),
              },
            }),
        },
        { provide: BILLING_SERVICE, useValue: gateway.billing },
        { provide: ENTITLEMENTS_SERVICE, useValue: gateway.entitlements },
        { provide: PAYMENT_PROVIDER, useValue: gateway.paymentProvider ?? null },
        { provide: AGENTS_SERVICE, useValue: gateway.agents },
        { provide: INSTANCES_SERVICE, useValue: gateway.instances },
        { provide: INGESTION_SERVICE, useValue: gateway.ingestion },
        { provide: BLOCKING_SERVICE, useValue: new BlockingService({ pool: deps.pool }) },
        {
          provide: QUERY_TEXTS_SERVICE,
          useValue: new QueryTextsService({ pool: deps.pool, clock: deps.clock }),
        },
        { provide: DASHBOARD_SERVICE, useValue: gateway.dashboard },
        { provide: FINDINGS_SERVICE, useValue: gateway.findings },
        { provide: GLOBAL_DASHBOARD_SERVICE, useValue: gateway.globalDashboard },
        { provide: MANAGEMENT_SERVICE, useValue: gateway.management },
        { provide: ONBOARDING_SERVICE, useValue: gateway.onboarding },
        { provide: REPORT_SERVICE, useValue: gateway.reports },
        { provide: MONTHLY_SUMMARY_SERVICE, useValue: gateway.monthlySummary },
        { provide: HOST_DASHBOARD_SERVICE, useValue: gateway.hostDashboard },
        { provide: ALERTS_SERVICE, useValue: gateway.alerts },
        { provide: MAINTENANCE_SERVICE, useValue: gateway.maintenance },
        { provide: PANELS_SERVICE, useValue: gateway.panels },
        { provide: LATEST_DATA_SERVICE, useValue: gateway.latestData },
        TenantGuard,
        // Ordem importa: limite de taxa → CSRF → autenticação.
        { provide: APP_GUARD, useClass: RateLimitGuard },
        { provide: APP_GUARD, useClass: CsrfGuard },
        { provide: APP_GUARD, useClass: AuthGuard },
      ],
      exports: [CONFIG, LOGGER, PG_POOL, REDIS, CLOCK, AUTH_SERVICE, ORGS_SERVICE],
    };
  }
}

export async function createApp(deps: AppDeps): Promise<NestExpressApplication> {
  assertInstallersPresent(deps.config);
  const app = await NestFactory.create<NestExpressApplication>(AppModule.forRoot(deps), {
    logger: false,
    abortOnError: false,
    // Sem os parsers padrão do Nest (JSON + urlencoded): só JSON é registrado, abaixo. Um
    // formulário HTML de outro site não consegue mandar JSON sem CORS.
    bodyParser: false,
  });
  const allowed = new Set(deps.config.CORS_ORIGINS);

  app.set('trust proxy', deps.config.TRUST_PROXY);
  app.disable('x-powered-by');
  app.use(requestContext(deps.config.TRUST_CF_CONNECTING_IP));
  app.use(accessLog(deps.logger));
  if (deps.httpMetrics) app.use(httpMetrics(deps.httpMetrics));
  app.use(helmet());
  // Origin/Sec-Fetch-Site e só JSON em métodos que alteram estado (exceto /agent/*).
  app.use(requestOriginGuard(allowed));
  // /agent/v1 e webhooks: corpo cru (Buffer), sem descompressão automática — a assinatura HMAC cobre os bytes
  // exatos que trafegaram (T-31). O parser JSON ignora o que já foi lido aqui.
  app.use(signedRawBody());
  // Mesmo parser e mesmo limite (100 KB, padrão do Express) que o Nest registrava por padrão.
  app.useBodyParser('json');
  app.use(cookieParser());
  app.enableCors({
    origin: (origin, cb) => cb(null, origin === undefined || allowed.has(origin)),
    credentials: true,
    methods: ['GET', 'POST', 'PATCH', 'DELETE'],
    allowedHeaders: ['Content-Type', 'X-CSRF-Token', 'X-Request-Id', 'Idempotency-Key'],
    exposedHeaders: ['X-Request-Id', 'Retry-After'],
    maxAge: 600,
  });
  app.useGlobalFilters(new ProblemFilter(deps.logger));
  await app.init();
  return app;
}
