import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { AppError, createLogger, FixedClock } from '@advisor/core';
import type { EmailJob } from '@advisor/contracts';
import { afterEach, describe, expect, it } from 'vitest';
import {
  EMAIL_DLQ,
  EMAIL_JOB_OPTIONS,
  LINK_TOKEN_TEMPLATES,
  emailDeadLetterData,
  EMAIL_QUEUE,
  enqueueEmail,
  escapeHtml,
  FileEmailSender,
  renderEmail,
  type EmailQueue,
} from './index';

const verification: EmailJob = {
  template: 'email_verification',
  to: 'ana@exemplo.test',
  locale: 'pt-BR',
  data: { name: 'Ana', verificationUrl: 'https://app.exemplo.test/verify?token=abc&x=1' },
};

const invitation: EmailJob = {
  template: 'organization_invitation',
  to: 'bruno@exemplo.test',
  locale: 'pt-BR',
  data: {
    inviterName: 'Ana',
    organizationName: 'ACME <script>alert(1)</script>',
    invitationUrl: 'https://app.exemplo.test/invite?token=xyz',
    role: 'admin',
  },
};

describe('templates', () => {
  it('escapa os caracteres especiais de HTML', () => {
    expect(escapeHtml(`<a href="x">'&'</a>`)).toBe(
      '&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;',
    );
  });

  it('renderiza a verificação de e-mail em pt-BR, em texto e HTML', () => {
    const msg = renderEmail(verification);
    expect(msg.to).toBe('ana@exemplo.test');
    expect(msg.subject).toBe('Confirme seu e-mail no AI Database Advisor');
    expect(msg.text).toContain('Olá, Ana!');
    expect(msg.text).toContain('Confirmar e-mail: https://app.exemplo.test/verify?token=abc&x=1');
    expect(msg.html).toContain('<html lang="pt-BR">');
    // O link entra no atributo href escapado.
    expect(msg.html).toContain('href="https://app.exemplo.test/verify?token=abc&amp;x=1"');
  });

  it('renderiza a redefinição de senha com o link e o aviso de sessões', () => {
    const msg = renderEmail({
      template: 'password_reset',
      to: 'ana@exemplo.test',
      locale: 'pt-BR',
      data: { name: 'Ana', resetUrl: 'https://app.exemplo.test/redefinir-senha?token=abc' },
    });
    expect(msg.subject).toBe('Redefinição de senha no AI Database Advisor');
    expect(msg.text).toContain(
      'Definir nova senha: https://app.exemplo.test/redefinir-senha?token=abc',
    );
    expect(msg.text).toContain('1 hora');
    expect(msg.text).toContain('sessões abertas');
    expect(() =>
      renderEmail({
        template: 'password_reset',
        to: 'ana@exemplo.test',
        locale: 'pt-BR',
        data: { name: 'Ana', resetUrl: 'javascript:alert(1)' },
      }),
    ).toThrow(/Link do template inválido/);
  });

  it('escapa dados do job no HTML do convite e traduz o papel', () => {
    const msg = renderEmail(invitation);
    expect(msg.html).not.toContain('<script>');
    expect(msg.html).toContain('ACME &lt;script&gt;alert(1)&lt;/script&gt;');
    expect(msg.text).toContain('Ana convidou você para participar da organização ACME');
    expect(msg.text).toContain('como administrador.');
    expect(msg.subject).toContain('Convite para a organização');
  });

  it('recusa dados ausentes com erro de validação', () => {
    const job: EmailJob = { ...verification, data: { name: 'Ana' } };
    try {
      renderEmail(job);
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(AppError);
      expect((err as AppError).code).toBe('email_template_data_missing');
      expect((err as AppError).details).toMatchObject({ missing: ['verificationUrl'] });
    }
  });

  it('recusa links que não são http/https', () => {
    const job: EmailJob = {
      ...verification,
      data: { name: 'Ana', verificationUrl: 'javascript:alert(1)' },
    };
    expect(() => renderEmail(job)).toThrow(/Link do template inválido/);
  });
});

describe('enqueueEmail', () => {
  function fakeQueue() {
    const added: { name: string; data: EmailJob; opts: unknown }[] = [];
    const queue: EmailQueue = {
      add: async (name, data, opts) => {
        added.push({ name, data, opts });
        return { id: '1' };
      },
    };
    return { queue, added };
  }

  it('valida, aplica o locale padrão e a política de retry', async () => {
    const { queue, added } = fakeQueue();
    const { jobId } = await enqueueEmail(queue, {
      template: 'email_verification',
      to: 'ana@exemplo.test',
      data: { name: 'Ana', verificationUrl: 'https://x.test/v' },
    });
    expect(jobId).toBe('1');
    expect(added).toHaveLength(1);
    expect(added[0]!.name).toBe('email_verification');
    expect(added[0]!.data.locale).toBe('pt-BR');
    expect(added[0]!.opts).toMatchObject({ attempts: 5, backoff: { type: 'exponential' } });
  });

  it('jobs com link de token saem do Redis assim que concluem ou falham de vez', async () => {
    const { queue, added } = fakeQueue();
    for (const [template, data] of [
      ['email_verification', { name: 'Ana', verificationUrl: 'https://x.test/v#token=a' }],
      ['password_reset', { name: 'Ana', resetUrl: 'https://x.test/r#token=b' }],
      [
        'organization_invitation',
        { inviterName: 'Ana', organizationName: 'Org', invitationUrl: 'https://x.test/c#token=c' },
      ],
    ] as const) {
      await enqueueEmail(queue, { template, to: 'ana@exemplo.test', data });
      expect(LINK_TOKEN_TEMPLATES.has(template)).toBe(true);
    }
    for (const job of added) {
      expect(job.opts).toMatchObject({ attempts: 5, removeOnComplete: true, removeOnFail: true });
    }
  });

  it('emailDeadLetterData guarda só o template', () => {
    expect(
      emailDeadLetterData({ template: 'password_reset', to: 'a@b.c', data: { resetUrl: 'u' } }),
    ).toEqual({ template: 'password_reset' });
    expect(emailDeadLetterData(null)).toEqual({ template: undefined });
  });

  it('não enfileira job inválido e não ecoa os valores no erro', async () => {
    const { queue, added } = fakeQueue();
    const err = await enqueueEmail(queue, {
      template: 'desconhecido',
      to: 'nao-e-email',
      data: {},
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AppError);
    expect((err as AppError).code).toBe('email_job_invalid');
    expect(JSON.stringify((err as AppError).details)).not.toContain('nao-e-email');
    expect(added).toHaveLength(0);
  });

  it('nomes das filas seguem o contrato', () => {
    expect(EMAIL_QUEUE).toBe('notifications.email');
    expect(EMAIL_DLQ).toBe('notifications.email.dlq');
    expect(EMAIL_JOB_OPTIONS.attempts).toBe(5);
  });
});

describe('FileEmailSender', () => {
  let dir: string | undefined;
  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it('grava a mensagem em arquivo e loga só metadados', async () => {
    dir = await mkdtemp(join(tmpdir(), 'advisor-outbox-'));
    const lines: string[] = [];
    const destination = new Writable({
      write(chunk, _enc, cb) {
        lines.push(String(chunk));
        cb();
      },
    });
    const logger = createLogger({ name: 'teste', destination });
    const sender = new FileEmailSender({
      outboxDir: join(dir, 'sub'),
      logger,
      clock: new FixedClock('2026-12-20T10:00:00Z'),
    });
    const msg = renderEmail(verification);
    await sender.send(msg);

    const files = await readdir(join(dir, 'sub'));
    expect(files).toHaveLength(1);
    const saved = JSON.parse(await readFile(join(dir, 'sub', files[0]!), 'utf8'));
    expect(saved).toMatchObject({ ...msg, sentAt: '2026-12-20T10:00:00.000Z' });

    const log = lines.join('');
    expect(log).toContain('ana@exemplo.test');
    expect(log).not.toContain('token=abc'); // corpo (com link assinado) não vai para o log
  });
});

describe('aviso da assinatura', () => {
  const job = (data: Record<string, string>) => ({
    template: 'billing_notice' as const,
    to: 'ana@exemplo.test',
    locale: 'pt-BR' as const,
    data: { organizationName: 'Acme', billingUrl: 'https://x.test/orgs/1', ...data },
  });

  it('diz a data e, na simulação, que nada foi cobrado', () => {
    const real = renderEmail(job({ kind: 'past_due', date: '2027-02-28T12:00:00.000Z' }));
    expect(real.subject).toBe('Sua fatura está em atraso: Acme');
    expect(real.text).toContain('28 de fevereiro de 2027');
    expect(real.text).not.toContain('simulação');
    const fake = renderEmail(job({ kind: 'payment_confirmed', simulated: 'true' }));
    expect(fake.subject).toMatch(/^\[Simulação\]/);
    expect(fake.text).toContain('nenhuma cobrança real');
  });

  it('todo tipo de aviso tem texto; tipo desconhecido é recusado', () => {
    for (const kind of [
      'trial_ending',
      'trial_ended',
      'invoice_open',
      'payment_confirmed',
      'past_due',
      'suspended',
      'cancelled',
    ]) {
      expect(renderEmail(job({ kind })).subject).toContain('Acme');
    }
    expect(() => renderEmail(job({ kind: 'outro' }))).toThrow(/desconhecido/);
  });
});

describe('resumo mensal por e-mail (T-170)', () => {
  const data = {
    month: '2026-12',
    organizationName: 'Acme <b>',
    summaryUrl: 'https://x.test/orgs/1/resumo?mes=2026-12',
  };
  const job = (over: Record<string, string> = {}) => ({
    template: 'monthly_summary' as const,
    to: 'ana@exemplo.test',
    locale: 'pt-BR' as const,
    data: { ...data, ...over },
  });

  it('diz o mês, leva o link e explica como parar; nenhum outro dado entra', () => {
    const m = renderEmail(job({ bancos: 'ERP-PRODUCAO' }));
    expect(m.subject).toBe('Resumo de dezembro de 2026: Acme <b>');
    expect(m.text).toContain(data.summaryUrl);
    expect(m.text).toContain('desligue o envio');
    expect(m.html).toContain('Acme &lt;b&gt;');
    expect(m.text + m.html).not.toContain('ERP-PRODUCAO');
  });

  it('link que não é http é recusado', () => {
    expect(() => renderEmail(job({ summaryUrl: 'javascript:alert(1)' }))).toThrow();
  });
});
