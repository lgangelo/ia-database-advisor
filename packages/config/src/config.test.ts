import { describe, expect, it } from 'vitest';
import { ConfigError, baseEnvSchema, csvSchema, loadConfig, postgresUrlSchema, z } from './index';

const schema = baseEnvSchema.extend({
  DATABASE_URL: postgresUrlSchema,
  CORS_ORIGINS: csvSchema,
  PORT: z.coerce.number().int().positive().default(3000),
});

describe('loadConfig', () => {
  it('retorna configuração tipada com defaults', () => {
    const cfg = loadConfig(schema, {
      DATABASE_URL: 'postgres://u:p@localhost:5432/db',
      CORS_ORIGINS: 'http://app.localhost, http://x.localhost',
    });
    expect(cfg.NODE_ENV).toBe('development');
    expect(cfg.LOG_LEVEL).toBe('info');
    expect(cfg.PORT).toBe(3000);
    expect(cfg.CORS_ORIGINS).toEqual(['http://app.localhost', 'http://x.localhost']);
  });

  it('lista todas as variáveis faltantes ou inválidas de uma vez', () => {
    try {
      loadConfig(schema, { DATABASE_URL: 'mysql://u:segredo@h/db', NODE_ENV: 'staging' });
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(ConfigError);
      const vars = (err as ConfigError).issues.map((i) => i.variable).sort();
      expect(vars).toEqual(['CORS_ORIGINS', 'DATABASE_URL', 'NODE_ENV']);
      expect((err as ConfigError).issues.find((i) => i.variable === 'CORS_ORIGINS')?.problem).toBe(
        'obrigatória',
      );
    }
  });

  it('nunca inclui o valor (possível segredo) na mensagem', () => {
    try {
      loadConfig(schema, { DATABASE_URL: 'mysql://u:segredo@h/db', CORS_ORIGINS: 'x' });
      expect.unreachable();
    } catch (err) {
      expect((err as Error).message).not.toContain('segredo');
    }
  });
});
