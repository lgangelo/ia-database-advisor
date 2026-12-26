import { Writable } from 'node:stream';
import { createLogger } from '@advisor/core';
import { renderEmail } from '@advisor/notifications';
import { afterEach, describe, expect, it } from 'vitest';
import { loadWorkerConfig } from '../config';
import { MonthlySummaryScheduler, summaryEmailJob } from './monthly-summary.scheduler';

const lines: { level: string; msg: string }[] = [];
const logger = createLogger({
  name: 'teste',
  destination: new Writable({
    write: (c, _e, cb) => {
      lines.push(JSON.parse(c.toString()));
      cb();
    },
  }),
});
const config = loadWorkerConfig({ REDIS_URL: 'redis://localhost:6379' });
const nothing = { days: 0, failedDays: 0, closed: [], emails: 0 };
let scheduler: MonthlySummaryScheduler | undefined;
afterEach(async () => {
  await scheduler?.onApplicationShutdown();
  lines.length = 0;
});

describe('agendador do resumo mensal', () => {
  it('sem banco, métricas ou URL do app fica desligado e avisa', () => {
    scheduler = new MonthlySummaryScheduler(config, logger);
    scheduler.onApplicationBootstrap();
    expect(lines.some((l) => l.msg.includes('resumo mensal desligado'))).toBe(true);
  });

  it('uma rodada por vez; a falha é registrada e a próxima funciona', async () => {
    let runs = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    scheduler = new MonthlySummaryScheduler(config, logger);
    scheduler.start({
      runOnce: async () => {
        runs++;
        await gate;
        if (runs === 1) throw new Error('banco fora');
        return nothing;
      },
    });
    void scheduler.runOnce();
    expect(runs).toBe(1);
    release();
    await scheduler.runOnce();
    expect(lines.some((l) => l.msg === 'falha no resumo mensal')).toBe(true);
    await scheduler.runOnce();
    expect(runs).toBe(2);
  });

  it('migration pendente é aviso, não erro', async () => {
    scheduler = new MonthlySummaryScheduler(config, logger);
    scheduler.start({
      runOnce: () => Promise.reject(Object.assign(new Error('não existe'), { code: '42883' })),
    });
    await scheduler.runOnce();
    expect(lines.find((l) => l.msg.includes('migration 0018'))?.level).toBe('warn');
  });

  it('o e-mail leva só o link; o id se repete para o mesmo mês e pessoa', () => {
    const e = {
      orgId: '0193f6c2-0000-7000-8000-00000000000a',
      userId: '0193f6c2-0000-7000-8000-0000000000a1',
      organizationName: 'Acme',
      month: '2026-12',
      to: 'ana@exemplo.test',
    };
    const { job, jobId } = summaryEmailJob(e, 'https://app.exemplo.test/');
    expect(jobId).toBe(summaryEmailJob(e, 'https://outro.test').jobId);
    expect(jobId).not.toContain(':');
    expect(job.data).toEqual({
      month: '2026-12',
      organizationName: 'Acme',
      summaryUrl: `https://app.exemplo.test/orgs/${e.orgId}/resumo?mes=2026-12`,
    });
    expect(renderEmail({ ...job, locale: 'pt-BR' }).subject).toBe(
      'Resumo de dezembro de 2026: Acme',
    );
  });
});
