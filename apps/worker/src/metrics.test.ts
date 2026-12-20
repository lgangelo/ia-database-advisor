import 'reflect-metadata';
import { Writable } from 'node:stream';
import { createLogger } from '@advisor/core';
import { MetricsRegistry, QueueMetrics } from '@advisor/monitoring';
import { describe, expect, it } from 'vitest';
import { withDeadLetter } from './dead-letter';
import { MetricsLifecycle } from './metrics.lifecycle';
import { METRICS_PUSHER } from './tokens';
import { loadWorkerConfig } from './config';

const silentLogger = createLogger({
  name: 'teste',
  destination: new Writable({ write: (_c, _e, cb) => cb() }),
});

describe('métricas do worker (E01-24)', () => {
  it('envio desligado por padrão; METRICS_PUSH_URL só aceita http(s)', () => {
    const base = { REDIS_URL: 'redis://:s@redis:6379' };
    const cfg = loadWorkerConfig(base);
    expect(cfg.METRICS_PUSH_URL).toBeUndefined();
    expect(cfg.METRICS_PUSH_INTERVAL_MS).toBe(15_000);
    expect(
      loadWorkerConfig({ ...base, METRICS_PUSH_URL: 'http://victoriametrics:8428' })
        .METRICS_PUSH_URL,
    ).toBe('http://victoriametrics:8428');
    expect(() => loadWorkerConfig({ ...base, METRICS_PUSH_URL: 'redis://x' })).toThrow(
      /METRICS_PUSH_URL/,
    );
  });

  it('job que vai para a DLQ incrementa advisor_queue_dead_lettered_total', async () => {
    const registry = new MetricsRegistry();
    const metrics = new QueueMetrics(registry);
    const run = withDeadLetter(
      async () => {
        throw new Error('falhou');
      },
      {
        queueName: 'notifications.email',
        dlq: { add: async () => undefined },
        logger: silentLogger,
        onDeadLettered: () => metrics.jobDeadLettered('notifications.email'),
      },
    );
    await expect(
      run({ id: '7', name: 'n', data: {}, attemptsMade: 0, opts: { attempts: 1 } }),
    ).rejects.toThrow('falhou');
    expect(registry.render()).toContain(
      'advisor_queue_dead_lettered_total{queue="notifications.email"} 1',
    );
  });

  it('falha que ainda será repetida não conta como DLQ', async () => {
    let called = 0;
    const run = withDeadLetter(
      async () => {
        throw new Error('falhou');
      },
      {
        queueName: 'q',
        dlq: { add: async () => undefined },
        logger: silentLogger,
        onDeadLettered: () => called++,
      },
    );
    await expect(
      run({ id: '7', name: 'n', data: {}, attemptsMade: 0, opts: { attempts: 3 } }),
    ).rejects.toThrow();
    expect(called).toBe(0);
  });

  it('ciclo de vida: liga o envio na partida e faz o último envio no encerramento', async () => {
    const events: string[] = [];
    const lifecycle = new MetricsLifecycle({
      start: () => events.push('start'),
      stop: async () => {
        events.push('stop');
      },
    });
    lifecycle.onApplicationBootstrap();
    await lifecycle.onApplicationShutdown();
    expect(events).toEqual(['start', 'stop']);
    // Sem pusher (METRICS_PUSH_URL ausente) não faz nada.
    const off = new MetricsLifecycle(null);
    off.onApplicationBootstrap();
    await expect(off.onApplicationShutdown()).resolves.toBeUndefined();
  });

  it('MetricsLifecycle recebe o pusher por token explícito', () => {
    const tokens = (
      Reflect.getMetadata('self:paramtypes', MetricsLifecycle) as { param: unknown }[]
    ).map((p) => p.param);
    expect(tokens).toEqual([METRICS_PUSHER]);
  });
});
