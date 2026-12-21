import { AGENT_LIMITS, ErrorCodes } from '@advisor/contracts';
import { AppError } from '@advisor/core';
import type { NextFunction, Request, Response } from 'express';

/**
 * Lê o corpo de `/agent/*` como Buffer, sem descomprimir e sem interpretar: a assinatura HMAC
 * cobre os bytes exatos que trafegaram (T-31) e o gzip é aberto depois, com teto próprio
 * (`agent-body.ts`). O body-parser do Express não serve aqui: com `inflate: false` ele recusa
 * qualquer `Content-Encoding` (415). Marca `_body` para o parser JSON padrão pular a requisição.
 */
export function agentRawBody(limit: number = AGENT_LIMITS.maxBodyBytes) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    if (!req.url.startsWith('/agent/')) return next();
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;
    let overflow = false;
    const finish = (err?: unknown) => {
      if (done) return;
      done = true;
      if (err) return next(err);
      (req as Request & { _body?: boolean }).body = Buffer.concat(chunks);
      (req as Request & { _body?: boolean })._body = true;
      next();
    };
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      // Acima do limite: descarta o resto e responde 413 no fim (responder no meio do envio
      // derruba a conexão do cliente). Muito acima: corta a conexão.
      if (size > limit) {
        overflow = true;
        chunks.length = 0;
        if (size > DRAIN_CAP_BYTES) req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => finish(overflow ? tooLarge() : undefined));
    req.on('error', (err) => finish(err));
  };
}

const DRAIN_CAP_BYTES = 16 * 1024 * 1024;

function tooLarge(): AppError {
  return new AppError('too_large', ErrorCodes.PAYLOAD_TOO_LARGE, 'Corpo maior que o permitido.');
}
