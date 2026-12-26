import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import {
  MemoryMetricsReader,
  MetricsQueryService,
  VictoriaMetricsReader,
  type VmExportLine,
} from './index';

const ORG_A = '0193f6c2-0000-7000-8000-00000000000a';
const ORG_B = '0193f6c2-0000-7000-8000-00000000000b';
const INST_A = '0193f6a0-1111-7222-8333-00000000000a';
const INST_B = '0193f6a0-1111-7222-8333-00000000000b';

/** Pool falso com o efeito do RLS: só enxerga o banco da organização do contexto. */
function fakePool(owner: Record<string, string>) {
  let org = '';
  const client = {
    query: async (text: string, params: unknown[] = []) => {
      if (/set_config\('app.org_id'/.test(text)) org = String(params[0]);
      if (/FROM database_instances/.test(text)) {
        const id = String(params[0]);
        return { rows: owner[id] === org ? [{ id }] : [] };
      }
      return { rows: [] };
    },
    release: () => undefined,
  };
  return { connect: async () => client } as unknown as pg.Pool;
}

const line = (org: string, inst: string, name: string, t: number[], v: number[]): VmExportLine => ({
  metric: {
    __name__: name,
    organization_id: org,
    agent_id: 'x',
    instance_id: inst,
    collector: 'c.x',
  },
  timestamps: t,
  values: v,
});

function setup() {
  const reader = new MemoryMetricsReader([
    line(ORG_A, INST_A, 'db_up', [1000, 2000, 3000], [1, 0, 1]),
    line(ORG_B, INST_B, 'db_up', [1000, 2000], [1, 1]),
    line(ORG_A, INST_A, 'db_active_sessions', [1000], [4]),
  ]);
  const service = new MetricsQueryService({
    pool: fakePool({ [INST_A]: ORG_A, [INST_B]: ORG_B }),
    reader,
  });
  return { service, reader };
}

describe('MetricsQueryService (E10-02)', () => {
  it('devolve só as séries do banco e da organização, sem rótulos internos', async () => {
    const { service, reader } = setup();
    const out = await service.rawSeries(
      { orgId: ORG_A, instanceId: INST_A },
      { metrics: ['db_up'], startMs: 1500, endMs: 3000 },
    );
    expect(out).toEqual([
      {
        metric: 'db_up',
        labels: { instance_id: INST_A, collector: 'c.x' },
        samples: [
          { t: 2000, v: 0 },
          { t: 3000, v: 1 },
        ],
      },
    ]);
    expect(reader.selectors[0]).toBe(
      `{__name__=~"db_up",organization_id="${ORG_A}",instance_id="${INST_A}"}`,
    );
  });

  it('isolamento: banco de outra organização → 404 e nenhuma consulta ao VictoriaMetrics', async () => {
    const { service, reader } = setup();
    await expect(
      service.rawSeries(
        { orgId: ORG_A, instanceId: INST_B },
        { metrics: ['db_up'], startMs: 0, endMs: 10 },
      ),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(reader.selectors).toHaveLength(0);
  });

  it('isolamento: descarta série de outro tenant mesmo que o leitor a devolva', async () => {
    const leaky = {
      exportRaw: async () => [
        line(ORG_B, INST_B, 'db_up', [1], [1]),
        line(ORG_A, INST_A, 'db_up', [1], [0]),
      ],
      sampleLast: async () => [
        line(ORG_B, INST_B, 'db_up', [1], [1]),
        line(ORG_A, INST_A, 'db_up', [1], [0]),
      ],
    };
    const service = new MetricsQueryService({
      pool: fakePool({ [INST_A]: ORG_A }),
      reader: leaky,
    });
    const out = await service.rawSeries(
      { orgId: ORG_A, instanceId: INST_A },
      { metrics: ['db_up'], startMs: 0, endMs: 10 },
    );
    expect(out.map((s) => s.labels.instance_id)).toEqual([INST_A]);
    const sampled = await service.sampledSeries(
      { orgId: ORG_A, instanceId: INST_A },
      { metrics: ['db_up'], startMs: 0, endMs: 10_000, stepMs: 1000 },
    );
    expect(sampled.map((s) => s.labels.instance_id)).toEqual([INST_A]);
  });

  it('leitura por passo: confere o dono e recusa passo ou janela sem limite', async () => {
    const { service, reader } = setup();
    const q = { metrics: ['db_up' as const], startMs: 0, endMs: 30 * 86_400_000 };
    await expect(
      service.sampledSeries({ orgId: ORG_A, instanceId: INST_B }, { ...q, stepMs: 3_600_000 }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    for (const stepMs of [0, 1.5, 60_000]) {
      await expect(
        service.sampledSeries({ orgId: ORG_A, instanceId: INST_A }, { ...q, stepMs }),
      ).rejects.toMatchObject({ code: 'METRICS_QUERY_INVALID' });
    }
    expect(reader.selectors).toEqual([]);
  });

  it('VictoriaMetricsReader usa last_over_time para janelas longas', async () => {
    let url = '';
    const fetchImpl = (async (u: string) => {
      url = u;
      return Response.json({
        data: { result: [{ metric: { __name__: 'db_up' }, values: [[3600, '1']] }] },
      });
    }) as unknown as typeof fetch;
    const reader = new VictoriaMetricsReader('http://vm:8428/', 1000, fetchImpl);
    const lines = await reader.sampleLast('{__name__=~"db_up"}', 0, 7_200_000, 3_600_000);
    expect(lines).toEqual([
      { metric: { __name__: 'db_up' }, timestamps: [3_600_000], values: [1] },
    ]);
    const parsed = new URL(url);
    expect(parsed.pathname).toBe('/api/v1/query_range');
    expect(parsed.searchParams.get('query')).toBe(
      'last_over_time({__name__=~"db_up"}[3600000ms]) keep_metric_names',
    );
    expect(parsed.searchParams.get('step')).toBe('3600000ms');
  });

  it('recusa escopo que não é UUID, métrica fora do catálogo e janela grande demais', async () => {
    const { service } = setup();
    const scope = { orgId: ORG_A, instanceId: INST_A };
    await expect(
      service.rawSeries(
        { orgId: 'x"}', instanceId: INST_A },
        { metrics: ['db_up'], startMs: 0, endMs: 1 },
      ),
    ).rejects.toMatchObject({ code: 'METRICS_SCOPE_INVALID' });
    await expect(
      service.rawSeries(scope, { metrics: ['db_x' as never], startMs: 0, endMs: 1 }),
    ).rejects.toMatchObject({ code: 'METRICS_QUERY_INVALID' });
    await expect(
      service.rawSeries(scope, { metrics: ['db_up'], startMs: 0, endMs: 25 * 3600_000 }),
    ).rejects.toMatchObject({ code: 'METRICS_QUERY_INVALID' });
  });

  it('VictoriaMetricsReader usa /api/v1/export com seletor e janela em segundos', async () => {
    let url = '';
    const fetchImpl = (async (u: string) => {
      url = u;
      return new Response('{"metric":{"__name__":"db_up"},"values":[1],"timestamps":[1000]}\n');
    }) as unknown as typeof fetch;
    const reader = new VictoriaMetricsReader('http://vm:8428/', 1000, fetchImpl);
    const lines = await reader.exportRaw('{__name__=~"db_up"}', 1000, 61000);
    expect(lines).toHaveLength(1);
    const parsed = new URL(url);
    expect(parsed.pathname).toBe('/api/v1/export');
    expect(parsed.searchParams.get('match[]')).toBe('{__name__=~"db_up"}');
    expect(parsed.searchParams.get('start')).toBe('1.000');
    expect(parsed.searchParams.get('end')).toBe('61.000');
  });
});
