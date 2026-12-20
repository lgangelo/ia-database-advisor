import { Writable } from 'node:stream';
import { createLogger } from '@advisor/core';
import { describe, expect, it } from 'vitest';
import {
  HttpMetrics,
  MetricDefinitionError,
  MetricsPusher,
  MetricsRegistry,
  QueueMetrics,
  UNMATCHED_ROUTE,
  importUrl,
  normalizeMethod,
  normalizeRoute,
  registerProcessMetrics,
  statusClass,
  type QueueCountsSource,
} from './index';

function memoryLogger() {
  const logs: Record<string, unknown>[] = [];
  const logger = createLogger({
    name: 'teste',
    destination: new Writable({
      write(chunk, _e, cb) {
        logs.push(JSON.parse(chunk.toString()));
        cb();
      },
    }),
  });
  return { logger, logs };
}

/** Linhas de amostra (sem # HELP/# TYPE). */
const samples = (text: string) => text.split('\n').filter((l) => l && !l.startsWith('#'));

describe('MetricsRegistry — formato Prometheus', () => {
  it('contador, gauge e histograma no formato de exposição', () => {
    const r = new MetricsRegistry();
    const c = r.counter({ name: 'x_total', help: 'contagem', labelNames: ['route'] });
    const g = r.gauge({ name: 'y', help: 'nível' });
    const h = r.histogram({ name: 'z_seconds', help: 'duração', buckets: [0.1, 1] });
    c.inc({ route: '/a' });
    c.inc({ route: '/a' }, 2);
    g.set(7);
    h.observe(0.05);
    h.observe(0.5);
    h.observe(3);
    const text = r.render();
    expect(text).toContain(
      '# HELP x_total contagem\n# TYPE x_total counter\nx_total{route="/a"} 3',
    );
    expect(text).toContain('# TYPE y gauge\ny 7');
    expect(text).toContain('z_seconds_bucket{le="0.1"} 1');
    expect(text).toContain('z_seconds_bucket{le="1"} 2');
    expect(text).toContain('z_seconds_bucket{le="+Inf"} 3');
    expect(text).toContain('z_seconds_sum 3.55');
    expect(text).toContain('z_seconds_count 3');
    expect(text.endsWith('\n')).toBe(true);
  });

  it('escapa aspas, barras e quebras de linha nos valores de rótulo', () => {
    const r = new MetricsRegistry();
    r.counter({ name: 'e_total', help: 'h', labelNames: ['route'] }).inc({ route: 'a"b\\c\nd' });
    expect(r.render()).toContain('e_total{route="a\\"b\\\\c\\nd"} 1');
  });

  it('recusa rótulos de identificador (cardinalidade alta)', () => {
    const r = new MetricsRegistry();
    for (const label of ['orgId', 'org_id', 'userId', 'user_id', 'requestId', 'id', 'jobId']) {
      expect(() => r.counter({ name: `m_${label}_total`, help: 'h', labelNames: [label] })).toThrow(
        MetricDefinitionError,
      );
    }
    expect(() =>
      r.counter({ name: 'ok_total', help: 'h', labelNames: ['route', 'queue'] }),
    ).not.toThrow();
  });

  it('recusa rótulos reservados, não declarados e métricas duplicadas', () => {
    const r = new MetricsRegistry();
    expect(() => r.gauge({ name: 'g1', help: 'h', labelNames: ['job'] })).toThrow(/reservado/);
    const c = r.counter({ name: 'c_total', help: 'h', labelNames: ['route'] });
    expect(() => c.inc({ outro: 'x' })).toThrow(/não declarado/);
    expect(() => r.counter({ name: 'c_total', help: 'h' })).toThrow(/duplicada/);
    expect(() => c.inc({ route: '/' }, -1)).toThrow(RangeError);
  });

  it('teto de séries: o excedente é descartado e contado', () => {
    const r = new MetricsRegistry();
    const c = r.counter({ name: 'lim_total', help: 'h', labelNames: ['route'], maxSeries: 2 });
    for (const route of ['/a', '/b', '/c', '/d']) c.inc({ route });
    const lines = samples(r.render());
    expect(lines.filter((l) => l.startsWith('lim_total'))).toHaveLength(2);
    expect(lines).toContain('advisor_metrics_dropped_samples_total{metric="lim_total"} 2');
  });

  it('collect roda coletores e isola o que falhar', async () => {
    const r = new MetricsRegistry();
    const g = r.gauge({ name: 'amostrado', help: 'h' });
    const errors: unknown[] = [];
    r.addCollector(() => {
      throw new Error('quebrou');
    });
    r.addCollector(async () => g.set(42));
    const text = await r.collect((e) => errors.push(e));
    expect(text).toContain('amostrado 42');
    expect(errors).toHaveLength(1);
  });
});

describe('HttpMetrics — rótulos sem cardinalidade alta', () => {
  it('normaliza rota: usa o modelo e troca ids por :id', () => {
    expect(normalizeRoute('/api/v1/orgs/:orgId/members')).toBe('/api/v1/orgs/:orgId/members');
    expect(normalizeRoute('/api/v1/orgs/0193f5a2-7c1e-7b3a-9f00-1234567890ab/members')).toBe(
      '/api/v1/orgs/:id/members',
    );
    expect(normalizeRoute('/x/12345?token=abc')).toBe('/x/:id');
    expect(normalizeRoute('/convite/AbCdEfGhIjKlMnOpQrStUvWxYz012345')).toBe('/convite/:id');
    expect(normalizeRoute(undefined)).toBe(UNMATCHED_ROUTE);
    expect(normalizeMethod('get')).toBe('GET');
    expect(normalizeMethod('PROPFIND')).toBe('OTHER');
    expect(statusClass(404)).toBe('4xx');
  });

  it('registra contagem por status e latência por classe de status', () => {
    const r = new MetricsRegistry();
    const m = new HttpMetrics(r);
    m.observe({ method: 'GET', route: '/api/v1/orgs/:orgId', status: 200, durationSeconds: 0.02 });
    m.observe({ method: 'GET', route: '/api/v1/orgs/:orgId', status: 404, durationSeconds: 0.01 });
    m.observe({ method: 'GET', route: undefined, status: 404, durationSeconds: 0.001 });
    const text = r.render();
    expect(text).toContain(
      'advisor_http_requests_total{method="GET",route="/api/v1/orgs/:orgId",status="200"} 1',
    );
    expect(text).toContain(
      `advisor_http_requests_total{method="GET",route="${UNMATCHED_ROUTE}",status="404"} 1`,
    );
    expect(text).toContain(
      'advisor_http_request_duration_seconds_count{method="GET",route="/api/v1/orgs/:orgId",status_class="2xx"} 1',
    );
  });
});

describe('QueueMetrics', () => {
  const source = (name: string, counts: Record<string, number>): QueueCountsSource => ({
    name,
    getJobCounts: async () => counts,
  });

  it('amostra o backlog de cada fila (DLQ inclusa) e registra duração e DLQ', async () => {
    const r = new MetricsRegistry();
    const q = new QueueMetrics(r);
    q.watch(source('notifications.email', { waiting: 3, active: 1, failed: 2 }));
    q.watch(source('notifications.email.dlq', { waiting: 5 }));
    q.jobFinished('notifications.email', 'completed', { processedOn: 1_000, finishedOn: 1_250 });
    q.jobFinished('notifications.email', 'failed', undefined);
    q.jobDeadLettered('notifications.email');
    const text = await r.collect();
    expect(text).toContain('advisor_queue_jobs{queue="notifications.email",state="waiting"} 3');
    expect(text).toContain('advisor_queue_jobs{queue="notifications.email",state="delayed"} 0');
    expect(text).toContain('advisor_queue_jobs{queue="notifications.email.dlq",state="waiting"} 5');
    expect(text).toContain(
      'advisor_queue_jobs_processed_total{queue="notifications.email",outcome="failed"} 1',
    );
    expect(text).toContain(
      'advisor_queue_job_duration_seconds_sum{queue="notifications.email",outcome="completed"} 0.25',
    );
    expect(text).toContain('advisor_queue_dead_lettered_total{queue="notifications.email"} 1');
  });

  it('fila com erro não impede as outras; unwatch para de amostrar', async () => {
    const r = new MetricsRegistry();
    const q = new QueueMetrics(r);
    const broken: QueueCountsSource = {
      name: 'quebrada',
      getJobCounts: async () => {
        throw new Error('redis fora');
      },
    };
    q.watch(broken);
    q.watch(source('boa', { waiting: 1 }));
    await expect(q.sample()).rejects.toThrow(/contagens de fila/);
    expect(r.render()).toContain('advisor_queue_jobs{queue="boa",state="waiting"} 1');
    q.unwatch(broken);
    await expect(q.sample()).resolves.toBeUndefined();
  });
});

describe('métricas do processo', () => {
  it('memória e horário de início', async () => {
    const r = new MetricsRegistry();
    const handle = registerProcessMetrics(r);
    const text = await r.collect();
    handle.stop();
    expect(text).toMatch(/advisor_process_resident_memory_bytes \d+/);
    expect(text).toMatch(/advisor_process_start_time_seconds \d+/);
  });
});

describe('MetricsPusher', () => {
  it('URL de importação com job e instance como rótulos extras', () => {
    expect(importUrl('http://victoriametrics:8428', 'api', 'abc123')).toBe(
      'http://victoriametrics:8428/api/v1/import/prometheus?extra_label=job%3Dapi&extra_label=instance%3Dabc123',
    );
  });

  it('envia o texto das métricas por POST', async () => {
    const r = new MetricsRegistry();
    r.gauge({ name: 'g', help: 'h' }).set(1);
    const calls: { url: string; body: string; method: string }[] = [];
    const { logger } = memoryLogger();
    const pusher = new MetricsPusher({
      registry: r,
      url: 'http://vm:8428',
      job: 'worker',
      instance: 'i1',
      logger,
      fetch: async (url, init) => {
        calls.push({ url, body: init.body, method: init.method });
        return { ok: true, status: 204 };
      },
    });
    expect(await pusher.push()).toBe(true);
    expect(calls[0]!.method).toBe('POST');
    expect(calls[0]!.url).toContain('extra_label=job%3Dworker');
    expect(calls[0]!.body).toContain('g 1');
  });

  it('falha de envio não lança; avisa uma vez, sem a URL, e avisa a recuperação', async () => {
    const r = new MetricsRegistry();
    const { logger, logs } = memoryLogger();
    let up = false;
    const pusher = new MetricsPusher({
      registry: r,
      url: 'http://usuario:senha@vm:8428',
      job: 'api',
      instance: 'i1',
      logger,
      fetch: async () => {
        if (!up) throw new Error('fetch failed');
        return { ok: true, status: 204 };
      },
    });
    expect(await pusher.push()).toBe(false);
    expect(await pusher.push()).toBe(false);
    up = true;
    expect(await pusher.push()).toBe(true);
    const msgs = logs.map((l) => l.msg);
    expect(msgs.filter((m) => m === 'falha ao enviar métricas; tentando de novo')).toHaveLength(1);
    expect(msgs).toContain('envio de métricas restabelecido');
    expect(JSON.stringify(logs)).not.toContain('senha');
  });

  it('status de erro do VictoriaMetrics conta como falha', async () => {
    const { logger } = memoryLogger();
    const pusher = new MetricsPusher({
      registry: new MetricsRegistry(),
      url: 'http://vm:8428',
      job: 'api',
      instance: 'i1',
      logger,
      fetch: async () => ({ ok: false, status: 400 }),
    });
    expect(await pusher.push()).toBe(false);
  });

  it('stop faz um último envio', async () => {
    const { logger } = memoryLogger();
    let count = 0;
    const pusher = new MetricsPusher({
      registry: new MetricsRegistry(),
      url: 'http://vm:8428',
      job: 'api',
      instance: 'i1',
      intervalMs: 60_000,
      logger,
      fetch: async () => {
        count++;
        return { ok: true, status: 204 };
      },
    });
    pusher.start();
    await pusher.stop();
    expect(count).toBe(2); // o envio inicial do start + o final do stop
  });
});
