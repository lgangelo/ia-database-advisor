import { useSyncExternalStore } from 'react';

/**
 * Último estado conhecido do onboarding, por organização, para o menu não piscar: cada página
 * recarrega o shell, e a resposta da API chega depois do primeiro desenho. É só aparência; a
 * rota Primeiros passos continua aberta pelo link direto.
 */
const key = (orgId: string) => `adv:onboarding:${orgId}`;
const EVENT = 'advisor:onboarding';

/** true = concluído, false = em andamento, null = ainda não se sabe. */
export function readOnboardingDone(orgId: string | null): boolean | null {
  if (!orgId) return null;
  try {
    const v = window.localStorage.getItem(key(orgId));
    return v === null ? null : v === '1';
  } catch {
    return null;
  }
}

export function rememberOnboardingDone(orgId: string, done: boolean): void {
  if (readOnboardingDone(orgId) === done) return;
  try {
    window.localStorage.setItem(key(orgId), done ? '1' : '0');
  } catch {
    // Sem armazenamento: o menu fica sem o item, e a página segue acessível pela visão geral.
  }
  window.dispatchEvent(new Event(EVENT));
}

function subscribe(cb: () => void) {
  window.addEventListener(EVENT, cb);
  window.addEventListener('storage', cb);
  return () => {
    window.removeEventListener(EVENT, cb);
    window.removeEventListener('storage', cb);
  };
}

export function useOnboardingDone(orgId: string | null): boolean | null {
  return useSyncExternalStore(
    subscribe,
    () => readOnboardingDone(orgId),
    () => null,
  );
}
