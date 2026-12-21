import { describe, expect, it } from 'vitest';
import { extractLinkToken, type LinkTokenEnv, takeLinkToken } from '@/lib/link-token';

function env(href: string, stored: Record<string, string> = {}) {
  const replaced: string[] = [];
  const e: LinkTokenEnv = {
    href,
    replaceUrl: (u) => void replaced.push(u),
    storage: {
      getItem: (k) => stored[k] ?? null,
      setItem: (k, v) => void (stored[k] = v),
    },
  };
  return { e, replaced, stored };
}

describe('token dos links de e-mail', () => {
  it('lê do fragmento (#token=), que não vai para o servidor', () => {
    expect(extractLinkToken('https://app.x/redefinir-senha#token=abc')).toEqual({
      token: 'abc',
      cleanUrl: '/redefinir-senha',
    });
  });

  it('continua aceitando ?token= de links já enviados e tira da URL o resto preservado', () => {
    expect(extractLinkToken('https://app.x/verificar-email?token=abc&x=1')).toEqual({
      token: 'abc',
      cleanUrl: '/verificar-email?x=1',
    });
  });

  it('sem token: null e URL intacta', () => {
    expect(extractLinkToken('https://app.x/verificar-email#outra')).toEqual({
      token: null,
      cleanUrl: '/verificar-email#outra',
    });
  });

  it('depois de ler, limpa a URL com replaceState', () => {
    const { e, replaced } = env('https://app.x/redefinir-senha#token=abc');
    expect(takeLinkToken(e)).toBe('abc');
    expect(replaced).toEqual(['/redefinir-senha']);
  });

  it('não chama replaceState quando não há o que limpar', () => {
    const { e, replaced } = env('https://app.x/redefinir-senha');
    expect(takeLinkToken(e)).toBeNull();
    expect(replaced).toEqual([]);
  });

  it('convite: guarda na aba e recupera na volta do login, quando a URL já não tem o token', () => {
    const first = env('https://app.x/convites/aceitar#token=conv');
    expect(takeLinkToken(first.e, 'k')).toBe('conv');
    expect(first.stored).toEqual({ k: 'conv' });
    const back = env('https://app.x/convites/aceitar', first.stored);
    expect(takeLinkToken(back.e, 'k')).toBe('conv');
    // Sem chave de armazenamento (reset, verificação), nada é guardado.
    const reset = env('https://app.x/redefinir-senha#token=r');
    takeLinkToken(reset.e);
    expect(reset.stored).toEqual({});
  });
});
