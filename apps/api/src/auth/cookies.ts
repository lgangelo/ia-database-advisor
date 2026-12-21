import { randomBytes } from 'node:crypto';
import type { IssuedSession } from '@advisor/auth';
import type { CookieOptions, Request, Response } from 'express';
import type { ApiConfig } from '../config';

/** Nomes sem prefixo: usados em http (desenvolvimento), onde `__Host-` não é aceito. */
export const COOKIE_ACCESS = 'adv_access';
export const COOKIE_REFRESH = 'adv_refresh';
export const COOKIE_CSRF = 'adv_csrf';
/**
 * Prefixo `__Host-`: o navegador só aceita o cookie se for Secure, com Path=/ e sem Domain. Um
 * subdomínio irmão ou uma página em http não consegue plantar um cookie com esse nome
 * (cookie tossing contra o double submit do CSRF ou para fixar sessão).
 */
export const HOST_PREFIX = '__Host-';
export const CSRF_HEADER = 'x-csrf-token';
/** O refresh só é enviado para as rotas de autenticação (por isso não pode ter `__Host-`). */
export const REFRESH_PATH = '/api/v1/auth';

/** "auto": Secure só quando o proxy confiável informa HTTPS (req.secure respeita o trust proxy). */
export function cookieSecure(config: Pick<ApiConfig, 'COOKIE_SECURE'>, req: Request): boolean {
  return config.COOKIE_SECURE === 'auto' ? req.secure : config.COOKIE_SECURE;
}

/** Nomes dos cookies de sessão: `__Host-` em access e CSRF quando Secure; refresh sempre igual. */
export function cookieNames(secure: boolean) {
  const prefix = secure ? HOST_PREFIX : '';
  return {
    access: `${prefix}${COOKIE_ACCESS}`,
    csrf: `${prefix}${COOKIE_CSRF}`,
    refresh: COOKIE_REFRESH,
  };
}

export function sessionCookieOptions(secure: boolean) {
  const base: CookieOptions = { secure, path: '/' };
  return {
    access: { ...base, httpOnly: true, sameSite: 'lax' } as CookieOptions,
    refresh: { ...base, httpOnly: true, sameSite: 'strict', path: REFRESH_PATH } as CookieOptions,
    // Lido pelo JavaScript do app para enviar no cabeçalho X-CSRF-Token (double submit).
    csrf: { ...base, httpOnly: false, sameSite: 'lax' } as CookieOptions,
  };
}

export function setSessionCookies(
  res: Response,
  s: IssuedSession,
  secure: boolean,
  now: Date,
): void {
  const o = sessionCookieOptions(secure);
  const n = cookieNames(secure);
  res.cookie(n.access, s.accessToken, {
    ...o.access,
    maxAge: s.accessExpiresAt.getTime() - now.getTime(),
  });
  res.cookie(n.refresh, s.refreshToken, {
    ...o.refresh,
    maxAge: s.refreshExpiresAt.getTime() - now.getTime(),
  });
  res.cookie(n.csrf, randomBytes(24).toString('base64url'), {
    ...o.csrf,
    maxAge: s.refreshExpiresAt.getTime() - now.getTime(),
  });
}

export function clearSessionCookies(res: Response, secure: boolean): void {
  const o = sessionCookieOptions(secure);
  const n = cookieNames(secure);
  res.clearCookie(n.access, o.access);
  res.clearCookie(n.refresh, o.refresh);
  res.clearCookie(n.csrf, o.csrf);
  if (secure) {
    // Cookies de antes do prefixo __Host- (mesmo navegador, sessão antiga): apaga também.
    res.clearCookie(COOKIE_ACCESS, o.access);
    res.clearCookie(COOKIE_CSRF, o.csrf);
  }
}
