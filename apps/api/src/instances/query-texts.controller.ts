import { type QueryTextsQuery, queryTextsQuerySchema } from '@advisor/contracts';
import type { QueryTextsService } from '@advisor/instances';
import {
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  Param,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import type { Request } from 'express';
import { requestMeta } from '../auth/auth.controller';
import { type AuthContext, CurrentAuth } from '../auth/guards';
import { ZodPipe } from '../http/zod.pipe';
import { Can, CurrentTenant, type TenantContextHttp, TenantGuard } from '../orgs/tenant.guard';
import { QUERY_TEXTS_SERVICE } from '../tokens';

/**
 * Texto das consultas (D-25, T-176): situação, leitura e desligar. Não existe rota que ligue; isso
 * só acontece pelo comando do agente, no servidor do cliente.
 */
@Controller('api/v1/orgs/:orgId/instances/:instanceId/query-texts')
@UseGuards(TenantGuard)
export class QueryTextsController {
  constructor(@Inject(QUERY_TEXTS_SERVICE) private readonly texts: QueryTextsService) {}

  @Get()
  @Can('org.read')
  get(
    @CurrentTenant() t: TenantContextHttp,
    @Param('instanceId') instanceId: string,
    @Query(new ZodPipe(queryTextsQuerySchema)) query: QueryTextsQuery,
  ) {
    return this.texts.get(t.orgId, instanceId, query.ids);
  }

  /** Desliga e apaga os textos guardados. Dono e administrador; auditado. */
  @Delete()
  @HttpCode(204)
  @Can('query_text.manage')
  async disable(
    @CurrentAuth() auth: AuthContext,
    @CurrentTenant() t: TenantContextHttp,
    @Param('instanceId') instanceId: string,
    @Req() req: Request,
  ) {
    await this.texts.disable({ orgId: t.orgId, userId: auth.userId }, instanceId, requestMeta(req));
  }
}
