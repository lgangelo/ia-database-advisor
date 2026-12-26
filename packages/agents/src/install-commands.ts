import type { AgentEnrollmentResponse } from '@advisor/contracts';

/**
 * Comandos de instalação (ONBOARDING §1.1, E09-18). O comando sai sempre no formato final; a API
 * diz por sistema se ele já instala (`installer.platforms`, ver installerStatus).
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

/** Sistemas com instalador publicado (AGENT_INSTALLER_AVAILABLE e AGENT_INSTALLER_TARGETS). */
export interface InstallerPlatforms {
  linux: boolean;
  windows: boolean;
  /** O Windows publicado é a versão de teste, sem certificado Authenticode (D-24). */
  windowsTest?: boolean;
}

const NOT_PUBLISHED =
  'O instalador já existe, mas a versão assinada do agente ainda não foi publicada para download. O comando já está no formato final; até a publicação, ele não instala nada.';
const WINDOWS_PENDING =
  'O instalador para Windows ainda não foi publicado: falta o certificado de assinatura de código (Authenticode). O comando já está no formato final, mas ainda não instala nada. No Linux, o comando já funciona.';
const WINDOWS_TEST =
  'Versão de teste, ainda sem o certificado que o Windows reconhece. O Windows ou o antivírus pode avisar ou bloquear. Use só em servidor de teste e, se bloquear, não desligue a proteção: nos envie a mensagem. Cole o comando no PowerShell aberto como administrador.';

/** Disponibilidade do instalador para a tela do comando, por sistema e no geral (compatibilidade). */
export function installerStatus(p: InstallerPlatforms): AgentEnrollmentResponse['installer'] {
  const linux = p.linux
    ? {
        available: true,
        message: 'Cole o comando no servidor, num terminal como root (ou com sudo).',
      }
    : { available: false, message: NOT_PUBLISHED };
  const windows = p.windows
    ? p.windowsTest
      ? { available: true, message: WINDOWS_TEST, test: true }
      : { available: true, message: 'Cole o comando no PowerShell aberto como administrador.' }
    : { available: false, message: p.linux ? WINDOWS_PENDING : NOT_PUBLISHED };
  let message = NOT_PUBLISHED;
  if (p.linux && p.windows)
    message = 'Cole o comando no servidor (terminal como root ou PowerShell como administrador).';
  else if (p.linux)
    message = 'Disponível para Linux. O instalador para Windows ainda não foi publicado.';
  else if (p.windows)
    message = 'Disponível para Windows. O instalador para Linux ainda não foi publicado.';
  return { available: p.linux || p.windows, message, platforms: { linux, windows } };
}
