import { z } from 'zod';

export { z };

/** Erro de configuração: lista todas as variáveis inválidas de uma vez, sem expor valores. */
export class ConfigError extends Error {
  readonly issues: readonly { variable: string; problem: string }[];

  constructor(issues: { variable: string; problem: string }[]) {
    super(
      `Configuração inválida:\n${issues.map((i) => `  - ${i.variable}: ${i.problem}`).join('\n')}`,
    );
    this.name = 'ConfigError';
    this.issues = issues;
  }
}

/**
 * Valida variáveis de ambiente contra um schema e falha rápido.
 * Os valores nunca entram na mensagem de erro (podem ser segredos).
 */
export function loadConfig<S extends z.ZodType>(
  schema: S,
  env: Record<string, string | undefined> = process.env,
): z.infer<S> {
  const result = schema.safeParse(env);
  if (!result.success) {
    throw new ConfigError(
      result.error.issues.map((issue) => ({
        variable: issue.path.join('.') || '(raiz)',
        problem:
          issue.code === 'invalid_type' && issue.input === undefined
            ? 'obrigatória'
            : issue.message,
      })),
    );
  }
  return result.data;
}

/** Blocos reutilizáveis pelos apps. */
export const nodeEnvSchema = z.enum(['development', 'test', 'production']).default('development');

export const logLevelSchema = z
  .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
  .default('info');

export const postgresUrlSchema = z
  .string()
  .url()
  .refine((v) => v.startsWith('postgres://') || v.startsWith('postgresql://'), {
    message: 'deve começar com postgres:// ou postgresql://',
  });

export const redisUrlSchema = z
  .string()
  .url()
  .refine((v) => v.startsWith('redis://') || v.startsWith('rediss://'), {
    message: 'deve começar com redis:// ou rediss://',
  });

/** Lista separada por vírgula → array (ex.: CORS_ORIGINS). */
export const csvSchema = z.string().transform((v) =>
  v
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),
);

/**
 * Envio de métricas da própria plataforma ao VictoriaMetrics interno (E01-24, DECISIONS T-26).
 * Sem METRICS_PUSH_URL o envio fica desligado (testes, execução local sem o compose).
 */
export const metricsEnvSchema = z.object({
  METRICS_PUSH_URL: z
    .string()
    .url()
    .refine((v) => v.startsWith('http://') || v.startsWith('https://'), {
      message: 'deve começar com http:// ou https://',
    })
    .optional(),
  METRICS_PUSH_INTERVAL_MS: z.coerce.number().int().min(1_000).max(300_000).default(15_000),
});

/** Configuração comum a todo processo Node do backend. */
export const baseEnvSchema = z.object({
  NODE_ENV: nodeEnvSchema,
  LOG_LEVEL: logLevelSchema,
});
