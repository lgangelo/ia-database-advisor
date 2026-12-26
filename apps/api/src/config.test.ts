import { ConfigError } from '@advisor/config';
import { describe, expect, it } from 'vitest';
import { isSecureOrigin, loadApiConfig, openApiEnabled } from './config';

const base = {
  DATABASE_URL: 'postgres://u:p@localhost:5432/advisor',
  REDIS_URL: 'redis://localhost:6379',
  CORS_ORIGINS: 'https://app.exemplo.com',
  JWT_SECRET: 'segredo-de-teste-com-mais-de-32-caracteres',
  APP_URL: 'https://app.exemplo.com',
  AGENT_CREDENTIAL_KEY: Buffer.alloc(32, 7).toString('base64'),
};

function problems(env: Record<string, string>): { variable: string; problem: string }[] {
  try {
    loadApiConfig(env);
    return [];
  } catch (err) {
    if (err instanceof ConfigError) return [...err.issues];
    throw err;
  }
}

describe('config da API em produção', () => {
  it('aceita cookies Secure ("true" ou "auto") e origens https', () => {
    expect(problems({ ...base, NODE_ENV: 'production' })).toEqual([]);
    expect(problems({ ...base, NODE_ENV: 'production', COOKIE_SECURE: 'auto' })).toEqual([]);
  });

  it('recusa COOKIE_SECURE=false', () => {
    expect(problems({ ...base, NODE_ENV: 'production', COOKIE_SECURE: 'false' })).toEqual([
      { variable: 'COOKIE_SECURE', problem: expect.stringContaining('produção') },
    ]);
  });

  it('chave do Teams: vazia desliga o canal, tamanho errado não sobe e não ecoa', () => {
    const key = Buffer.alloc(32, 1).toString('base64');
    const load = (ALERT_WEBHOOK_KEY: string) => loadApiConfig({ ...base, ALERT_WEBHOOK_KEY });
    expect(load('').ALERT_WEBHOOK_KEY).toBeUndefined();
    expect(load(`${key},${key}`).ALERT_WEBHOOK_KEY).toBe(`${key},${key}`);
    const issues = problems({ ...base, ALERT_WEBHOOK_KEY: 'chave-curta' });
    expect(issues.map((i) => i.variable)).toEqual(['ALERT_WEBHOOK_KEY']);
    expect(JSON.stringify(issues)).not.toContain('chave-curta');
  });

  it('pagamento simulado só com confirmação explícita; o padrão é tudo desligado', () => {
    const prod = { ...base, NODE_ENV: 'production' };
    expect(loadApiConfig(prod)).toMatchObject({
      BILLING_PROVIDER: 'none',
      BILLING_NEW_ORGS: 'pilot',
    });
    expect(problems({ ...prod, BILLING_PROVIDER: 'fake' })).toEqual([
      { variable: 'BILLING_PROVIDER', problem: expect.stringContaining('BILLING_ALLOW_SIMULATED') },
    ]);
    expect(
      problems({ ...prod, BILLING_PROVIDER: 'fake', BILLING_ALLOW_SIMULATED: 'true' }),
    ).toEqual([]);
  });

  it('recusa origem CORS em http fora do loopback, sem ecoar o valor', () => {
    const issues = problems({
      ...base,
      NODE_ENV: 'production',
      CORS_ORIGINS: 'https://app.exemplo.com, http://app.exemplo.com',
    });
    expect(issues).toEqual([{ variable: 'CORS_ORIGINS', problem: expect.any(String) }]);
    expect(issues[0]!.problem).not.toContain('app.exemplo.com');
  });

  it('http em *.localhost continua aceito (entrada local da VM)', () => {
    expect(
      problems({ ...base, NODE_ENV: 'production', CORS_ORIGINS: 'http://app.localhost' }),
    ).toEqual([]);
  });

  it('fora de produção nada muda', () => {
    expect(
      problems({
        ...base,
        NODE_ENV: 'development',
        COOKIE_SECURE: 'false',
        CORS_ORIGINS: 'http://192.168.0.10:3000',
      }),
    ).toEqual([]);
  });

  it('isSecureOrigin', () => {
    expect(isSecureOrigin('https://a.b')).toBe(true);
    expect(isSecureOrigin('http://localhost:3000')).toBe(true);
    expect(isSecureOrigin('http://127.0.0.1')).toBe(true);
    expect(isSecureOrigin('http://localhost.exemplo.com')).toBe(false);
    expect(isSecureOrigin('http://a.b')).toBe(false);
    expect(isSecureOrigin('não é url')).toBe(false);
  });
});

describe('config da API: agentes', () => {
  it('token do comando de instalação vale 15 min por padrão, no máximo 1 h', () => {
    expect(loadApiConfig(base).AGENT_ENROLLMENT_TTL_SEC).toBe(900);
    expect(
      loadApiConfig({ ...base, AGENT_ENROLLMENT_TTL_SEC: '3600' }).AGENT_ENROLLMENT_TTL_SEC,
    ).toBe(3600);
    expect(problems({ ...base, AGENT_ENROLLMENT_TTL_SEC: '3601' })).toEqual([
      { variable: 'AGENT_ENROLLMENT_TTL_SEC', problem: expect.any(String) },
    ]);
  });

  it('URLs do comando de instalação: https, ou http só em localhost, em qualquer ambiente', () => {
    for (const NODE_ENV of ['production', 'development']) {
      for (const key of ['APP_URL', 'AGENT_INSTALL_BASE_URL', 'AGENT_API_URL']) {
        expect(problems({ ...base, NODE_ENV, [key]: 'https://get.exemplo.com' }), key).toEqual([]);
        expect(problems({ ...base, NODE_ENV, [key]: 'http://app.localhost' }), key).toEqual([]);
        expect(problems({ ...base, NODE_ENV, [key]: 'http://localhost:3000' }), key).toEqual([]);
        for (const bad of ['http://get.exemplo.com', 'http://evil.com#.localhost']) {
          expect(problems({ ...base, NODE_ENV, [key]: bad }), `${key}=${bad}`).toEqual([
            { variable: key, problem: expect.stringContaining('https') },
          ]);
        }
      }
    }
  });
});

describe('config da API: scripts do instalador (D-15)', () => {
  it('AGENT_INSTALLER_AVAILABLE=true sem AGENT_INSTALLER_DIR nem AGENT_INSTALL_BASE_URL é recusado', () => {
    expect(problems({ ...base, AGENT_INSTALLER_AVAILABLE: 'true' })).toEqual([
      {
        variable: 'AGENT_INSTALLER_DIR',
        problem: expect.stringContaining('AGENT_INSTALLER_AVAILABLE'),
      },
    ]);
    expect(
      problems({
        ...base,
        AGENT_INSTALLER_AVAILABLE: 'true',
        AGENT_INSTALLER_DIR: '/srv/agent-installer',
      }),
    ).toEqual([]);
    expect(
      problems({
        ...base,
        AGENT_INSTALLER_AVAILABLE: 'true',
        AGENT_INSTALL_BASE_URL: 'https://get.exemplo.com.br',
      }),
    ).toEqual([]);
    expect(problems(base)).toEqual([]);
  });
});

describe('config da API: OpenAPI (T-116)', () => {
  it('ligado fora de produção e desligado em produção quando não informado', () => {
    expect(openApiEnabled({ NODE_ENV: 'development', OPENAPI_ENABLED: undefined })).toBe(true);
    expect(openApiEnabled({ NODE_ENV: 'test', OPENAPI_ENABLED: undefined })).toBe(true);
    expect(openApiEnabled({ NODE_ENV: 'production', OPENAPI_ENABLED: undefined })).toBe(false);
  });
  it('o valor explícito vence o padrão', () => {
    expect(openApiEnabled({ NODE_ENV: 'production', OPENAPI_ENABLED: 'true' })).toBe(true);
    expect(openApiEnabled({ NODE_ENV: 'development', OPENAPI_ENABLED: 'false' })).toBe(false);
  });
});
