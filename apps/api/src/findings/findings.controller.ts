import {
  type ListFindingsQuery,
  listFindingsQuerySchema,
  type UpdateFindingStatusRequest,
  updateFindingStatusRequestSchema,
} from '@advisor/contracts';
import type { FindingsService } from '@advisor/diagnostics';
import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Param,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import type { Request } from 'express';
import { requestMeta } from '../auth/auth.controller';
import { type AuthContext, CurrentAuth } from '../auth/guards';
import { ZodPipe } from '../http/zod.pipe';
import { Can, CurrentTenant, type TenantContextHttp, TenantGuard } from '../orgs/tenant.guard';
import { FINDINGS_SERVICE } from '../tokens';

/**
 * Achados de diagnóstico (Sprint 6, E11-11). Ler: quem tem leitura operacional; reconhecer,
 * suprimir ou reabrir: `findings.update`. Resolução nunca é manual (T-59): só com evidência.
 */
@Controller('api/v1/orgs/:orgId/findings')
@UseGuards(TenantGuard)
export class FindingsController {
  constructor(@Inject(FINDINGS_SERVICE) private readonly findings: FindingsService) {}

  @Get()
  @Can('org.read')
  list(
    @CurrentTenant() t: TenantContextHttp,
    @Query(new ZodPipe(listFindingsQuerySchema)) query: ListFindingsQuery,
  ) {
    return this.findings.list(t.orgId, query);
  }

  /** Números para a Visão geral (card "Achados abertos"). */
  @Get('counts')
  @Can('org.read')
  counts(@CurrentTenant() t: TenantContextHttp) {
    return this.findings.counts(t.orgId);
  }

  @Get(':findingId')
  @Can('org.read')
  get(@CurrentTenant() t: TenantContextHttp, @Param('findingId') findingId: string) {
    return this.findings.get(t.orgId, findingId);
  }

  @Post(':findingId/status')
  @HttpCode(200)
  @Can('findings.update')
  updateStatus(
    @CurrentAuth() auth: AuthContext,
    @CurrentTenant() t: TenantContextHttp,
    @Param('findingId') findingId: string,
    @Body(new ZodPipe(updateFindingStatusRequestSchema)) body: UpdateFindingStatusRequest,
    @Req() req: Request,
  ) {
    return this.findings.updateStatus(
      { orgId: t.orgId, userId: auth.userId },
      findingId,
      body,
      requestMeta(req),
    );
  }
}
