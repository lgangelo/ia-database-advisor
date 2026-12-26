'use client';

import { useEffect, useRef, useState } from 'react';

/**
 * Tokens de uso único dos links de e-mail (verificação, redefinição de senha, convite) vêm no
 * fragmento (`#token=`): o fragmento não sai do navegador, então não chega ao Traefik nem ao
 * access log. Links antigos com `?token=` continuam valendo. Depois de lido, o token some da URL
 * (histórico, Referer, cópia da barra de endereço).
 */
export function extractLinkToken(href: string): { token: string | null; cleanUrl: string } {
  const url = new URL(href);
  const fromHash = new URLSearchParams(url.hash.replace(/^#/, '')).get('token');
  const fromQuery = url.searchParams.get('token');
  url.searchParams.delete('token');
  if (fromHash !== null) url.hash = '';
  return {
    token: fromHash || fromQuery || null,
    cleanUrl: url.pathname + url.search + url.hash,
  };
}

export interface LinkTokenEnv {
  href: string;
  replaceUrl: (url: string) => void;
  storage?: Pick<Storage, 'getItem' | 'setItem'> | undefined;
}

/**
 * Lê o token da URL e limpa a URL. Com `storageKey`, guarda o token no navegador: o convite
 * pede cadastro ou login no meio do caminho, e a volta não traz mais o token na URL.
 */
export function takeLinkToken(env: LinkTokenEnv, storageKey?: string): string | null {
  const { token, cleanUrl } = extractLinkToken(env.href);
  if (token) {
    const current = new URL(env.href);
    if (cleanUrl !== current.pathname + current.search + current.hash) env.replaceUrl(cleanUrl);
    if (storageKey) env.storage?.setItem(storageKey, token);
    return token;
  }
  return storageKey ? (env.storage?.getItem(storageKey) ?? null) : null;
}

function browserEnv(): LinkTokenEnv {
  return {
    href: window.location.href,
    replaceUrl: (url) => window.history.replaceState(window.history.state, '', url),
    storage: inviteStorage(),
  };
}

/** Token do link, lido uma vez no cliente. `undefined` enquanto ainda não foi lido. */
export function useLinkToken(storageKey?: string): string | null | undefined {
  const [token, setToken] = useState<string | null | undefined>(undefined);
  // StrictMode roda o efeito duas vezes; a segunda leitura já não acharia o token na URL.
  const read = useRef<string | null | undefined>(undefined);
  useEffect(() => {
    if (read.current === undefined) read.current = takeLinkToken(browserEnv(), storageKey);
    setToken(read.current);
  }, [storageKey]);
  return token;
}

/** Chave com o token do convite (apagada depois do aceite ou da recusa). */
export const INVITATION_TOKEN_KEY = 'adv_invitation_token';

/** O mesmo prazo do link de confirmação de e-mail. */
const INVITE_KEPT_MS = 24 * 60 * 60 * 1000;

/**
 * Vale para todas as abas, porque a confirmação do e-mail abre em outra (T-154). O token sozinho
 * não dá acesso: o aceite exige a sessão do e-mail convidado, já confirmado.
 */
export function expiringStorage(
  store: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>,
  now: () => number = Date.now,
): Pick<Storage, 'getItem' | 'setItem'> {
  return {
    setItem: (k, token) =>
      store.setItem(k, JSON.stringify({ token, until: now() + INVITE_KEPT_MS })),
    getItem: (k) => {
      try {
        const v = JSON.parse(store.getItem(k) ?? 'null') as {
          token?: string;
          until?: number;
        } | null;
        if (v?.token && (v.until ?? 0) > now()) return v.token;
      } catch {
        // Valor estranho: trata como ausente.
      }
      store.removeItem(k);
      return null;
    },
  };
}

function inviteStorage(): Pick<Storage, 'getItem' | 'setItem'> | undefined {
  try {
    return expiringStorage(window.localStorage);
  } catch {
    return undefined; // Armazenamento bloqueado: o link do e-mail continua funcionando.
  }
}

export const pendingInvite = (): string | null =>
  inviteStorage()?.getItem(INVITATION_TOKEN_KEY) ?? null;

export function forgetInvite(): void {
  try {
    window.localStorage.removeItem(INVITATION_TOKEN_KEY);
  } catch {
    // Nada guardado.
  }
}
