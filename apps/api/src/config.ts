import {
  baseEnvSchema,
  csvSchema,
  loadConfig,
  postgresUrlSchema,
  redisUrlSchema,
  z,
} from '@advisor/config';

export const apiEnvSchema = baseEnvSchema.extend({
  PORT: z.coerce.number().int().positive().default(3000),
  /** Conexão com o papel advisor_app (sem BYPASSRLS). */
  DATABASE_URL: postgresUrlSchema,
  REDIS_URL: redisUrlSchema,
  /** Origens do frontend autorizadas a chamar a API com cookies (CORS). */
  CORS_ORIGINS: csvSchema,
  /** Usar o cabeçalho CF-Connecting-IP como IP do cliente (só atrás do Cloudflare Tunnel — D-10). */
  TRUST_CF_CONNECTING_IP: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
  /** Valor para o "trust proxy" do Express (proxies confiáveis: Traefik/cloudflared). */
  TRUST_PROXY: z.string().default('loopback, uniquelocal'),
  /** Segredo HMAC dos access tokens (32+ caracteres, gerado aleatoriamente por ambiente). */
  JWT_SECRET: z.string().min(32, 'mínimo de 32 caracteres'),
  /** URL pública do app (links em e-mails). */
  APP_URL: z.string().url(),
  /** Cookies com flag Secure (desligar só em desenvolvimento sem HTTPS). */
  COOKIE_SECURE: z
    .enum(['true', 'false'])
    .default('true')
    .transform((v) => v === 'true'),
});

export type ApiConfig = z.infer<typeof apiEnvSchema>;

export function loadApiConfig(env: Record<string, string | undefined> = process.env): ApiConfig {
  return loadConfig(apiEnvSchema, env);
}
