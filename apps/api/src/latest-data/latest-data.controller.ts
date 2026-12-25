import {
  type LatestDataHistoryQuery,
  latestDataHistoryQuerySchema,
  type LatestDataQuery,
  latestDataQuerySchema,
} from '@advisor/contracts';
import type { LatestDataService } from '@advisor/telemetry';
import { Controller, Get, Inject, Query, UseGuards } from '@nestjs/common';
import { RateLimit } from '../http/rate-limit';
import { ZodPipe } from '../http/zod.pipe';
import { Can, CurrentTenant, type TenantContextHttp, TenantGuard } from '../orgs/tenant.guard';
import { LATEST_DATA_SERVICE } from '../tokens';

/**
 * Últimas coletas (E10-11, D-22, T-120). Leitura operacional (`org.read`). O alvo (`targetId`)
 * é lido sob RLS antes de qualquer consulta ao VictoriaMetrics: de outra organização → 404.
 * Custo limitado: uma consulta por chamada, janela curta (último valor) ou até 24 h (histórico
 * de uma série), e limite por IP mais baixo que o padrão.
 */
@Controller('api/v1/orgs/:orgId/latest-data')
@UseGuards(TenantGuard)
export class LatestDataController {
  constructor(@Inject(LATEST_DATA_SERVICE) private readonly latest: LatestDataService) {}

  @Get()
  @Can('org.read')
  @RateLimit({ name: 'latest-data', limit: 30, windowSec: 60 })
  list(
    @CurrentTenant() t: TenantContextHttp,
    @Query(new ZodPipe(latestDataQuerySchema)) query: LatestDataQuery,
  ) {
    return this.latest.list(t.orgId, query);
  }

  @Get('history')
  @Can('org.read')
  @RateLimit({ name: 'latest-data-history', limit: 30, windowSec: 60 })
  history(
    @CurrentTenant() t: TenantContextHttp,
    @Query(new ZodPipe(latestDataHistoryQuerySchema)) query: LatestDataHistoryQuery,
  ) {
    return this.latest.history(t.orgId, query);
  }
}
