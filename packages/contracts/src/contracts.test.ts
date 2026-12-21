import { describe, expect, it } from 'vitest';
import {
  CONTROL_CHARS_MESSAGE,
  createOrganizationRequestSchema,
  emailJobSchema,
  registerRequestSchema,
  updateOrganizationRequestSchema,
} from './index';

describe('contratos', () => {
  it('recusa caracteres de controle nos nomes, que vão para o assunto dos e-mails', () => {
    const base = { email: 'a@b.co', password: 'senha-bem-longa' };
    for (const name of ['Ana\r\nBcc: x@y.z', 'Ana\u0000', 'A\tna', 'Ana\u2028Beto', 'A\u007fna']) {
      const res = registerRequestSchema.safeParse({ ...base, name });
      expect(res.success, JSON.stringify(name)).toBe(false);
      expect(res.error?.issues[0]?.message).toBe(CONTROL_CHARS_MESSAGE);
      expect(createOrganizationRequestSchema.safeParse({ name }).success).toBe(false);
      expect(updateOrganizationRequestSchema.safeParse({ name }).success).toBe(false);
    }
    // Espaços nas pontas continuam sendo aparados; acentos e emoji continuam aceitos.
    expect(registerRequestSchema.parse({ ...base, name: '  José Ñandú 🚀 \n' }).name).toBe(
      'José Ñandú 🚀',
    );
    expect(createOrganizationRequestSchema.parse({ name: 'Ação & Cia' }).name).toBe('Ação & Cia');
  });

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
