/**
 * Erro de aplicação com código estável. Os códigos são contrato público
 * (aparecem no `problem+json`), então nunca mudam de significado.
 */
export type ErrorKind =
  | 'validation'
  | 'unauthenticated'
  | 'forbidden'
  | 'not_found'
  | 'conflict'
  | 'rate_limited'
  /** Corpo grande demais (413). */
  | 'too_large'
  /** Tipo de conteúdo não aceito (415). */
  | 'unsupported_media_type'
  /** Corpo bem formado, mas recusado pelas regras (422; o cliente não deve reenviar igual). */
  | 'unprocessable'
  | 'unavailable'
  | 'internal';

export class AppError extends Error {
  readonly code: string;
  readonly kind: ErrorKind;
  readonly details: Readonly<Record<string, unknown>> | undefined;

  constructor(
    kind: ErrorKind,
    code: string,
    message: string,
    details?: Record<string, unknown>,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = 'AppError';
    this.kind = kind;
    this.code = code;
    this.details = details ? Object.freeze({ ...details }) : undefined;
  }
}

/** Status HTTP sugerido para cada tipo de erro (usado pela camada HTTP). */
export const httpStatusForKind: Readonly<Record<ErrorKind, number>> = Object.freeze({
  validation: 400,
  unauthenticated: 401,
  forbidden: 403,
  not_found: 404,
  conflict: 409,
  rate_limited: 429,
  too_large: 413,
  unsupported_media_type: 415,
  unprocessable: 422,
  unavailable: 503,
  internal: 500,
});

export function isAppError(err: unknown): err is AppError {
  return err instanceof AppError;
}
