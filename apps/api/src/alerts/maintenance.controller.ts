import {
  type SaveMaintenanceWindowRequest,
  saveMaintenanceWindowRequestSchema,
} from '@advisor/contracts';
import type { MaintenanceWindowsService } from '@advisor/notifications';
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
import { MAINTENANCE_SERVICE } from '../tokens';
import { actorOf } from './alerts.controller';

/** Janelas de manutenção (E10-28, T-158): quem lê a organização vê; só `alerts.manage` altera. */
@Controller('api/v1/orgs/:orgId/maintenance-windows')
@UseGuards(TenantGuard)
export class MaintenanceController {
  constructor(@Inject(MAINTENANCE_SERVICE) private readonly windows: MaintenanceWindowsService) {}

  @Get()
  @Can('org.read')
  list(@CurrentAuth() auth: AuthContext, @CurrentTenant() t: TenantContextHttp) {
    return this.windows.list(actorOf(auth, t));
  }

  @Post()
  @HttpCode(201)
  @Can('alerts.manage')
  @RateLimit({ name: 'maintenance-write', limit: 60, windowSec: 60 })
  create(
    @CurrentAuth() auth: AuthContext,
    @CurrentTenant() t: TenantContextHttp,
    @Body(new ZodPipe(saveMaintenanceWindowRequestSchema)) body: SaveMaintenanceWindowRequest,
    @Req() req: Request,
  ) {
    return this.windows.create(actorOf(auth, t), body, requestMeta(req));
  }

  @Patch(':windowId')
  @Can('alerts.manage')
  @RateLimit({ name: 'maintenance-write', limit: 60, windowSec: 60 })
  update(
    @CurrentAuth() auth: AuthContext,
    @CurrentTenant() t: TenantContextHttp,
    @Param('windowId') id: string,
    @Body(new ZodPipe(saveMaintenanceWindowRequestSchema)) body: SaveMaintenanceWindowRequest,
    @Req() req: Request,
  ) {
    return this.windows.update(actorOf(auth, t), id, body, requestMeta(req));
  }

  @Delete(':windowId')
  @HttpCode(204)
  @Can('alerts.manage')
  async remove(
    @CurrentAuth() auth: AuthContext,
    @CurrentTenant() t: TenantContextHttp,
    @Param('windowId') id: string,
    @Req() req: Request,
  ) {
    await this.windows.remove(actorOf(auth, t), id, requestMeta(req));
  }
}
