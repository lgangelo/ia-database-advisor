import { Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import {
  AppError,
  FixedClock,
  REDACTED,
  createLogger,
  httpStatusForKind,
  isUuid,
  newId,
} from './index';

describe('newId (UUIDv7)', () => {
  it('gera UUID válido na versão 7', () => {
    const id = newId();
    expect(isUuid(id)).toBe(true);
    expect(id[14]).toBe('7');
  });

  it('é ordenável pelo tempo', () => {
    const a = newId(1_700_000_000_000);
    const b = newId(1_700_000_000_001);
    expect(a < b).toBe(true);
  });

  it('não repete em 10 mil gerações', () => {
    const ids = new Set(Array.from({ length: 10_000 }, () => newId()));
    expect(ids.size).toBe(10_000);
  });

  it('rejeita valores que não são UUID', () => {
    expect(isUuid('abc')).toBe(false);
    expect(isUuid(42)).toBe(false);
  });
});

describe('AppError', () => {
  it('carrega código estável, tipo e status sugerido', () => {
    const err = new AppError('not_found', 'ORG_NOT_FOUND', 'Organização não encontrada', {
      id: 'x',
    });
    expect(err.code).toBe('ORG_NOT_FOUND');
    expect(httpStatusForKind[err.kind]).toBe(404);
    expect(Object.isFrozen(err.details)).toBe(true);
  });
});

describe('FixedClock', () => {
  it('avança apenas quando mandado', () => {
    const clock = new FixedClock('2026-12-20T00:00:00Z');
    expect(clock.now().toISOString()).toBe('2026-12-20T00:00:00.000Z');
    clock.advance(1000);
    expect(clock.now().toISOString()).toBe('2026-12-20T00:00:01.000Z');
  });
});

describe('createLogger', () => {
  function capture() {
    const lines: Record<string, unknown>[] = [];
    const stream = new Writable({
      write(chunk, _enc, cb) {
        lines.push(JSON.parse(chunk.toString()));
        cb();
      },
    });
    return { lines, logger: createLogger({ name: 'test', destination: stream }) };
  }

  it('mascara campos sensíveis na raiz e aninhados', () => {
    const { lines, logger } = capture();
    logger.info(
      {
        password: 'p1',
        user: { email: 'a@b.c', token: 't1' },
        req: { headers: { authorization: 'Bearer x', cookie: 'c', 'set-cookie': 's' } },
      },
      'login',
    );
    const line = lines[0] as {
      password: string;
      user: { email: string; token: string };
      req: { headers: Record<string, string> };
    };
    expect(line.password).toBe(REDACTED);
    expect(line.user.token).toBe(REDACTED);
    expect(line.user.email).toBe('a@b.c');
    expect(line.req.headers.authorization).toBe(REDACTED);
    expect(line.req.headers.cookie).toBe(REDACTED);
    expect(line.req.headers['set-cookie']).toBe(REDACTED);
  });

  it('emite JSON com nível textual e nome do serviço', () => {
    const { lines, logger } = capture();
    logger.warn('atenção');
    expect(lines[0]).toMatchObject({ level: 'warn', service: 'test', msg: 'atenção' });
  });
});
