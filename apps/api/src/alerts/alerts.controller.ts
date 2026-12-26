import {
  type CreateAlertDestinationRequest,
  createAlertDestinationRequestSchema,
  type UpdateAlertDestinationRequest,
  updateAlertDestinationRequestSchema,
} from '@advisor/contracts';
import type { AlertActor, AlertDestinationsService } from '@advisor/notifications';
import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  Param,
  Patch,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import type { Request } from 'express';
import { requestMeta } from '../auth/auth.controller';
import { type AuthContext, CurrentAuth } from '../auth/guards';
import { RateLimit } from '../http/rate-limit';
import { ZodPipe } from '../http/zod.pipe';
import { Can, CurrentTenant, type TenantContextHttp, TenantGuard } from '../orgs/tenant.guard';
import { ALERTS_SERVICE } from '../tokens';

export const actorOf = (auth: AuthContext, t: TenantContextHttp): AlertActor => ({
  orgId: t.orgId,
  userId: auth.userId,
});

/** Destinos de alerta (E14, T-127): quem lê a organização vê; só `alerts.manage` altera. */
@Controller('api/v1/orgs/:orgId/alerts')
@UseGuards(TenantGuard)
export class AlertsController {
  constructor(@Inject(ALERTS_SERVICE) private readonly alerts: AlertDestinationsService) {}

  @Get()
  @Can('org.read')
  list(@CurrentAuth() auth: AuthContext, @CurrentTenant() t: TenantContextHttp) {
    return this.alerts.list(actorOf(auth, t));
  }

  @Post()
  @HttpCode(201)
  @Can('alerts.manage')
  @RateLimit({ name: 'alerts-write', limit: 60, windowSec: 60 })
  create(
    @CurrentAuth() auth: AuthContext,
    @CurrentTenant() t: TenantContextHttp,
    @Body(new ZodPipe(createAlertDestinationRequestSchema)) body: CreateAlertDestinationRequest,
    @Req() req: Request,
  ) {
    return this.alerts.create(actorOf(auth, t), body, requestMeta(req));
  }

  @Patch(':destinationId')
  @Can('alerts.manage')
  @RateLimit({ name: 'alerts-write', limit: 60, windowSec: 60 })
  update(
    @CurrentAuth() auth: AuthContext,
    @CurrentTenant() t: TenantContextHttp,
    @Param('destinationId') id: string,
    @Body(new ZodPipe(updateAlertDestinationRequestSchema)) body: UpdateAlertDestinationRequest,
    @Req() req: Request,
  ) {
    return this.alerts.update(actorOf(auth, t), id, body, requestMeta(req));
  }

  @Delete(':destinationId')
  @HttpCode(204)
  @Can('alerts.manage')
  async remove(
    @CurrentAuth() auth: AuthContext,
    @CurrentTenant() t: TenantContextHttp,
    @Param('destinationId') id: string,
    @Req() req: Request,
  ) {
    await this.alerts.remove(actorOf(auth, t), id, requestMeta(req));
  }

  @Post(':destinationId/link')
  @HttpCode(200)
  @Can('alerts.manage')
  @RateLimit({ name: 'alerts-write', limit: 60, windowSec: 60 })
  link(
    @CurrentAuth() auth: AuthContext,
    @CurrentTenant() t: TenantContextHttp,
    @Param('destinationId') id: string,
    @Req() req: Request,
  ) {
    return this.alerts.renewLink(actorOf(auth, t), id, requestMeta(req));
  }

  /** Limite baixo: o teste manda mensagem de verdade. */
  @Post(':destinationId/test')
  @HttpCode(202)
  @Can('alerts.manage')
  @RateLimit({ name: 'alerts-test', limit: 5, windowSec: 60 })
  async test(
    @CurrentAuth() auth: AuthContext,
    @CurrentTenant() t: TenantContextHttp,
    @Param('destinationId') id: string,
  ) {
    await this.alerts.test(actorOf(auth, t), id);
    return { queued: true };
  }
}
