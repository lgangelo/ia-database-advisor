import { randomBytes } from 'node:crypto';
import type { IssuedSession } from '@advisor/auth';
import type { CookieOptions, Response } from 'express';

export const COOKIE_ACCESS = 'adv_access';
export const COOKIE_REFRESH = 'adv_refresh';
export const COOKIE_CSRF = 'adv_csrf';
export const CSRF_HEADER = 'x-csrf-token';
/** O refresh só é enviado para as rotas de autenticação. */
export const REFRESH_PATH = '/api/v1/auth';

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
  res.cookie(COOKIE_ACCESS, s.accessToken, {
    ...o.access,
    maxAge: s.accessExpiresAt.getTime() - now.getTime(),
  });
  res.cookie(COOKIE_REFRESH, s.refreshToken, {
    ...o.refresh,
    maxAge: s.refreshExpiresAt.getTime() - now.getTime(),
  });
  res.cookie(COOKIE_CSRF, randomBytes(24).toString('base64url'), {
    ...o.csrf,
    maxAge: s.refreshExpiresAt.getTime() - now.getTime(),
  });
}

export function clearSessionCookies(res: Response, secure: boolean): void {
  const o = sessionCookieOptions(secure);
  res.clearCookie(COOKIE_ACCESS, o.access);
  res.clearCookie(COOKIE_REFRESH, o.refresh);
  res.clearCookie(COOKIE_CSRF, o.csrf);
}
