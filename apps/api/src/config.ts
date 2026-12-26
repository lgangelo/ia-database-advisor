import { isSecureOrLocalUrl } from '@advisor/agents';
import {
  baseEnvSchema,
  csvSchema,
  loadConfig,
  metricsEnvSchema,
  postgresUrlSchema,
  redisUrlSchema,
  z,
} from '@advisor/config';
import { isWebhookKey } from '@advisor/notifications';

/**
 * URL pública que entra em links e no comando de instalação (`curl <url> | sudo bash`): https,
 * ou http só para localhost e *.localhost (desenvolvimento e VM de testes). Um host real por http
 * deixaria qualquer intermediário na rede trocar o script do instalador.
 */
const publicUrlSchema = z
  .string()
  .url()
  .refine(isSecureOrLocalUrl, 'use https (http só para localhost e *.localhost)');

/** Variável repassada vazia pelo compose vale como ausente. */
const optionalText = z
  .string()
  .optional()
  .transform((v) => v?.trim() || undefined);

const apiEnvObject = baseEnvSchema.extend({
  ...metricsEnvSchema.shape,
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
  APP_URL: publicUrlSchema,
  /**
   * Flag Secure dos cookies. "auto": Secure quando a requisição chegou por HTTPS segundo o proxy
   * confiável (X-Forwarded-Proto) — usado quando a mesma API atende o túnel (HTTPS) e testes locais
   * em HTTP. "false" só em desenvolvimento.
   */
  COOKIE_SECURE: z
    .enum(['true', 'false', 'auto'])
    .default('true')
    .transform((v): boolean | 'auto' => (v === 'auto' ? 'auto' : v === 'true')),
  // --- Agent Gateway (Sprint 3) ---
  /**
   * Chave AES-256 (32 bytes em base64) que cifra o segredo dos agentes no banco. Gerar com
   * `openssl rand -base64 32`. Perder a chave invalida todas as credenciais (reinstalar agentes).
   */
  AGENT_CREDENTIAL_KEY: z
    .string()
    .refine((v) => Buffer.from(v, 'base64').length === 32, 'precisa ser 32 bytes em base64'),
  /** Versão da chave atual (gravada com cada credencial; permite rotação). */
  AGENT_CREDENTIAL_KEY_VERSION: z.coerce.number().int().min(1).max(32_000).default(1),
  /** Chaves anteriores, só para decifrar credenciais antigas: "1:<base64>,2:<base64>". */
  AGENT_CREDENTIAL_PREVIOUS_KEYS: z.string().optional(),
  /** Validade do token do comando de instalação (ONBOARDING §1.3: 15 min; no máximo 1 h). O token
   * aparece na linha de comando do instalador (lista de processos, log do sudo, histórico). */
  AGENT_ENROLLMENT_TTL_SEC: z.coerce.number().int().min(300).max(3600).default(900),
  AGENT_HEARTBEAT_INTERVAL_SEC: z.coerce.number().int().min(15).max(3600).default(30),
  /** Base pública dos instaladores (install.sh / install.ps1). Padrão: `<APP_URL>/agent`, servidos pela
   * própria API a partir de AGENT_INSTALLER_DIR (D-15: domínio da plataforma, longe dos binários). */
  AGENT_INSTALL_BASE_URL: publicUrlSchema.optional(),
  /** Diretório (só leitura) com install.sh e install.ps1 da versão publicada, gerados pelo
   * build-release.sh layout. Sem ele, /agent/install.sh responde 404. */
  AGENT_INSTALLER_DIR: z.string().min(1).optional(),
  /** URL que o agente chama (namespace /agent/v1). Padrão: APP_URL (mesma origem, T-23). */
  AGENT_API_URL: publicUrlSchema.optional(),
  /** O instalador (Sprint 4) já está publicado? Enquanto "false", o app avisa que o comando ainda não instala. */
  AGENT_INSTALLER_AVAILABLE: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
  /** Sistemas da release publicada (ADVISOR_RELEASE_TARGETS do build). `linux`: só install.sh;
   * o comando Windows aparece como ainda não publicado e /agent/install.ps1 responde 404.
   * `windows-teste`: Windows disponível, marcado como versão de teste sem certificado (D-24). */
  AGENT_INSTALLER_TARGETS: z.enum(['all', 'linux', 'windows-teste']).default('all'),
  /**
   * Avisos de problema (T-127): a API só precisa saber se cada canal está ligado; quem envia (e tem
   * a senha do SMTP e o token do bot) é o worker.
   */
  SMTP_HOST: optionalText,
  TELEGRAM_BOT_USERNAME: optionalText.refine(
    (v) => v === undefined || /^[A-Za-z][A-Za-z0-9_]{3,30}[A-Za-z0-9]$/.test(v),
    'use o nome do bot, sem @',
  ),
  /** Chave que cifra o endereço dos canais do Microsoft Teams (T-161): 32 bytes em base64. A mesma na
   * api e no worker. Para trocar: nova,antiga. Ausente = canal desligado. */
  ALERT_WEBHOOK_KEY: optionalText.refine(
    (v) => v === undefined || isWebhookKey(v),
    'precisa ser 32 bytes em base64',
  ),
  /** GET /api/v1/openapi.json (T-116). Sem valor: ligado fora de produção, desligado em produção. */
  OPENAPI_ENABLED: z.enum(['true', 'false']).optional(),
  /** VictoriaMetrics interno para a telemetria dos agentes (ex.: http://victoriametrics:8428). Sem ele, a ingestão responde 503. */
  VICTORIAMETRICS_URL: z.string().url().optional(),
  /** Sobrescritas da política piloto de entitlements (JSON; ver packages/entitlements). */
  ENTITLEMENTS_PILOT_POLICY: z.string().optional(),
  // --- Cobrança (docs/BILLING.md) ---
  /** Organização nova: `pilot` (sem assinatura) ou `trial` (exige plano de teste no catálogo). */
  BILLING_NEW_ORGS: z.enum(['pilot', 'trial']).default('pilot'),
  /** `none`: contratação pelo app desligada. `fake`: simulação, nenhum dinheiro circula (P-02). */
  BILLING_PROVIDER: z.enum(['none', 'fake']).default('none'),
  /** Em produção, a simulação dá acesso sem pagamento: só liga com esta confirmação explícita. */
  BILLING_ALLOW_SIMULATED: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
});

/** Hosts que só resolvem para a própria máquina: http neles não expõe nada na rede. */
function isLoopbackHost(hostname: string): boolean {
  return (
    hostname === 'localhost' ||
    hostname.endsWith('.localhost') ||
    hostname === '127.0.0.1' ||
    hostname === '[::1]'
  );
}

/** Origem CORS aceitável em produção: https, ou http só em host de loopback (entrada local da VM). */
export function isSecureOrigin(origin: string): boolean {
  try {
    const u = new URL(origin);
    return u.protocol === 'https:' || (u.protocol === 'http:' && isLoopbackHost(u.hostname));
  } catch {
    return false;
  }
}

/**
 * Em produção, recusa configurações que tirariam a proteção dos cookies: Secure desligado e
 * origens CORS (com credenciais) em http fora do loopback.
 */
export const apiEnvSchema = apiEnvObject.superRefine((env, ctx) => {
  if (env.AGENT_INSTALLER_AVAILABLE && !env.AGENT_INSTALL_BASE_URL && !env.AGENT_INSTALLER_DIR) {
    ctx.addIssue({
      code: 'custom',
      path: ['AGENT_INSTALLER_DIR'],
      message:
        'obrigatório com AGENT_INSTALLER_AVAILABLE=true (a plataforma serve install.sh/install.ps1 desse diretório)',
    });
  }
  if (env.NODE_ENV !== 'production') return;
  if (env.BILLING_PROVIDER === 'fake' && !env.BILLING_ALLOW_SIMULATED) {
    ctx.addIssue({
      code: 'custom',
      path: ['BILLING_PROVIDER'],
      message:
        '"fake" libera planos sem pagamento: em produção exige BILLING_ALLOW_SIMULATED=true (só ambiente de teste)',
    });
  }
  if (env.COOKIE_SECURE === false) {
    ctx.addIssue({
      code: 'custom',
      path: ['COOKIE_SECURE'],
      message: '"false" não é permitido em produção (use "true" ou "auto")',
    });
  }
  const insecure = env.CORS_ORIGINS.filter((o) => !isSecureOrigin(o));
  if (insecure.length > 0) {
    ctx.addIssue({
      code: 'custom',
      path: ['CORS_ORIGINS'],
      message: 'em produção, toda origem precisa ser https (http só em localhost)',
    });
  }
});

export type ApiConfig = z.infer<typeof apiEnvSchema>;

/** Documento OpenAPI publicado? Em produção só com OPENAPI_ENABLED=true explícito. */
export function openApiEnabled(config: Pick<ApiConfig, 'OPENAPI_ENABLED' | 'NODE_ENV'>): boolean {
  return config.OPENAPI_ENABLED
    ? config.OPENAPI_ENABLED === 'true'
    : config.NODE_ENV !== 'production';
}

export function loadApiConfig(env: Record<string, string | undefined> = process.env): ApiConfig {
  return loadConfig(apiEnvSchema, env);
}

/** Chaves de credencial do agente por versão (a atual + as anteriores, para decifrar). */
export function agentCredentialKeys(config: ApiConfig): Record<number, string> {
  const keys: Record<number, string> = {};
  for (const part of (config.AGENT_CREDENTIAL_PREVIOUS_KEYS ?? '').split(',')) {
    const m = /^\s*(\d+):(\S+)\s*$/.exec(part);
    if (m) keys[Number(m[1])] = m[2]!;
  }
  keys[config.AGENT_CREDENTIAL_KEY_VERSION] = config.AGENT_CREDENTIAL_KEY;
  return keys;
}
