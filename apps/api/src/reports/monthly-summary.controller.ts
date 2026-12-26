import {
  type MonthlySummaryEmailRequest,
  monthlySummaryEmailRequestSchema,
  summaryMonthSchema,
} from '@advisor/contracts';
import type { MonthlySummaryService } from '@advisor/diagnostics';
import { Body, Controller, Get, Inject, Param, Patch, Req, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { requestMeta } from '../auth/auth.controller';
import { type AuthContext, CurrentAuth } from '../auth/guards';
import { RateLimit } from '../http/rate-limit';
import { ZodPipe } from '../http/zod.pipe';
import { Can, CurrentTenant, type TenantContextHttp, TenantGuard } from '../orgs/tenant.guard';
import { MONTHLY_SUMMARY_SERVICE } from '../tokens';

/**
 * Resumo mensal para gestores (T-169). Os mesmos dados das outras telas, então a mesma permissão de
 * leitura (`org.read`). O e-mail é preferência de quem pede: ninguém liga o de outra pessoa.
 */
@Controller('api/v1/orgs/:orgId/monthly-summary')
@UseGuards(TenantGuard)
export class MonthlySummaryController {
  constructor(@Inject(MONTHLY_SUMMARY_SERVICE) private readonly summaries: MonthlySummaryService) {}

  @Get()
  @Can('org.read')
  list(@CurrentAuth() auth: AuthContext, @CurrentTenant() t: TenantContextHttp) {
    return this.summaries.list({ orgId: t.orgId, userId: auth.userId });
  }

  @Patch('email')
  @Can('org.read')
  @RateLimit({ name: 'monthly-summary-email', limit: 30, windowSec: 60 })
  email(
    @CurrentAuth() auth: AuthContext,
    @CurrentTenant() t: TenantContextHttp,
    @Body(new ZodPipe(monthlySummaryEmailRequestSchema)) body: MonthlySummaryEmailRequest,
    @Req() req: Request,
  ) {
    return this.summaries.setEmail(
      { orgId: t.orgId, userId: auth.userId },
      body.enabled,
      requestMeta(req),
    );
  }

  @Get(':month')
  @Can('org.read')
  @RateLimit({ name: 'monthly-summary', limit: 60, windowSec: 60 })
  get(
    @CurrentTenant() t: TenantContextHttp,
    @Param('month', new ZodPipe(summaryMonthSchema)) month: string,
  ) {
    return this.summaries.get(t.orgId, month);
  }
}
