import type { BlockingService } from '@advisor/telemetry';
import { Controller, Get, Inject, Param, UseGuards } from '@nestjs/common';
import { Can, CurrentTenant, type TenantContextHttp, TenantGuard } from '../orgs/tenant.guard';
import { BLOCKING_SERVICE } from '../tokens';

/** Quem causa o bloqueio (E10-14, T-123): a última foto do banco. Leitura operacional. */
@Controller('api/v1/orgs/:orgId/instances/:instanceId/blocking')
@UseGuards(TenantGuard)
export class BlockingController {
  constructor(@Inject(BLOCKING_SERVICE) private readonly blocking: BlockingService) {}

  @Get()
  @Can('org.read')
  latest(@CurrentTenant() t: TenantContextHttp, @Param('instanceId') instanceId: string) {
    return this.blocking.latest(t.orgId, instanceId);
  }
}
