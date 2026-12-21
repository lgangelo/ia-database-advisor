import type { AgentsService, AuthenticatedAgent } from '@advisor/agents';
import { agentEnrollRequestSchema, agentHeartbeatRequestSchema } from '@advisor/contracts';
import type { IngestionService } from '@advisor/telemetry';
import { Controller, Get, HttpCode, Inject, Post, Req, Res, UseGuards } from '@nestjs/common';
import type { Request, Response } from 'express';
import { requestMeta } from '../auth/auth.controller';
import { Public, SkipCsrf } from '../auth/guards';
import { RateLimit } from '../http/rate-limit';
import { AGENTS_SERVICE, INGESTION_SERVICE } from '../tokens';
import { CurrentAgent, AgentAuthGuard } from './agent-auth.guard';
import { decodeAgentJson, parseAgentMessage } from './agent-body';

/** Limite por IP para todo o namespace do agente (vários agentes podem sair pelo mesmo NAT). */
const AGENT_RATE = { name: 'agent', limit: 600, windowSec: 60 };

/**
 * Namespace do agente (ADR-0004): sem cookie, sem CSRF; autenticação pela assinatura HMAC.
 * `@Public` só desliga a sessão de usuário — o `AgentAuthGuard` exige a assinatura.
 */
@Controller('agent/v1')
@Public()
@SkipCsrf()
export class AgentEnrollController {
  constructor(@Inject(AGENTS_SERVICE) private readonly agents: AgentsService) {}

  /** Único endpoint sem assinatura: troca o token de uso único pela credencial. */
  @Post('enroll')
  @HttpCode(201)
  @RateLimit({ name: 'agent-enroll', limit: 10, windowSec: 60 })
  async enroll(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const body = parseAgentMessage(agentEnrollRequestSchema, decodeAgentJson(req));
    res.setHeader('Cache-Control', 'no-store');
    return this.agents.enroll(body, requestMeta(req));
  }
}

@Controller('agent/v1')
@Public()
@SkipCsrf()
@UseGuards(AgentAuthGuard)
@RateLimit(AGENT_RATE)
export class AgentGatewayController {
  constructor(
    @Inject(AGENTS_SERVICE) private readonly agents: AgentsService,
    @Inject(INGESTION_SERVICE) private readonly ingestion: IngestionService,
  ) {}

  @Post('heartbeat')
  @HttpCode(200)
  heartbeat(@CurrentAgent() agent: AuthenticatedAgent, @Req() req: Request) {
    const body = parseAgentMessage(agentHeartbeatRequestSchema, decodeAgentJson(req));
    return this.agents.heartbeat(agent, body, requestMeta(req));
  }

  /** `ETag` = configVersion; `If-None-Match` igual → 304 sem corpo. */
  @Get('config')
  async config(
    @CurrentAgent() agent: AuthenticatedAgent,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const config = await this.agents.config(agent);
    const etag = `"${config.configVersion}"`;
    res.setHeader('ETag', etag);
    res.setHeader('Cache-Control', 'no-store');
    const ifNoneMatch = req.header('if-none-match');
    if (ifNoneMatch && (ifNoneMatch === etag || ifNoneMatch === config.configVersion)) {
      res.status(304);
      return undefined;
    }
    return config;
  }

  @Post('telemetry')
  @HttpCode(202)
  telemetry(@CurrentAgent() agent: AuthenticatedAgent, @Req() req: Request) {
    return this.ingestion.ingest(agent, decodeAgentJson(req));
  }
}
