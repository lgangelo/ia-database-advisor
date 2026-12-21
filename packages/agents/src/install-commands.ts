/**
 * Comandos de instalação (ONBOARDING §1.1, E09-18). O instalador real é da Sprint 4 (E09-19/20):
 * até lá o comando é gerado com a URL prevista e a API informa `installer.available = false`.
 */
export interface InstallCommandInput {
  /** Base pública dos instaladores, ex.: `https://get.<domínio>`. */
  installBaseUrl: string;
  /** URL pública da plataforma que o agente vai chamar (`/agent/v1`). */
  apiUrl: string;
  token: string;
}

const SAFE_TOKEN = /^aet_[A-Za-z0-9_-]{43}$/;
const SAFE_URL = /^https?:\/\/[A-Za-z0-9.-]+(?::\d{1,5})?(?:\/[A-Za-z0-9._~\-/]*)?$/;

/**
 * O comando vira `curl <url> | sudo bash`: por http, qualquer intermediário na rede troca o
 * script inteiro. Só https; http apenas para localhost e *.localhost, que não saem da máquina
 * (desenvolvimento e VM de testes).
 */
export function isSecureOrLocalUrl(url: string): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (u.protocol === 'https:') return true;
  const host = u.hostname.toLowerCase();
  return u.protocol === 'http:' && (host === 'localhost' || host.endsWith('.localhost'));
}

function base(url: string): string {
  return url.replace(/\/+$/, '');
}

/**
 * Gera os comandos. Os valores são validados antes de entrar no texto (nada de aspas ou espaços):
 * o usuário vai colar isso num terminal de administrador.
 */
export function buildInstallCommands(input: InstallCommandInput): {
  linux: string;
  windows: string;
} {
  if (!SAFE_TOKEN.test(input.token)) throw new Error('token de enrollment em formato inesperado');
  for (const u of [input.installBaseUrl, input.apiUrl]) {
    if (!SAFE_URL.test(u) || !isSecureOrLocalUrl(u))
      throw new Error(`URL inválida para comando de instalação (use https): ${u}`);
  }
  const get = base(input.installBaseUrl);
  const api = base(input.apiUrl);
  return {
    linux: `curl -fsSL ${get}/install.sh | sudo bash -s -- --token ${input.token} --url ${api}`,
    windows: `& ([scriptblock]::Create((irm ${get}/install.ps1))) -Token ${input.token} -Url ${api}`,
  };
}
