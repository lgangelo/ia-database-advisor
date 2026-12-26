import 'reflect-metadata';
import { Writable } from 'node:stream';
import { AppError, createLogger, FixedClock } from '@advisor/core';
import { emailDeadLetterData, type EmailMessage, type EmailSender } from '@advisor/notifications';
import { UnrecoverableError } from 'bullmq';
import { describe, expect, it } from 'vitest';
import { loadWorkerConfig } from './config';
import {
  deadLetterEntry,
  deadLetterJobId,
  shouldDeadLetter,
  withDeadLetter,
  type DeadLetterEntry,
  type JobLike,
} from './dead-letter';
import { processEmailJob } from './processors/email.processor';
import { EmailWorker } from './processors/email.worker';
import { EMAIL_SENDER, LOGGER, QUEUE_METRICS, WORKER_CONFIG } from './tokens';

const silentLogger = createLogger({
  name: 'teste',
  destination: new Writable({ write: (_c, _e, cb) => cb() }),
});

const validJob = {
  template: 'email_verification',
  to: 'ana@exemplo.test',
  data: { name: 'Ana', verificationUrl: 'https://app.exemplo.test/verify?token=abc' },
};

function job(attemptsMade: number, attempts = 5): JobLike {
  return { id: '42', name: 'email_verification', data: validJob, attemptsMade, opts: { attempts } };
}

function fakeDlq() {
  const added: { name: string; data: DeadLetterEntry; opts?: { jobId?: string } }[] = [];
  return {
    added,
    dlq: {
      add: async (name: string, data: DeadLetterEntry, opts?: { jobId?: string }) => {
        added.push({ name, data, opts });
      },
    },
  };
}

describe('config do worker', () => {
  it('exige REDIS_URL e aplica padrões', () => {
    expect(() => loadWorkerConfig({})).toThrow(/REDIS_URL: obrigatória/);
    const cfg = loadWorkerConfig({ REDIS_URL: 'redis://:senha@redis:6379' });
    expect(cfg.EMAIL_WORKER_CONCURRENCY).toBe(5);
    expect(cfg.SHUTDOWN_TIMEOUT_MS).toBe(30_000);
    expect(cfg.LOG_LEVEL).toBe('info');
  });

  it('limite diário de alertas: vazio é sem limite, valor inválido não sobe', () => {
    const load = (v: string) =>
      loadWorkerConfig({ REDIS_URL: 'redis://redis:6379', ALERTS_EMAIL_DAILY_LIMIT_ORG: v });
    expect(load('').ALERTS_EMAIL_DAILY_LIMIT_ORG).toBeUndefined();
    expect(load('200').ALERTS_EMAIL_DAILY_LIMIT_ORG).toBe(200);
    for (const bad of ['0', '-1', 'muitos']) {
      expect(() => load(bad), bad).toThrow(/ALERTS_EMAIL_DAILY_LIMIT_ORG/);
    }
  });

  it('recusa URL que não é redis', () => {
    expect(() => loadWorkerConfig({ REDIS_URL: 'http://x' })).toThrow(/REDIS_URL/);
  });
});

describe('roteamento para a DLQ', () => {
  it('só encerra na última tentativa para falhas transitórias', () => {
    const err = new Error('SMTP indisponível');
    expect(shouldDeadLetter(job(0), err)).toBe(false);
    expect(shouldDeadLetter(job(3), err)).toBe(false);
    expect(shouldDeadLetter(job(4), err)).toBe(true); // 5ª execução
    expect(shouldDeadLetter({ attemptsMade: 0, opts: {} }, err)).toBe(true); // sem retry
  });

  it('falha permanente vai direto para a DLQ', () => {
    expect(shouldDeadLetter(job(0), new AppError('validation', 'x', 'inválido'))).toBe(true);
    expect(shouldDeadLetter(job(0), new UnrecoverableError('não repetir'))).toBe(true);
    expect(shouldDeadLetter(job(0), new AppError('unavailable', 'x', 'fora'))).toBe(false);
  });

  it('monta a entrada com motivo, tentativas e data', () => {
    const entry = deadLetterEntry(
      'notifications.email',
      job(4),
      new AppError('unavailable', 'smtp_down', 'SMTP indisponível'),
      new FixedClock('2026-12-20T12:00:00Z'),
    );
    expect(entry).toEqual({
      originalQueue: 'notifications.email',
      originalJobId: '42',
      name: 'email_verification',
      data: validJob,
      attemptsMade: 5,
      reason: { code: 'smtp_down', message: 'SMTP indisponível', permanent: false },
      failedAt: '2026-12-20T12:00:00.000Z',
    });
  });

  it('relança sem gravar na DLQ enquanto houver tentativas', async () => {
    const { dlq, added } = fakeDlq();
    const run = withDeadLetter(
      async () => {
        throw new Error('falhou');
      },
      { queueName: 'q', dlq, logger: silentLogger },
    );
    await expect(run(job(1))).rejects.toThrow('falhou');
    expect(added).toHaveLength(0);
  });

  it('id na DLQ é aceito pelo BullMQ: nunca numérico nem com ":"', () => {
    const id = deadLetterJobId('42');
    expect(Number.isInteger(Number(id))).toBe(false);
    expect(id).not.toContain(':');
    expect(deadLetterJobId('42')).toBe(id);
  });

  it('se a gravação na DLQ falhar, relança o erro original', async () => {
    const run = withDeadLetter(
      async () => {
        throw new Error('provedor fora');
      },
      {
        queueName: 'q',
        dlq: { add: async () => Promise.reject(new Error('redis fora')) },
        logger: silentLogger,
      },
    );
    await expect(
      run({ id: '1', name: 'n', data: {}, attemptsMade: 0, opts: { attempts: 1 } }),
    ).rejects.toThrow('provedor fora');
  });

  it('grava na DLQ (jobId do original) na última tentativa e relança', async () => {
    const { dlq, added } = fakeDlq();
    const run = withDeadLetter(
      async () => {
        throw new Error('falhou de novo');
      },
      { queueName: 'q', dlq, logger: silentLogger },
    );
    await expect(run(job(4))).rejects.toThrow('falhou de novo');
    expect(added).toHaveLength(1);
    expect(added[0]!.opts).toEqual({ jobId: 'dead-42' });
    expect(added[0]!.data.reason.message).toBe('falhou de novo');
  });

  it('DLQ de e-mail guarda só o template e o id do job, sem destinatário nem link', async () => {
    const { dlq, added } = fakeDlq();
    const run = withDeadLetter(
      async () => {
        throw new Error('provedor recusou');
      },
      {
        queueName: 'notifications.email',
        dlq,
        logger: silentLogger,
        entryData: emailDeadLetterData,
      },
    );
    await expect(run(job(4))).rejects.toThrow('provedor recusou');
    expect(added[0]!.data.data).toEqual({ template: 'email_verification' });
    expect(added[0]!.data.originalJobId).toBe('42');
    const raw = JSON.stringify(added[0]);
    expect(raw).not.toContain('token=abc');
    expect(raw).not.toContain('ana@exemplo.test');
  });

  it('falha de validação vira UnrecoverableError (BullMQ não repete)', async () => {
    const { dlq, added } = fakeDlq();
    const run = withDeadLetter((j) => processEmailJob(j.data, { send: async () => {} }), {
      queueName: 'q',
      dlq,
      logger: silentLogger,
    });
    const bad: JobLike = { ...job(0), data: { template: 'x' } };
    await expect(run(bad)).rejects.toBeInstanceOf(UnrecoverableError);
    expect(added[0]!.data.reason).toMatchObject({ code: 'email_job_invalid', permanent: true });
  });
});

describe('processor de e-mail', () => {
  it('valida, renderiza e envia pela porta', async () => {
    const sent: EmailMessage[] = [];
    const sender: EmailSender = { send: async (m) => void sent.push(m) };
    await processEmailJob(validJob, sender);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.subject).toContain('Confirme seu e-mail');
  });

  it('payload inválido não chega ao sender', async () => {
    const sent: EmailMessage[] = [];
    const sender: EmailSender = { send: async (m) => void sent.push(m) };
    await expect(processEmailJob({ ...validJob, to: 'x' }, sender)).rejects.toMatchObject({
      code: 'email_job_invalid',
    });
    expect(sent).toHaveLength(0);
  });
});

describe('módulo Nest', () => {
  it('EmailWorker declara as dependências por token explícito', () => {
    const tokens = (
      Reflect.getMetadata('self:paramtypes', EmailWorker) as { index: number; param: unknown }[]
    )
      .sort((a, b) => a.index - b.index)
      .map((p) => p.param);
    expect(tokens).toEqual([WORKER_CONFIG, LOGGER, EMAIL_SENDER, QUEUE_METRICS]);
  });
});
