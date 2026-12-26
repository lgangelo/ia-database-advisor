import { useRef } from 'react';

/**
 * Ordem das respostas: uma lenta, pedida antes, não pode sobrescrever a nova (T-152). Cada pedido
 * começa com a chave do que a tela mostra (filtro, banco); ao chegar, só vale se a chave ainda é a
 * atual e nenhuma resposta mais nova já foi usada.
 */
export function newestOnly() {
  let seq = 0;
  let applied = 0;
  let current = '';
  return (key: string): (() => boolean) => {
    const id = ++seq;
    current = key;
    return () => {
      if (key !== current || id < applied) return false;
      applied = id;
      return true;
    };
  };
}

export function useNewestOnly() {
  const ref = useRef<ReturnType<typeof newestOnly> | null>(null);
  ref.current ??= newestOnly();
  return ref.current;
}
