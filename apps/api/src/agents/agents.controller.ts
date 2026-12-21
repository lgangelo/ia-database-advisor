import type { AgentsService } from '@advisor/agents';
import {
  type CreateAgentRequest,
  createAgentRequestSchema,
  type CreateInstanceRequest,
  createInstanceRequestSchema,
} from '@advisor/contracts';
import type { InstancesService } from '@advisor/instances';
import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Param,
  Post,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { requestMeta } from '../auth/auth.controller';
import { type AuthContext, CurrentAuth } from '../auth/guards';
import { RateLimit } from '../http/rate-limit';
import { ZodPipe } from '../http/zod.pipe';
import { Can, CurrentTenant, type TenantContextHttp, TenantGuard } from '../orgs/tenant.guard';
import { AGENTS_SERVICE, INSTANCES_SERVICE } from '../tokens';

const actorOf = (auth: AuthContext, t: TenantContextHttp) => ({
  orgId: t.orgId,
  userId: auth.userId,
});

/**
 * Servidores e agentes no app (E09-02, E09-18). Ver: qualquer membro com leitura operacional;
 * cadastrar, gerar comando, revogar e cadastrar banco: quem gerencia instâncias e agentes.
 */
@Controller('api/v1/orgs/:orgId/agents')
@UseGuards(TenantGuard)
export class AgentsController {
  constructor(
    @Inject(AGENTS_SERVICE) private readonly agents: AgentsService,
    @Inject(INSTANCES_SERVICE) private readonly instances: InstancesService,
  ) {}

  @Get()
  @Can('org.read')
  async list(@CurrentTenant() t: TenantContextHttp) {
    return { items: await this.agents.list(t.orgId) };
  }

  @Post()
  @HttpCode(201)
  @Can('instances.manage')
  @RateLimit({ name: 'agents-create', limit: 30, windowSec: 3600 })
  create(
    @CurrentAuth() auth: AuthContext,
    @CurrentTenant() t: TenantContextHttp,
    @Body(new ZodPipe(createAgentRequestSchema)) body: CreateAgentRequest,
    @Req() req: Request,
  ) {
    return this.agents.create(actorOf(auth, t), body, requestMeta(req));
  }

  @Get(':agentId')
  @Can('org.read')
  get(@CurrentTenant() t: TenantContextHttp, @Param('agentId') agentId: string) {
    return this.agents.get(t.orgId, agentId);
  }

  /** Comando de instalação com token de uso único; revoga o anterior. O token só aparece aqui. */
  @Post(':agentId/enrollments')
  @HttpCode(201)
  @Can('instances.manage')
  @RateLimit({ name: 'agents-enrollment', limit: 30, windowSec: 3600 })
  issueEnrollment(
    @CurrentAuth() auth: AuthContext,
    @CurrentTenant() t: TenantContextHttp,
    @Param('agentId') agentId: string,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    res.setHeader('Cache-Control', 'no-store');
    return this.agents.issueEnrollment(actorOf(auth, t), agentId, requestMeta(req));
  }

  @Post(':agentId/revoke')
  @HttpCode(200)
  @Can('instances.manage')
  revoke(
    @CurrentAuth() auth: AuthContext,
    @CurrentTenant() t: TenantContextHttp,
    @Param('agentId') agentId: string,
    @Req() req: Request,
  ) {
    return this.agents.revoke(actorOf(auth, t), agentId, requestMeta(req));
  }

  @Get(':agentId/instances')
  @Can('org.read')
  async listInstances(@CurrentTenant() t: TenantContextHttp, @Param('agentId') agentId: string) {
    await this.agents.get(t.orgId, agentId);
    return { items: await this.instances.listForAgent(t.orgId, agentId) };
  }

  /** Cadastro mínimo de banco (sem credencial). O fluxo completo é da Sprint 5 (E09-22). */
  @Post(':agentId/instances')
  @HttpCode(201)
  @Can('instances.manage')
  async createInstance(
    @CurrentAuth() auth: AuthContext,
    @CurrentTenant() t: TenantContextHttp,
    @Param('agentId') agentId: string,
    @Body(new ZodPipe(createInstanceRequestSchema)) body: CreateInstanceRequest,
    @Req() req: Request,
  ) {
    await this.agents.assertActive(t.orgId, agentId);
    return this.instances.create(actorOf(auth, t), agentId, body, requestMeta(req));
  }
}
