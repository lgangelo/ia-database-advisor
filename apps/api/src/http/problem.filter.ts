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
  413: 'Corpo grande demais',
  415: 'Tipo de conteúdo não aceito',
  422: 'Conteúdo recusado',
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

/** SQLSTATE de deadlock e de falha de serialização: a transação foi desfeita e pode ser repetida. */
const RETRYABLE_PG_CODES = new Set(['40P01', '40001']);

function isRetryablePgError(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' && RETRYABLE_PG_CODES.has(code);
}

/** Erros do body-parser do Express (tamanho, JSON malformado) têm `type` = "entity.*". */
function bodyParserErrorType(err: unknown): string | undefined {
  const type = (err as { type?: unknown } | null)?.type;
  return typeof type === 'string' ? type : undefined;
}

/**
 * O que vai para o log de um erro inesperado. Erros do pg trazem `detail`, `where` e às vezes
 * os parâmetros da consulta, com valores de linhas (e-mails, nomes): ficam de fora. Só entram
 * campos que descrevem o erro sem copiar dados.
 */
export function loggableError(err: unknown): Record<string, unknown> {
  if (!(err instanceof Error)) return { type: typeof err };
  const e = err as Error & Record<string, unknown>;
  const out: Record<string, unknown> = { type: e.name, message: e.message };
  for (const key of ['code', 'constraint', 'table', 'schema', 'column'] as const) {
    if (typeof e[key] === 'string') out[key] = e[key];
  }
  if (e.stack) out.stack = e.stack;
  return out;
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
      const errors = err.details?.errors;
      body = problem(
        httpStatusForKind[err.kind],
        err.code,
        err.message,
        Array.isArray(errors) ? { errors: errors as Problem['errors'] } : undefined,
      );
      if (err.kind === 'rate_limited' && typeof err.details?.retryAfterSec === 'number') {
        res.setHeader('Retry-After', String(err.details.retryAfterSec));
      }
    } else if (err instanceof ZodError) {
      body = problem(400, ErrorCodes.VALIDATION_FAILED, 'Dados inválidos.', {
        errors: err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      });
    } else if (bodyParserErrorType(err) === 'entity.too.large') {
      body = problem(413, ErrorCodes.PAYLOAD_TOO_LARGE, 'Corpo maior que o permitido.');
    } else if (bodyParserErrorType(err)?.startsWith('entity.')) {
      body = problem(400, ErrorCodes.VALIDATION_FAILED, 'Corpo da requisição inválido.');
    } else if (err instanceof HttpException) {
      const status = err.getStatus();
      body = problem(
        status,
        status === 404
          ? ErrorCodes.NOT_FOUND
          : status === 413
            ? ErrorCodes.PAYLOAD_TOO_LARGE
            : `HTTP_${status}`,
        status < 500 ? err.message : undefined,
      );
    } else if (isRetryablePgError(err)) {
      // Ex.: dois owners alterando o papel um do outro ao mesmo tempo. Nada foi gravado.
      this.logger.warn(
        { err: loggableError(err), requestId: req.requestId, path: req.path },
        'conflito de concorrência',
      );
      body = problem(
        409,
        ErrorCodes.CONCURRENT_UPDATE,
        'Outra alteração aconteceu ao mesmo tempo. Tente de novo.',
      );
    } else {
      body = problem(500, ErrorCodes.INTERNAL);
    }

    if (body.status >= 500) {
      this.logger.error(
        { err: loggableError(err), requestId: req.requestId, path: req.path },
        'erro não tratado',
      );
    }
    body.requestId = req.requestId;
    res.status(body.status).type('application/problem+json').json(body);
  }
}
