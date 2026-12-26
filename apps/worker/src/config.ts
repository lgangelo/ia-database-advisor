import {
  baseEnvSchema,
  loadConfig,
  metricsEnvSchema,
  postgresUrlSchema,
  redisUrlSchema,
  z,
} from '@advisor/config';
import { isWebhookKey, QUEUE_PREFIX } from '@advisor/notifications';

/** Variável repassada vazia pelo compose vale como ausente. */
const optionalText = z
  .string()
  .optional()
  .transform((v) => v?.trim() || undefined);

const optionalLimit = z.preprocess(
  (v) => (typeof v === 'string' ? v.trim() || undefined : v),
  z.coerce.number().int().min(1).max(1_000_000).optional(),
);

/** Dias de cada unidade do `-retentionPeriod` do VictoriaMetrics; sem unidade, são meses de 31 dias. */
const RETENTION_UNITS: Record<string, number> = { h: 1 / 24, d: 1, w: 7, M: 31, '': 31, y: 365 };

/** Prazo das estatísticas, em dias inteiros (mínimo 1), no formato que o VictoriaMetrics recebe. */
const retentionDays = z
  .string()
  .trim()
  .regex(/^\d+(?:\.\d+)?[hdwMy]?$/, 'use o formato do VictoriaMetrics, por exemplo 30d')
  .transform((v) => parseFloat(v) * RETENTION_UNITS[v.replace(/[\d.]/g, '')]!)
  .refine((days) => days > 0 && days <= 36_500, 'prazo fora do intervalo aceito')
  .transform((days) => Math.max(1, Math.floor(days)));

/** Variáveis de ambiente do worker (validadas na partida; falha rápido se algo estiver errado). */
export const workerEnvSchema = baseEnvSchema.extend({
  ...metricsEnvSchema.shape,
  REDIS_URL: redisUrlSchema,
  /** Prefixo das chaves do BullMQ; só se altera em testes de integração. */
  QUEUE_PREFIX: z
    .string()
    .regex(/^[a-z0-9-]+$/)
    .default(QUEUE_PREFIX),
  /** Pasta do outbox do adapter de e-mail de desenvolvimento (DECISIONS T-11/P-08). */
  EMAIL_OUTBOX_DIR: z.string().min(1).default('var/email-outbox'),
  EMAIL_WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(50).default(5),
  /** Tempo máximo para o job em andamento terminar no shutdown antes de forçar o fechamento. */
  /** PostgreSQL com o papel advisor_app (expurgo de organizações). Opcional: sem ele, expurgo desligado. */
  DATABASE_URL: postgresUrlSchema.optional(),
  /** Intervalo do expurgo de organizações encerradas (padrão: 1 h). */
  PURGE_INTERVAL_MS: z.coerce.number().int().min(60_000).max(86_400_000).default(3_600_000),
  /** Prazo das estatísticas: o texto das consultas é apagado no mesmo prazo (T-179). */
  VM_RETENTION: retentionDays.default(30),
  /** VictoriaMetrics interno (leitura das séries dos agentes). Sem ele, diagnósticos desligados. */
  VICTORIAMETRICS_URL: z.string().url().optional(),
  /** Intervalo do agendador de diagnósticos (provisório: 1 min; P-29). */
  DIAGNOSTICS_INTERVAL_MS: z.coerce.number().int().min(15_000).max(3_600_000).default(60_000),
  /** Atraso antes de avaliar uma janela, para os lotes do agente chegarem (provisório: 30 s). */
  DIAGNOSTICS_INGEST_LAG_MS: z.coerce.number().int().min(0).max(600_000).default(30_000),
  DIAGNOSTICS_CONCURRENCY: z.coerce.number().int().min(1).max(20).default(4),
  /** Alertas de problema (T-127). URL pública do app, para os links; sem ela, alertas desligados. */
  APP_URL: z.string().url().optional(),
  /** Limite diário de e-mails de alerta (T-159), por organização e por pessoa. Ausente = sem limite. */
  ALERTS_EMAIL_DAILY_LIMIT_ORG: optionalLimit,
  ALERTS_EMAIL_DAILY_LIMIT_RECIPIENT: optionalLimit,
  ALERTS_INTERVAL_MS: z.coerce.number().int().min(5_000).max(600_000).default(15_000),
  /** Assinaturas: pagamentos recebidos, vencimentos e avisos (docs/BILLING.md). */
  BILLING_INTERVAL_MS: z.coerce.number().int().min(1_000).max(600_000).default(5_000),
  /** Resumo mensal: confere o que falta guardar e fechar (T-167; padrão: 1 h). */
  MONTHLY_SUMMARY_INTERVAL_MS: z.coerce
    .number()
    .int()
    .min(60_000)
    .max(86_400_000)
    .default(3_600_000),
  /** Token do bot do Telegram (BotFather). Segredo: só o worker o recebe. */
  TELEGRAM_BOT_TOKEN: optionalText.refine(
    (v) => v === undefined || /^\d+:[A-Za-z0-9_-]{30,}$/.test(v),
    'formato de token inválido',
  ),
  /** Chave que cifra o endereço dos canais do Microsoft Teams (T-161): 32 bytes em base64. A mesma na
   * api e no worker. Para trocar: nova,antiga. Ausente = canal desligado. */
  ALERT_WEBHOOK_KEY: optionalText.refine(
    (v) => v === undefined || isWebhookKey(v),
    'precisa ser 32 bytes em base64',
  ),
  /** SMTP de qualquer provedor (P-08). Sem SMTP_HOST, e-mails vão para EMAIL_OUTBOX_DIR. */
  SMTP_HOST: optionalText,
  SMTP_PORT: z.coerce.number().int().min(1).max(65_535).default(587),
  SMTP_USER: optionalText,
  SMTP_PASSWORD: optionalText,
  /** Remetente, ex.: Advisor <avisos@exemplo.com>. Obrigatório com SMTP_HOST. */
  EMAIL_FROM: optionalText,
  SHUTDOWN_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(600_000).default(30_000),
});

export type WorkerConfig = z.infer<typeof workerEnvSchema>;

export function loadWorkerConfig(
  env: Record<string, string | undefined> = process.env,
): WorkerConfig {
  const config = loadConfig(workerEnvSchema, env);
  if (config.SMTP_HOST && !config.EMAIL_FROM) {
    throw new Error('EMAIL_FROM: obrigatória quando SMTP_HOST está definido');
  }
  return config;
}
