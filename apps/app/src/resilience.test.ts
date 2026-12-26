import { describe, expect, it, vi } from 'vitest';
import { allPages } from '@/lib/all-pages';
import { ApiClient, errorMessage } from '@/lib/api';
import { newestOnly } from '@/lib/latest';
import { auditActionLabel } from '@/lib/workspace';

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

describe('falha passageira não derruba a pessoa (T-152)', () => {
  it.each([502, 503, 429])('renovação com %i: mostra o erro e mantém a sessão', async (status) => {
    const expired = vi.fn();
    const client = new ApiClient({
      onSessionExpired: expired,
      fetch: async (url) =>
        String(url).endsWith('/auth/refresh') ? json(status, {}) : json(401, {}),
    });
    await expect(client.get('/me')).rejects.toMatchObject({ status });
    expect(expired).not.toHaveBeenCalled();
  });
  it('rede caída na renovação também mantém a sessão', async () => {
    const expired = vi.fn();
    const client = new ApiClient({
      onSessionExpired: expired,
      fetch: async (url) => {
        if (String(url).endsWith('/auth/refresh')) throw new TypeError('rede');
        return json(401, {});
      },
    });
    await expect(client.get('/me')).rejects.toBeInstanceOf(TypeError);
    expect(expired).not.toHaveBeenCalled();
  });
  it('todo pedido tem prazo, e o aviso diz que demorou', async () => {
    let signal: AbortSignal | null | undefined;
    const client = new ApiClient({
      fetch: async (_u, init) => ((signal = init?.signal), json(200, {})),
    });
    await client.get('/x');
    expect(signal).toBeInstanceOf(AbortSignal);
    expect(errorMessage(new DOMException('x', 'TimeoutError'))).toContain('demorou demais');
  });
});

describe('resposta lenta não sobrescreve a nova (T-152)', () => {
  it('descarta filtro antigo e resposta fora de ordem', () => {
    const start = newestOnly();
    const month = start('30d');
    const now = start('15m');
    expect(now()).toBe(true);
    expect(month()).toBe(false);
    const [a, b] = [start('15m'), start('15m')];
    expect(b()).toBe(true);
    expect(a()).toBe(false);
  });
  it('filtro antigo que chega antes também não aparece; atualização em curso não trava a tela', () => {
    const start = newestOnly();
    const month = start('30d');
    const now = start('15m');
    expect(month()).toBe(false);
    start('15m');
    expect(now()).toBe(true);
  });
});

describe('listas inteiras e nomes (T-152)', () => {
  it('segue o cursor até o fim', async () => {
    const seen: string[] = [];
    const all = await allPages<number>('/m', async (p) => {
      seen.push(p);
      return seen.length === 1
        ? { items: [1, 2], nextCursor: 'a b' }
        : { items: [3], nextCursor: null };
    });
    expect(all).toEqual([1, 2, 3]);
    expect(seen).toEqual(['/m?limit=100', '/m?limit=100&cursor=a%20b']);
  });
  it('painéis têm nome em Atividade', () => {
    for (const a of ['created', 'shared', 'unshared', 'removed'])
      expect(auditActionLabel(`panel.${a}`)).not.toContain('panel.');
  });
});
