import { gunzipSync } from 'node:zlib';
import { AGENT_LIMITS, ErrorCodes } from '@advisor/contracts';
import { AppError } from '@advisor/core';
import type { Request } from 'express';
import type { z } from 'zod';

/**
 * Corpo das rotas `/agent/v1`: chega cru (Buffer) porque a assinatura cobre os bytes exatos que
 * trafegaram. Aqui é descomprimido (gzip, com teto contra bomba de compressão) e lido como JSON.
 */
export function agentRawBody(req: Request): Buffer {
  return Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
}

export function decodeAgentJson(req: Request): unknown {
  let bytes = agentRawBody(req);
  const encoding = (req.header('content-encoding') ?? 'identity').toLowerCase();
  if (encoding === 'gzip') {
    try {
      bytes = gunzipSync(bytes, { maxOutputLength: AGENT_LIMITS.maxDecompressedBytes });
    } catch (err) {
      if ((err as { code?: string }).code === 'ERR_BUFFER_TOO_LARGE') {
        throw new AppError(
          'too_large',
          ErrorCodes.PAYLOAD_TOO_LARGE,
          'Corpo descomprimido maior que o permitido.',
        );
      }
      throw new AppError('validation', ErrorCodes.VALIDATION_FAILED, 'Corpo gzip inválido.');
    }
  } else if (encoding !== 'identity') {
    throw new AppError(
      'validation',
      ErrorCodes.VALIDATION_FAILED,
      `Content-Encoding não suportado: ${encoding}`,
    );
  }
  try {
    return JSON.parse(bytes.toString('utf8')) as unknown;
  } catch {
    throw new AppError('validation', ErrorCodes.VALIDATION_FAILED, 'Corpo não é JSON válido.');
  }
}

/** Valida contra o contrato; fora dele → 422 (o agente não deve reenviar igual). */
export function parseAgentMessage<S extends z.ZodType>(schema: S, value: unknown): z.infer<S> {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  throw new AppError('unprocessable', ErrorCodes.VALIDATION_FAILED, 'Mensagem fora do contrato.', {
    errors: result.error.issues.slice(0, 20).map((i) => ({
      path: i.path.join('.'),
      message: i.message,
    })),
  });
}
