import { describe, expect, it } from 'vitest';
import { recordAudit } from './index';

describe('recordAudit', () => {
  it('grava o evento com parâmetros posicionais', async () => {
    const calls: unknown[][] = [];
    const client = { query: async (_sql: string, params: unknown[]) => void calls.push(params) };
    await recordAudit(client as never, {
      actorType: 'user',
      action: 'auth.login',
      metadata: { method: 'password' },
    });
    expect(calls[0]![2]).toBe('user');
    expect(calls[0]![4]).toBe('auth.login');
    expect(calls[0]![9]).toBe('{"method":"password"}');
  });

  it('recusa metadata com campo sensível', async () => {
    const client = { query: async () => undefined };
    await expect(
      recordAudit(client as never, {
        actorType: 'user',
        action: 'x',
        metadata: { refreshToken: 'abc' },
      }),
    ).rejects.toThrow(/sensível/);
  });
});
