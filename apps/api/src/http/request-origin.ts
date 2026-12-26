import { ErrorCodes } from '@advisor/contracts';
import { AppError } from '@advisor/core';
import type { NextFunction, Request, Response } from 'express';
import { WEBHOOK_PREFIX } from '../agents/raw-body';

const STATE_CHANGING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/** Agente e webhook de pagamento: sem navegador nem cookie, autenticados pela assinatura do corpo. */
function isSignedRoute(req: Request): boolean {
  return req.url.startsWith('/agent/') || req.url.startsWith(WEBHOOK_PREFIX);
}

/** Origem desta própria requisição (protocolo segundo o proxy confiável + Host). */
function ownOrigin(req: Request): string | undefined {
  const host = req.get('host');
  return host ? `${req.protocol}://${host}` : undefined;
}

/** Tem corpo de fato? (`Content-Length: 0` sem corpo, como um POST de logout, não conta.) */
function hasBody(req: Request): boolean {
  if (req.headers['transfer-encoding'] !== undefined) return true;
  const len = Number(req.headers['content-length']);
  return Number.isFinite(len) && len > 0;
}

/**
 * Proteções contra requisições forjadas por outro site, em todo método que altera estado (inclusive
 * nas rotas `@SkipCsrf`, como o login: sem isso, um formulário de outro site logaria a vítima
 * na conta do atacante). Não vale para `/agent/*` nem para
 * `/api/v1/webhooks/*`, que não vêm de navegador.
 *
 * 1. `Origin` presente e diferente da própria origem e de `CORS_ORIGINS` → 403.
 * 2. `Sec-Fetch-Site: cross-site` sem uma origem permitida → 403.
 * 3. Corpo que não seja JSON → 415. Formulários HTML só mandam urlencoded, multipart ou
 *    text/plain; o parser de urlencoded nem está ligado (ver `createApp`).
 */
export function requestOriginGuard(allowedOrigins: ReadonlySet<string>) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    if (!STATE_CHANGING.has(req.method) || isSignedRoute(req)) return next();

    const origin = req.get('origin');
    const allowed =
      origin !== undefined && (allowedOrigins.has(origin) || origin === ownOrigin(req));
    if (origin !== undefined && !allowed) {
      return next(
        new AppError('forbidden', ErrorCodes.CSRF_INVALID, 'Origem da requisição não permitida.'),
      );
    }
    if (req.get('sec-fetch-site') === 'cross-site' && !allowed) {
      return next(
        new AppError('forbidden', ErrorCodes.CSRF_INVALID, 'Requisição de outro site recusada.'),
      );
    }
    if (hasBody(req) && !req.is('application/json')) {
      return next(
        new AppError(
          'unsupported_media_type',
          ErrorCodes.UNSUPPORTED_MEDIA_TYPE,
          'A API só aceita corpo em JSON (Content-Type: application/json).',
        ),
      );
    }
    next();
  };
}
