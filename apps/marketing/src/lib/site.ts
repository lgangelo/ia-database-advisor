// Configuração central do site público.

/**
 * Nome PROVISÓRIO do produto. O nome final ainda será escolhido (ROADMAP §4, passo 5):
 * todo texto do site usa esta constante, nunca o nome escrito à mão.
 */
export const PRODUCT_NAME = 'AI Database Advisor';

/** Frase curta de posicionamento (D-05). */
export const TAGLINE = 'O fim da caixa-preta do seu banco de dados';

const DEFAULT_APP_URL = 'http://app.localhost';
const DEFAULT_SITE_URL = 'http://localhost';

function trimTrailingSlash(url: string): string {
  return url.replace(/\/+$/, '');
}

/** URL do app autenticado. Login e cadastro vivem só lá (I-11). */
export function appUrl(env: Record<string, string | undefined> = process.env): string {
  const value = env.NEXT_PUBLIC_APP_URL?.trim();
  return trimTrailingSlash(value ? value : DEFAULT_APP_URL);
}

/** URL pública deste site (usada no sitemap, robots e metadados). */
export function siteUrl(env: Record<string, string | undefined> = process.env): string {
  const value = env.NEXT_PUBLIC_SITE_URL?.trim();
  return trimTrailingSlash(value ? value : DEFAULT_SITE_URL);
}

export function loginUrl(env?: Record<string, string | undefined>): string {
  return `${appUrl(env)}/entrar`;
}

export function registerUrl(env?: Record<string, string | undefined>): string {
  return `${appUrl(env)}/cadastro`;
}

/**
 * Destino do CTA "Quero ser empresa piloto". Enquanto P-24 (cadastro aberto, convite ou
 * lista de acesso antecipado) não for respondida, leva ao cadastro no app com a origem marcada.
 */
export function pilotUrl(env?: Record<string, string | undefined>): string {
  return `${appUrl(env)}/cadastro?origem=piloto`;
}

export interface SitePage {
  path: string;
  /** Rótulo no menu principal; ausente = não aparece no menu. */
  nav?: string;
  title: string;
}

/** Todas as páginas públicas. Fonte única para menu, rodapé e sitemap. */
export const PAGES: readonly SitePage[] = [
  { path: '/', title: 'Início' },
  { path: '/plataforma', nav: 'Plataforma', title: 'Plataforma' },
  { path: '/bancos', nav: 'Bancos suportados', title: 'Bancos suportados' },
  { path: '/seguranca', nav: 'Segurança', title: 'Segurança' },
  { path: '/planos', nav: 'Planos', title: 'Planos' },
  { path: '/faq', nav: 'FAQ', title: 'Perguntas frequentes' },
  { path: '/termos', title: 'Termos de uso' },
  { path: '/privacidade', title: 'Política de privacidade' },
];
