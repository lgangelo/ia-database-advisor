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
 * Lê o token da URL e limpa a URL. Com `storageKey`, guarda o token na sessionStorage da aba:
 * o convite pede login no meio do caminho, e a volta do login não traz mais o token na URL.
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
    storage: window.sessionStorage,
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

/** Chave da sessionStorage com o token do convite (apagada depois do aceite). */
export const INVITATION_TOKEN_KEY = 'adv_invitation_token';
