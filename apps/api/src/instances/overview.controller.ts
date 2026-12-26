import {
  type GlobalDashboardQuery,
  globalDashboardQuerySchema,
  type ManagementQuery,
  managementQuerySchema,
} from '@advisor/contracts';
import type { OnboardingService } from '@advisor/onboarding';
import type { GlobalDashboardService, ManagementService } from '@advisor/telemetry';
import { Controller, Get, Inject, Query, UseGuards } from '@nestjs/common';
import { RateLimit } from '../http/rate-limit';
import { ZodPipe } from '../http/zod.pipe';
import { Can, CurrentTenant, type TenantContextHttp, TenantGuard } from '../orgs/tenant.guard';
import { GLOBAL_DASHBOARD_SERVICE, MANAGEMENT_SERVICE, ONBOARDING_SERVICE } from '../tokens';

/**
 * Visão da organização inteira: onboarding derivado do estado real (E08-01, E08-04, E08-05) e
 * painel global de todos os bancos (E10-04). Leitura operacional (`org.read`); métricas só pelo
 * MetricsQueryService com o escopo da organização da URL.
 */
@Controller('api/v1/orgs/:orgId')
@UseGuards(TenantGuard)
export class OrgOverviewController {
  constructor(
    @Inject(ONBOARDING_SERVICE) private readonly onboarding: OnboardingService,
    @Inject(GLOBAL_DASHBOARD_SERVICE) private readonly global: GlobalDashboardService,
    @Inject(MANAGEMENT_SERVICE) private readonly management: ManagementService,
  ) {}

  @Get('onboarding')
  @Can('org.read')
  onboardingOf(@CurrentTenant() t: TenantContextHttp) {
    return this.onboarding.get(t.orgId);
  }

  /** Consulta o VictoriaMetrics banco a banco: mesmo limite por IP do painel do banco. */
  @Get('dashboard')
  @Can('org.read')
  @RateLimit({ name: 'dashboard', limit: 60, windowSec: 60 })
  dashboard(
    @CurrentTenant() t: TenantContextHttp,
    @Query(new ZodPipe(globalDashboardQuerySchema)) query: GlobalDashboardQuery,
  ) {
    return this.global.get(t.orgId, query.range, {
      instanceId: query.instanceId,
      environment: query.environment,
    });
  }

  /** Painel de gestão (T-132): lê a organização inteira; limite próprio, com cache de 1 minuto. */
  @Get('management')
  @Can('org.read')
  @RateLimit({ name: 'management', limit: 30, windowSec: 60 })
  managementOf(
    @CurrentTenant() t: TenantContextHttp,
    @Query(new ZodPipe(managementQuerySchema)) query: ManagementQuery,
  ) {
    return this.management.get(t.orgId, query.period, {
      instanceId: query.instanceId,
      environment: query.environment,
    });
  }
}
