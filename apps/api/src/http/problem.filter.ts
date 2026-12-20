import { ErrorCodes, type Problem } from '@advisor/contracts';
import { AppError, httpStatusForKind, type Logger } from '@advisor/core';
import { type ArgumentsHost, Catch, type ExceptionFilter, HttpException } from '@nestjs/common';
import type { Request, Response } from 'express';
import { ZodError } from 'zod';

const TITLES: Record<number, string> = {
  400: 'Requisição inválida',
  401: 'Não autenticado',
  403: 'Acesso negado',
  404: 'Não encontrado',
  409: 'Conflito',
  429: 'Muitas requisições',
  500: 'Erro interno',
  503: 'Serviço indisponível',
};

function problem(status: number, code: string, detail?: string, extra?: Partial<Problem>): Problem {
  return {
    type: `https://docs.advisor/errors/${code.toLowerCase()}`,
    title: TITLES[status] ?? 'Erro',
    status,
    code,
    ...(detail ? { detail } : {}),
    ...extra,
  };
}

/** Converte qualquer erro em application/problem+json (RFC 9457), sem vazar detalhes internos. */
@Catch()
export class ProblemFilter implements ExceptionFilter {
  constructor(private readonly logger: Logger) {}

  catch(err: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const req = ctx.getRequest<Request>();
    const res = ctx.getResponse<Response>();
    let body: Problem;

    if (err instanceof AppError) {
      body = problem(httpStatusForKind[err.kind], err.code, err.message);
      if (err.kind === 'rate_limited' && typeof err.details?.retryAfterSec === 'number') {
        res.setHeader('Retry-After', String(err.details.retryAfterSec));
      }
    } else if (err instanceof ZodError) {
      body = problem(400, ErrorCodes.VALIDATION_FAILED, 'Dados inválidos.', {
        errors: err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      });
    } else if (err instanceof HttpException) {
      const status = err.getStatus();
      body = problem(
        status,
        status === 404 ? ErrorCodes.NOT_FOUND : `HTTP_${status}`,
        status < 500 ? err.message : undefined,
      );
    } else {
      body = problem(500, ErrorCodes.INTERNAL);
    }

    if (body.status >= 500) {
      this.logger.error({ err, requestId: req.requestId, path: req.path }, 'erro não tratado');
    }
    body.requestId = req.requestId;
    res.status(body.status).type('application/problem+json').json(body);
  }
}
