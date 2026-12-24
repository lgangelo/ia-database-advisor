import {
  type InstanceDashboardQuery,
  instanceDashboardQuerySchema,
  type UpdateInstanceRequest,
  updateInstanceRequestSchema,
} from '@advisor/contracts';
import type { InstancesService } from '@advisor/instances';
import type { InstanceDashboardService } from '@advisor/telemetry';
import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  Param,
  Patch,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import type { Request } from 'express';
import { requestMeta } from '../auth/auth.controller';
import { type AuthContext, CurrentAuth } from '../auth/guards';
import { RateLimit } from '../http/rate-limit';
import { ZodPipe } from '../http/zod.pipe';
import { Can, CurrentTenant, type TenantContextHttp, TenantGuard } from '../orgs/tenant.guard';
import { DASHBOARD_SERVICE, INSTANCES_SERVICE } from '../tokens';

/**
 * Bancos monitorados da organização e o dashboard de cada um (E10-03, E10-06). Leitura
 * operacional (`org.read`). As métricas vêm só do MetricsQueryService, com escopo de tenant;
 * banco de outra organização → 404 antes de qualquer leitura no VictoriaMetrics.
 */
@Controller('api/v1/orgs/:orgId/instances')
@UseGuards(TenantGuard)
export class InstancesController {
  constructor(
    @Inject(INSTANCES_SERVICE) private readonly instances: InstancesService,
    @Inject(DASHBOARD_SERVICE) private readonly dashboard: InstanceDashboardService,
  ) {}

  @Get()
  @Can('org.read')
  async list(@CurrentTenant() t: TenantContextHttp) {
    return { items: await this.instances.listForOrg(t.orgId) };
  }

  @Get(':instanceId')
  @Can('org.read')
  get(@CurrentTenant() t: TenantContextHttp, @Param('instanceId') instanceId: string) {
    return this.instances.get(t.orgId, instanceId);
  }

  /** Edita nome, ambiente, intervalo e (antes da primeira coleta) a engine. Auditado. */
  @Patch(':instanceId')
  @Can('instances.manage')
  update(
    @CurrentAuth() auth: AuthContext,
    @CurrentTenant() t: TenantContextHttp,
    @Param('instanceId') instanceId: string,
    @Body(new ZodPipe(updateInstanceRequestSchema)) body: UpdateInstanceRequest,
    @Req() req: Request,
  ) {
    return this.instances.update(
      { orgId: t.orgId, userId: auth.userId },
      instanceId,
      body,
      requestMeta(req),
    );
  }

  /** Remove (deleted_at) e audita; séries já gravadas no VictoriaMetrics ficam. */
  @Delete(':instanceId')
  @HttpCode(204)
  @Can('instances.manage')
  async remove(
    @CurrentAuth() auth: AuthContext,
    @CurrentTenant() t: TenantContextHttp,
    @Param('instanceId') instanceId: string,
    @Req() req: Request,
  ) {
    await this.instances.remove(
      { orgId: t.orgId, userId: auth.userId },
      instanceId,
      requestMeta(req),
    );
  }

  /** Cada abertura lê até 24 h de amostras cruas: limite por IP contra recarga em laço. */
  @Get(':instanceId/dashboard')
  @Can('org.read')
  @RateLimit({ name: 'dashboard', limit: 60, windowSec: 60 })
  dashboardOf(
    @CurrentTenant() t: TenantContextHttp,
    @Param('instanceId') instanceId: string,
    @Query(new ZodPipe(instanceDashboardQuerySchema)) query: InstanceDashboardQuery,
  ) {
    return this.dashboard.get(t.orgId, instanceId, query.range);
  }
}
