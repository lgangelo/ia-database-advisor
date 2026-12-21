import { FixedClock } from '@advisor/core';
import { describe, expect, it } from 'vitest';
import { generateToken, hashPassword, hashToken, verifyPassword } from './crypto';
import { AccessTokenService } from './jwt';
import { AuthPolicy, pairLockoutSec } from './policy';

const SECRET = 'x'.repeat(40);

describe('crypto', () => {
  it('argon2id: verifica a senha certa e recusa a errada', async () => {
    const h = await hashPassword('senha-correta-123');
    expect(h.startsWith('$argon2id$')).toBe(true);
    expect(await verifyPassword(h, 'senha-correta-123')).toBe(true);
    expect(await verifyPassword(h, 'senha-errada-123')).toBe(false);
    expect(await verifyPassword('lixo', 'x')).toBe(false);
  });

  it('tokens são únicos e só o hash (determinístico) vai para o banco', () => {
    const a = generateToken();
    expect(a).not.toBe(generateToken());
    expect(a.length).toBeGreaterThanOrEqual(43);
    expect(hashToken(a)).toBe(hashToken(a));
    expect(hashToken(a)).not.toContain(a);
  });
});

describe('pairLockoutSec (bloqueio por conta + IP)', () => {
  it('sem atraso abaixo do limite; depois dobra a partir de 30 s até 15 min', () => {
    const delays = Array.from({ length: 13 }, (_, i) => pairLockoutSec(i));
    expect(delays).toEqual([0, 0, 0, 0, 0, 30, 60, 120, 240, 480, 900, 900, 900]);
    expect(AuthPolicy.maxFailedLogins).toBe(5);
  });

  it('não estoura com contadores enormes', () => {
    expect(pairLockoutSec(10_000)).toBe(AuthPolicy.pairLockoutMaxSec);
  });

  it('o teto global por conta é bem mais alto que o limite por IP', () => {
    expect(AuthPolicy.accountMaxFailedLogins).toBeGreaterThanOrEqual(
      10 * AuthPolicy.maxFailedLogins,
    );
  });
});

describe('AccessTokenService', () => {
  it('assina e valida', async () => {
    const svc = new AccessTokenService(SECRET, new FixedClock('2026-12-20T12:00:00Z'), 600);
    const token = await svc.sign({ userId: 'u1', sessionId: 's1' });
    expect(await svc.verify(token)).toEqual({ userId: 'u1', sessionId: 's1' });
  });

  it('recusa token expirado', async () => {
    const clock = new FixedClock('2026-12-20T12:00:00Z');
    const svc = new AccessTokenService(SECRET, clock, 600);
    const token = await svc.sign({ userId: 'u1', sessionId: 's1' });
    clock.advance(601_000);
    await expect(svc.verify(token)).rejects.toMatchObject({ code: 'AUTH_UNAUTHENTICATED' });
  });

  it('recusa token adulterado ou assinado com outro segredo', async () => {
    const clock = new FixedClock();
    const token = await new AccessTokenService(SECRET, clock, 600).sign({
      userId: 'u1',
      sessionId: 's1',
    });
    const other = new AccessTokenService('y'.repeat(40), clock, 600);
    await expect(other.verify(token)).rejects.toMatchObject({ code: 'AUTH_UNAUTHENTICATED' });
    const [h, , s] = token.split('.');
    const forged = `${h}.${Buffer.from('{"sub":"admin","sid":"s1"}').toString('base64url')}.${s}`;
    await expect(new AccessTokenService(SECRET, clock, 600).verify(forged)).rejects.toBeTruthy();
  });

  it('exige segredo de 32+ caracteres', () => {
    expect(() => new AccessTokenService('curto', new FixedClock(), 600)).toThrow();
  });
});
