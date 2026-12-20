import pino, { type DestinationStream, type Logger, type LoggerOptions } from 'pino';

export type { Logger } from 'pino';

/** Nomes de campo que nunca podem aparecer em log, em qualquer nível de aninhamento coberto. */
const SENSITIVE_KEYS = [
  'password',
  'passwordHash',
  'password_hash',
  'token',
  'accessToken',
  'refreshToken',
  'secret',
  'apiKey',
  'authorization',
  'cookie',
  'set-cookie',
  'credential',
  'connectionString',
] as const;

/** Caminhos de redaction do pino: chave na raiz, um nível e dois níveis abaixo. */
const isIdentifier = (k: string): boolean => /^[A-Za-z_$][\w$]*$/.test(k);
const segment = (k: string): string => (isIdentifier(k) ? `.${k}` : `["${k}"]`);

export const REDACT_PATHS: readonly string[] = SENSITIVE_KEYS.flatMap((k) => [
  isIdentifier(k) ? k : `["${k}"]`,
  `*${segment(k)}`,
  `*.*${segment(k)}`,
]);

export const REDACTED = '[REDACTED]';

export interface CreateLoggerOptions {
  name: string;
  level?: string;
  /** Destino alternativo (testes). Padrão: stdout. */
  destination?: DestinationStream;
  base?: Record<string, unknown>;
}

/** Logger JSON estruturado com redaction obrigatória de campos sensíveis. */
export function createLogger(opts: CreateLoggerOptions): Logger {
  const options: LoggerOptions = {
    name: opts.name,
    level: opts.level ?? 'info',
    base: { service: opts.name, ...opts.base },
    timestamp: pino.stdTimeFunctions.isoTime,
    redact: { paths: [...REDACT_PATHS], censor: REDACTED },
    formatters: { level: (label) => ({ level: label }) },
  };
  return opts.destination ? pino(options, opts.destination) : pino(options);
}
