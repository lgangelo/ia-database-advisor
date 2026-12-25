import { describe, expect, it } from 'vitest';
import { blockingSessionSchema, clientTextSchema } from './blocking';

const session = {
  sessionId: '4242',
  user: 'app',
  program: 'psql',
  transactionOpenMs: 1000,
  idleInTransaction: true,
  blockedCount: 4,
};

describe('quem causa o bloqueio (T-123)', () => {
  it('texto do cliente: aceita nomes reais, recusa controle, invisíveis, vazio e longo', () => {
    const ok = ['psql', 'Relatório – fechamento', '<img src=x>', '日本語', '😀', 'a'.repeat(128)];
    for (const v of ok) expect(clientTextSchema.safeParse(v).success, v).toBe(true);
    const bad = [
      '',
      'a\nb',
      'a\u0000',
      'a\u001b[31m',
      'a\u202Eb',
      'a\u200bb',
      'a\u2028b',
      '\ud800',
    ];
    for (const v of [...bad, 'a'.repeat(129)])
      expect(clientTextSchema.safeParse(v).success, JSON.stringify(v)).toBe(false);
  });

  it('nunca texto de consulta, máquina ou IP: campo a mais recusa a sessão', () => {
    expect(blockingSessionSchema.safeParse(session).success).toBe(true);
    for (const k of ['query', 'host', 'hostname', 'clientAddr', 'ip'])
      expect(blockingSessionSchema.safeParse({ ...session, [k]: 'x' }).success, k).toBe(false);
  });

  it('sessão: número, sid,serial do Oracle ou null; ao menos uma sessão esperando', () => {
    for (const sessionId of ['7', '123,45678', null])
      expect(blockingSessionSchema.safeParse({ ...session, sessionId }).success).toBe(true);
    for (const sessionId of ['', '-2', 'a', '1;2'])
      expect(blockingSessionSchema.safeParse({ ...session, sessionId }).success).toBe(false);
    expect(blockingSessionSchema.safeParse({ ...session, blockedCount: 0 }).success).toBe(false);
  });
});
