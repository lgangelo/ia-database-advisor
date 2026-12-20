import { describe, expect, it } from 'vitest';
import { emailJobSchema, registerRequestSchema } from './index';

describe('contratos', () => {
  it('normaliza e-mail no cadastro e exige senha de 12+ caracteres', () => {
    const ok = registerRequestSchema.parse({
      email: '  Ana@Exemplo.COM ',
      password: 'senha-bem-longa',
      name: 'Ana',
    });
    expect(ok.email).toBe('ana@exemplo.com');
    expect(
      registerRequestSchema.safeParse({ email: 'a@b.co', password: 'curta', name: 'x' }).success,
    ).toBe(false);
  });

  it('job de e-mail usa pt-BR por padrão', () => {
    const job = emailJobSchema.parse({ template: 'email_verification', to: 'a@b.co', data: {} });
    expect(job.locale).toBe('pt-BR');
  });
});
