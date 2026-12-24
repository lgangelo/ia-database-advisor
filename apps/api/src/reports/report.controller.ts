import { type TechnicalReportQuery, technicalReportQuerySchema } from '@advisor/contracts';
import type { TechnicalReportService } from '@advisor/diagnostics';
import { Controller, Get, Inject, Param, Query, Req, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { requestMeta } from '../auth/auth.controller';
import { type AuthContext, CurrentAuth } from '../auth/guards';
import { RateLimit } from '../http/rate-limit';
import { ZodPipe } from '../http/zod.pipe';
import { Can, CurrentTenant, type TenantContextHttp, TenantGuard } from '../orgs/tenant.guard';
import { REPORT_SERVICE } from '../tokens';

/**
 * Laudo técnico de um banco (D-06, T-114). Leitura operacional (`org.read`): quem vê o painel
 * do banco pode gerar o laudo. Banco de outra organização → 404 antes de qualquer leitura;
 * cada laudo gerado é auditado (`report.generated`).
 */
@Controller('api/v1/orgs/:orgId/instances/:instanceId/report')
@UseGuards(TenantGuard)
export class ReportController {
  constructor(@Inject(REPORT_SERVICE) private readonly reports: TechnicalReportService) {}

  /** Até 30 leituras de 24 h no VictoriaMetrics por laudo: limite por IP mais baixo que o painel. */
  @Get()
  @Can('org.read')
  @RateLimit({ name: 'report', limit: 10, windowSec: 60 })
  generate(
    @CurrentAuth() auth: AuthContext,
    @CurrentTenant() t: TenantContextHttp,
    @Param('instanceId') instanceId: string,
    @Query(new ZodPipe(technicalReportQuerySchema)) query: TechnicalReportQuery,
    @Req() req: Request,
  ) {
    return this.reports.generate(
      { orgId: t.orgId, userId: auth.userId },
      instanceId,
      query.range,
      requestMeta(req),
    );
  }
}
