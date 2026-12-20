import { randomUUID } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';

const REQUEST_ID_RE = /^[A-Za-z0-9._-]{8,64}$/;

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      requestId: string;
      clientIp: string;
    }
  }
}

/**
 * Atribui um requestId (aceita o do proxy se tiver formato seguro) e resolve o IP real do cliente.
 * CF-Connecting-IP só é usado quando habilitado E a requisição chegou por um proxy confiável.
 */
export function requestContext(trustCfHeader: boolean) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const incoming = req.header('x-request-id');
    req.requestId = incoming && REQUEST_ID_RE.test(incoming) ? incoming : randomUUID();
    res.setHeader('X-Request-Id', req.requestId);

    const cf = req.header('cf-connecting-ip');
    const viaTrustedProxy = req.ips.length > 0 || req.ip !== req.socket.remoteAddress;
    req.clientIp = trustCfHeader && cf && viaTrustedProxy ? cf : (req.ip ?? 'unknown');
    next();
  };
}
