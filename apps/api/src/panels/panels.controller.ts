import {
  type CreatePanelRequest,
  createPanelRequestSchema,
  type UpdatePanelRequest,
  updatePanelRequestSchema,
} from '@advisor/contracts';
import { can } from '@advisor/organizations';
import type { PanelActor, PanelsService } from '@advisor/panels';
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
import { PANELS_SERVICE } from '../tokens';

const actorOf = (auth: AuthContext, t: TenantContextHttp): PanelActor => ({
  orgId: t.orgId,
  userId: auth.userId,
  canShare: can(t.role, 'panels.share'),
});

/**
 * Painéis personalizáveis (E10-08). Qualquer membro que lê a organização tem os próprios painéis;
 * compartilhar exige `panels.share`; só o dono altera ou remove (RLS e serviço). Os dados dos
 * widgets não passam por aqui: vêm do painel global e do painel do banco.
 */
@Controller('api/v1/orgs/:orgId/panels')
@UseGuards(TenantGuard)
export class PanelsController {
  constructor(@Inject(PANELS_SERVICE) private readonly panels: PanelsService) {}

  @Get()
  @Can('org.read')
  list(@CurrentAuth() auth: AuthContext, @CurrentTenant() t: TenantContextHttp) {
    return this.panels.list(actorOf(auth, t));
  }

  @Post()
  @HttpCode(201)
  @Can('org.read')
  @RateLimit({ name: 'panels-write', limit: 120, windowSec: 60 })
  create(
    @CurrentAuth() auth: AuthContext,
    @CurrentTenant() t: TenantContextHttp,
    @Body(new ZodPipe(createPanelRequestSchema)) body: CreatePanelRequest,
    @Req() req: Request,
  ) {
    return this.panels.create(actorOf(auth, t), body, requestMeta(req));
  }

  @Get(':panelId')
  @Can('org.read')
  get(
    @CurrentAuth() auth: AuthContext,
    @CurrentTenant() t: TenantContextHttp,
    @Param('panelId') panelId: string,
  ) {
    return this.panels.get(actorOf(auth, t), panelId);
  }

  /** Salvar (nome, compartilhamento e/ou layout) com a revisão lida: 409 se outra aba salvou. */
  @Patch(':panelId')
  @Can('org.read')
  @RateLimit({ name: 'panels-write', limit: 120, windowSec: 60 })
  update(
    @CurrentAuth() auth: AuthContext,
    @CurrentTenant() t: TenantContextHttp,
    @Param('panelId') panelId: string,
    @Body(new ZodPipe(updatePanelRequestSchema)) body: UpdatePanelRequest,
    @Req() req: Request,
  ) {
    return this.panels.update(actorOf(auth, t), panelId, body, requestMeta(req));
  }

  @Delete(':panelId')
  @HttpCode(204)
  @Can('org.read')
  async remove(
    @CurrentAuth() auth: AuthContext,
    @CurrentTenant() t: TenantContextHttp,
    @Param('panelId') panelId: string,
    @Req() req: Request,
  ) {
    await this.panels.remove(actorOf(auth, t), panelId, requestMeta(req));
  }
}
