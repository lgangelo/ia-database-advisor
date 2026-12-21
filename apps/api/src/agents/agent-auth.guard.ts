import type { AgentsService, AuthenticatedAgent } from '@advisor/agents';
import {
  AGENT_NONCE_HEADER,
  AGENT_TIMESTAMP_HEADER,
  parseAgentAuthorization,
} from '@advisor/contracts';
import {
  type CanActivate,
  createParamDecorator,
  type ExecutionContext,
  Inject,
  Injectable,
} from '@nestjs/common';
import type { Request } from 'express';
import { AGENTS_SERVICE } from '../tokens';
import { agentRawBody } from './agent-body';

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      agent?: AuthenticatedAgent;
    }
  }
}

/**
 * Autenticação das rotas `/agent/v1` (menos o enroll): assinatura ADV1-HMAC-SHA256 sobre o
 * método, o alvo como chegou (`originalUrl`), timestamp, nonce e o hash dos bytes do corpo.
 * A organização e o agente vêm daqui, nunca do corpo (ARCHITECTURE I-05).
 */
@Injectable()
export class AgentAuthGuard implements CanActivate {
  constructor(
    @Inject(AGENTS_SERVICE) private readonly agents: Pick<AgentsService, 'authenticate'>,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest<Request>();
    req.agent = await this.agents.authenticate({
      authorization: parseAgentAuthorization(req.header('authorization')),
      method: req.method,
      target: req.originalUrl,
      timestamp: req.header(AGENT_TIMESTAMP_HEADER),
      nonce: req.header(AGENT_NONCE_HEADER),
      body: agentRawBody(req),
    });
    return true;
  }
}

export const CurrentAgent = createParamDecorator(
  (_: unknown, ctx: ExecutionContext): AuthenticatedAgent => {
    const agent = ctx.switchToHttp().getRequest<Request>().agent;
    if (!agent) throw new Error('CurrentAgent usado fora de rota com AgentAuthGuard');
    return agent;
  },
);
