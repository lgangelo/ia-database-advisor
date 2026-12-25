import { createLogger, FixedClock } from '@advisor/core';
import {
  EntitlementService,
  pilotPolicyFromConfig,
  StaticPolicySource,
} from '@advisor/entitlements';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import {
  IngestionService,
  MemoryCounterStore,
  MemoryMetricsWriter,
  MemorySeriesLimiter,
  seriesKey,
  VictoriaMetricsWriter,
} from './index';
import { validateBatchAgainstCatalog } from './ingestion.service';
import { OBJECT_SERIES_PER_DATABASE, telemetryBatchSchema } from '@advisor/contracts';

const ORG = '0193f6c2-0000-7000-8000-00000000000a';
const AGENT = '0193f6c2-0000-7000-8000-0000000000a1';
const INSTANCE = '0193f6a0-1111-7222-8333-444455556666';
const OTHER_INSTANCE = '0193f6a0-1111-7222-8333-999999999999';

/** Pool falso: só os comandos que a ingestão usa. Guarda os recibos como o PostgreSQL guardaria. */
function fakePool(removed: readonly string[] = []) {
  const receipts = new Map<string, string>();
  const sql: string[] = [];
  const calls: { text: string; params: unknown[] }[] = [];
  const client = {
    query: async (text: string, params: unknown[] = []) => {
      sql.push(text);
      calls.push({ text, params });
      if (/deleted_at IS NOT NULL AND id = ANY/.test(text)) {
        const asked = params[1] as string[];
        return { rows: removed.filter((id) => asked.includes(id)).map((id) => ({ id })) };
      }
      if (/FROM database_instances/.test(text)) {
        return {
          rows: [
            {
              id: INSTANCE,
              agent_id: AGENT,
              name: 'ERP',
              engine: 'sqlserver',
              environment: 'production',
              collection_interval_seconds: null,
              created_at: new Date(),
            },
          ],
        };
      }
      if (/INSERT INTO ingestion_batches/.test(text)) {
        const key = `${params[0]}:${params[1]}`;
        if (receipts.has(key)) return { rows: [] };
        receipts.set(key, 'received');
        return { rows: [{ batch_id: params[1] }] };
      }
      if (/SELECT status FROM ingestion_batches/.test(text)) {
        return { rows: [{ status: receipts.get(`${params[0]}:${params[1]}`) }] };
      }
      if (/UPDATE ingestion_batches SET status = 'stored'/.test(text)) {
        receipts.set(`${params[0]}:${params[1]}`, 'stored');
      }
      return { rows: [] };
    },
    release: () => undefined,
  };
  return { pool: { connect: async () => client } as unknown as pg.Pool, sql, calls, receipts };
}

function setup(policy?: string, removed: readonly string[] = []) {
  const { pool, receipts, calls } = fakePool(removed);
  const writer = new MemoryMetricsWriter();
  const clock = new FixedClock('2026-12-20T14:01:00Z');
  const service = new IngestionService({
    pool,
    clock,
    logger: createLogger({ name: 'teste', level: 'silent' }),
    entitlements: new EntitlementService(new StaticPolicySource(pilotPolicyFromConfig(policy))),
    writer,
    counters: new MemoryCounterStore(() => clock.now().getTime()),
    series: new MemorySeriesLimiter(),
  });
  return { service, writer, receipts, calls };
}

function batch(
  overrides: Record<string, unknown> = {},
  labels: Record<string, string> = { database: 'erp' },
) {
  return {
    schemaVersion: 1,
    batchId: '0193f6c3-aaaa-7bbb-8ccc-dddddddddddd',
    sentAt: '2026-12-20T14:00:05Z',
    agentVersion: '0.1.0',
    items: [
      {
        instanceRef: INSTANCE,
        collector: 'sqlserver.sessions',
        collectedAt: '2026-12-20T14:00:00Z',
        metrics: [
          { name: 'db_active_sessions', type: 'gauge', value: 12, unit: 'sessions', labels },
          { name: 'db_deadlocks_total', type: 'counter', value: 41, unit: 'count', labels: {} },
        ],
      },
    ],
    ...overrides,
  };
}

const agent = { agentId: AGENT, orgId: ORG };

describe('ingestão de telemetria (E09-06)', () => {
  it('grava no VM com rótulos injetados pelo servidor (organização, agente, banco, engine)', async () => {
    const { service, writer } = setup();
    const res = await service.ingest(agent, batch());
    expect(res).toEqual({
      schemaVersion: 1,
      batchId: batch().batchId,
      duplicate: false,
      samples: 2,
      droppedSamples: 0,
    });
    expect(writer.written[0]).toEqual({
      metric: {
        __name__: 'db_active_sessions',
        database: 'erp',
        organization_id: ORG,
        agent_id: AGENT,
        instance_id: INSTANCE,
        engine: 'sqlserver',
        environment: 'production',
        collector: 'sqlserver.sessions',
      },
      values: [12],
      timestamps: [Date.parse('2026-12-20T14:00:00Z')],
    });
  });

  it('coleta válida (E08-01): db_up = 1 gravado marca a primeira e a última coleta do banco', async () => {
    const up = (collectedAt: string, value: number) => ({
      instanceRef: INSTANCE,
      collector: 'sqlserver.instance',
      collectedAt,
      metrics: [{ name: 'db_up', type: 'gauge', value, unit: 'bool', labels: {} }],
    });
    const { service, calls } = setup();
    await service.ingest(
      agent,
      batch({ items: [up('2026-12-20T14:00:30Z', 1), up('2026-12-20T13:59:30Z', 1)] }),
    );
    const marks = calls.filter((c) => /UPDATE database_instances/.test(c.text));
    expect(marks).toHaveLength(1);
    expect(marks[0]!.text).toMatch(/first_collection_at = LEAST/);
    expect(marks[0]!.params).toEqual([
      INSTANCE,
      AGENT,
      new Date('2026-12-20T13:59:30Z'),
      new Date('2026-12-20T14:00:30Z'),
    ]);

    // db_up = 0 (banco fora) ou só outras métricas: não é coleta válida.
    const other = setup();
    await other.service.ingest(agent, batch({ items: [up('2026-12-20T14:00:30Z', 0)] }));
    await other.service.ingest(agent, batch({ batchId: '0193f6c3-aaaa-7bbb-8ccc-eeeeeeeeeeee' }));
    expect(other.calls.some((c) => /UPDATE database_instances/.test(c.text))).toBe(false);
  });

  it('coleta válida só conta depois de gravada: falha no VM não marca o banco', async () => {
    const { service, writer, calls } = setup();
    writer.failNext = 1;
    await expect(
      service.ingest(
        agent,
        batch({
          items: [
            {
              instanceRef: INSTANCE,
              collector: 'sqlserver.instance',
              collectedAt: '2026-12-20T14:00:00Z',
              metrics: [{ name: 'db_up', type: 'gauge', value: 1, unit: 'bool', labels: {} }],
            },
          ],
        }),
      ),
    ).rejects.toMatchObject({ code: 'TELEMETRY_STORAGE_UNAVAILABLE' });
    expect(calls.some((c) => /UPDATE database_instances/.test(c.text))).toBe(false);
  });

  it('banco removido no app: telemetria dele descartada, o resto do lote é gravado', async () => {
    const { service, writer } = setup(undefined, [OTHER_INSTANCE]);
    const removedItem = {
      ...batch().items[0]!,
      instanceRef: OTHER_INSTANCE,
      metrics: [{ name: 'db_up', type: 'gauge', value: 1, unit: 'bool', labels: {} }],
    };
    const res = await service.ingest(agent, batch({ items: [...batch().items, removedItem] }));
    expect(res).toMatchObject({ duplicate: false, samples: 2, droppedSamples: 1 });
    expect(writer.written.every((w) => w.metric.instance_id === INSTANCE)).toBe(true);

    // Só ele no lote: aceito (202), nada gravado; banco que nunca foi do agente segue 422.
    const only = setup(undefined, [OTHER_INSTANCE]);
    const r2 = await only.service.ingest(agent, batch({ items: [removedItem] }));
    expect(r2).toMatchObject({ samples: 0, droppedSamples: 1 });
    expect(only.writer.written).toHaveLength(0);
    expect(only.calls.some((c) => /UPDATE database_instances/.test(c.text))).toBe(false);
    await expect(
      setup().service.ingest(agent, batch({ items: [removedItem] })),
    ).rejects.toMatchObject({
      code: 'TELEMETRY_UNKNOWN_INSTANCE',
    });
  });

  it('idempotência: o mesmo batchId não é gravado duas vezes', async () => {
    const { service, writer } = setup();
    await service.ingest(agent, batch());
    const again = await service.ingest(agent, batch());
    expect(again.duplicate).toBe(true);
    expect(writer.written).toHaveLength(2);
  });

  it('falha no VM → 503 e o reenvio com o mesmo batchId grava', async () => {
    const { service, writer, receipts } = setup();
    writer.failNext = 1;
    await expect(service.ingest(agent, batch())).rejects.toMatchObject({
      code: 'TELEMETRY_STORAGE_UNAVAILABLE',
      kind: 'unavailable',
    });
    expect([...receipts.values()]).toEqual(['received']);
    const retry = await service.ingest(agent, batch());
    expect(retry).toMatchObject({ duplicate: false, samples: 2 });
    expect([...receipts.values()]).toEqual(['stored']);
  });

  it('isolamento: banco que não é deste agente (ou de outra organização) → 422, nada gravado', async () => {
    const { service, writer } = setup();
    const b = batch();
    b.items[0]!.instanceRef = OTHER_INSTANCE;
    await expect(service.ingest(agent, b)).rejects.toMatchObject({
      code: 'TELEMETRY_UNKNOWN_INSTANCE',
      kind: 'unprocessable',
    });
    expect(writer.written).toEqual([]);
  });

  it('isolamento: rótulo reservado (organization_id) é recusado já no contrato', async () => {
    const { service, writer } = setup();
    await expect(
      service.ingest(agent, batch({}, { organization_id: 'outra-org' })),
    ).rejects.toMatchObject({ code: 'TELEMETRY_INVALID' });
    expect(writer.written).toEqual([]);
  });

  it('catálogo: métrica desconhecida, rótulo não permitido ou unidade errada → 422', async () => {
    const { service } = setup();
    const unknown = batch();
    unknown.items[0]!.metrics[0]!.name = 'db_inventada';
    await expect(service.ingest(agent, unknown)).rejects.toMatchObject({
      code: 'TELEMETRY_INVALID',
    });
    await expect(service.ingest(agent, batch({}, { schema: 'dbo' }))).rejects.toMatchObject({
      details: {
        errors: [
          expect.objectContaining({ message: expect.stringContaining('label_not_allowed') }),
        ],
      },
    });
  });

  it('cardinalidade por objeto: mais que o top N de tabelas por banco num item → recusado (T-99)', () => {
    const table = (db: string, t: string) => ({
      name: 'db_table_live_rows',
      type: 'gauge' as const,
      value: 1,
      unit: 'count' as const,
      labels: { database: db, table: t },
    });
    const b = batch();
    const metrics = b.items[0]!.metrics as unknown[];
    for (let i = 0; i < OBJECT_SERIES_PER_DATABASE; i++) {
      metrics.push(table('erp', `public.t${i}`), table('bi', `public.t${i}`));
    }
    const pg = () => 'postgresql' as const;
    expect(validateBatchAgainstCatalog(telemetryBatchSchema.parse(b), pg)).toEqual([]);
    metrics.push(table('erp', 'public.extra'));
    expect(validateBatchAgainstCatalog(telemetryBatchSchema.parse(b), pg)).toEqual([
      {
        path: 'items.0.metrics',
        message: expect.stringContaining(
          'cardinality_exceeded: db_table_live_rows tem 21 séries no banco erp',
        ),
      },
    ]);
  });

  it('janela de tempo: amostra no futuro ou com mais de 7 dias → 422', async () => {
    const { service } = setup();
    const future = batch();
    future.items[0]!.collectedAt = '2026-12-20T14:10:00Z';
    await expect(service.ingest(agent, future)).rejects.toMatchObject({
      code: 'TELEMETRY_INVALID',
    });
    const old = batch();
    old.items[0]!.collectedAt = '2026-12-01T00:00:00Z';
    await expect(service.ingest(agent, old)).rejects.toMatchObject({ code: 'TELEMETRY_INVALID' });
  });

  it('limites da política: amostras por lote (413), lotes por minuto (429), recurso desligado (403)', async () => {
    await expect(
      setup('{"limits":{"telemetry.max_samples_per_batch":1}}').service.ingest(agent, batch()),
    ).rejects.toMatchObject({ code: 'PAYLOAD_TOO_LARGE', kind: 'too_large' });

    const { service } = setup('{"limits":{"telemetry.max_batches_per_minute":1}}');
    await service.ingest(agent, batch());
    await expect(
      service.ingest(agent, batch({ batchId: '0193f6c3-aaaa-7bbb-8ccc-eeeeeeeeeeee' })),
    ).rejects.toMatchObject({ code: 'RATE_LIMITED' });

    await expect(
      setup('{"features":{"telemetry.ingest":false}}').service.ingest(agent, batch()),
    ).rejects.toMatchObject({ code: 'ENTITLEMENT_FEATURE_LOCKED' });
  });

  it('cardinalidade: séries novas acima do limite são descartadas e contadas', async () => {
    const { service, writer } = setup('{"limits":{"telemetry.max_series_per_instance":1}}');
    const res = await service.ingest(agent, batch());
    expect(res).toMatchObject({ samples: 1, droppedSamples: 1 });
    expect(writer.written).toHaveLength(1);
  });

  it('chave da série não depende da ordem dos rótulos', () => {
    expect(seriesKey('m', { a: '1', b: '2' })).toBe(seriesKey('m', { b: '2', a: '1' }));
  });
});

const hostItem = (over: Record<string, unknown> = {}) => ({
  collector: 'host.filesystem',
  collectedAt: '2026-12-20T14:00:00Z',
  metrics: [
    { name: 'host_load1', type: 'gauge', value: 1.5, unit: 'count', labels: {} },
    {
      name: 'host_filesystem_available_bytes',
      type: 'gauge',
      value: 5e10,
      unit: 'bytes',
      labels: { mount: '/' },
    },
  ],
  ...over,
});

describe('ingestão das métricas do servidor (E09-25, T-121)', () => {
  it('lote só com host: séries com organização e agente, sem instance_id, engine ou ambiente', async () => {
    const { service, writer, receipts } = setup();
    const res = await service.ingest(agent, batch({ items: [], host: [hostItem()] }));
    expect(res).toMatchObject({ duplicate: false, samples: 2, droppedSamples: 0 });
    expect(writer.written.map((w) => w.metric)).toEqual([
      {
        __name__: 'host_load1',
        organization_id: ORG,
        agent_id: AGENT,
        collector: 'host.filesystem',
      },
      {
        mount: '/',
        __name__: 'host_filesystem_available_bytes',
        organization_id: ORG,
        agent_id: AGENT,
        collector: 'host.filesystem',
      },
    ]);
    expect([...receipts.values()]).toEqual(['stored']);
    // Idempotência igual à dos bancos.
    const again = await service.ingest(agent, batch({ items: [], host: [hostItem()] }));
    expect(again).toMatchObject({ duplicate: true, samples: 0 });
    expect(writer.written).toHaveLength(2);
  });

  it('lote com banco e servidor grava os dois; o banco continua com instance_id', async () => {
    const { service, writer } = setup();
    await service.ingest(agent, batch({ host: [hostItem()] }));
    const db = writer.written.filter((w) => w.metric.__name__!.startsWith('db_'));
    const host = writer.written.filter((w) => w.metric.__name__!.startsWith('host_'));
    expect(db).toHaveLength(2);
    expect(db.every((w) => w.metric.instance_id === INSTANCE)).toBe(true);
    expect(host).toHaveLength(2);
    expect(host.every((w) => !('instance_id' in w.metric))).toBe(true);
  });

  it('escopo trocado: host_* em items ou db_* em host → 422, nada gravado', async () => {
    const { service, writer } = setup();
    const wrongHost = hostItem({
      metrics: [{ name: 'db_up', type: 'gauge', value: 1, unit: 'bool', labels: {} }],
    });
    await expect(
      service.ingest(agent, batch({ items: [], host: [wrongHost] })),
    ).rejects.toMatchObject({
      code: 'TELEMETRY_INVALID',
    });
    const item = batch().items[0]!;
    const wrongItem = {
      ...item,
      metrics: [{ name: 'host_load1', type: 'gauge', value: 1, unit: 'count', labels: {} }],
    };
    const err = await service.ingest(agent, batch({ items: [wrongItem] })).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'TELEMETRY_INVALID' });
    expect(JSON.stringify(err)).toContain('scope_mismatch');
    expect(writer.written).toHaveLength(0);
  });

  it('recurso host_metrics.collect desligado → recusa lote com host; lote só de banco segue', async () => {
    const off = setup('{"features":{"host_metrics.collect":false}}');
    await expect(off.service.ingest(agent, batch({ host: [hostItem()] }))).rejects.toMatchObject({
      code: 'ENTITLEMENT_FEATURE_LOCKED',
    });
    await expect(off.service.ingest(agent, batch())).resolves.toMatchObject({ samples: 2 });
  });

  it('janela de tempo vale para host', async () => {
    const { service } = setup();
    await expect(
      service.ingest(
        agent,
        batch({ items: [], host: [hostItem({ collectedAt: '2026-12-10T14:00:00Z' })] }),
      ),
    ).rejects.toMatchObject({ code: 'TELEMETRY_INVALID' });
  });

  it('cardinalidade por agente: séries novas acima do limite são descartadas e contadas', async () => {
    const { service, writer } = setup('{"limits":{"telemetry.max_host_series_per_agent":1}}');
    const res = await service.ingest(agent, batch({ items: [], host: [hostItem()] }));
    expect(res).toMatchObject({ samples: 1, droppedSamples: 1 });
    expect(writer.written).toHaveLength(1);
  });
});

describe('VictoriaMetricsWriter', () => {
  it('envia JSON lines para /api/v1/import e falha sem expor a URL', async () => {
    const calls: { url: string; body: string }[] = [];
    let status = 204;
    const fakeFetch = (async (url: string, init: { body: string }) => {
      calls.push({ url, body: init.body });
      return { ok: status < 300, status };
    }) as unknown as typeof fetch;
    const writer = new VictoriaMetricsWriter('http://victoriametrics:8428/', 1000, fakeFetch);
    await writer.write([{ metric: { __name__: 'x' }, values: [1], timestamps: [2] }]);
    expect(calls[0]!.url).toBe('http://victoriametrics:8428/api/v1/import');
    expect(calls[0]!.body).toBe('{"metric":{"__name__":"x"},"values":[1],"timestamps":[2]}\n');
    status = 400;
    await expect(
      writer.write([{ metric: { __name__: 'x' }, values: [1], timestamps: [2] }]),
    ).rejects.toThrow(/HTTP 400/);
    await writer.write([]);
    expect(calls).toHaveLength(2);
  });
});
