import type { AgentSummary } from '@advisor/contracts';
import { AppError, FixedClock } from '@advisor/core';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import {
  HostDashboardService,
  MemoryMetricsReader,
  MetricsQueryService,
  type VmExportLine,
} from './index';

const ORG_A = '0193f6c2-0000-7000-8000-00000000000a';
const ORG_B = '0193f6c2-0000-7000-8000-00000000000b';
const AG_A = '0193f6c2-0000-7000-8000-0000000000a1';
const AG_B = '0193f6c2-0000-7000-8000-0000000000b1';
const INST_A = '0193f6a0-1111-7222-8333-00000000000a';
const NOW = Date.parse('2026-12-25T12:00:00Z');

/** Pool falso com o efeito do RLS: só enxerga o agente da organização do contexto. */
function fakePool(owner: Record<string, string>) {
  let org = '';
  const client = {
    query: async (text: string, params: unknown[] = []) => {
      if (/set_config\('app.org_id'/.test(text)) org = String(params[0]);
      if (/FROM agents/.test(text)) {
        const id = String(params[0]);
        return { rows: owner[id] === org ? [{ id }] : [] };
      }
      return { rows: [] };
    },
    release: () => undefined,
  };
  return { connect: async () => client } as unknown as pg.Pool;
}

const host = (
  org: string,
  agent: string,
  name: string,
  labels: Record<string, string>,
  t: number[],
  v: number[],
): VmExportLine => ({
  metric: { __name__: name, organization_id: org, agent_id: agent, collector: 'host.x', ...labels },
  timestamps: t,
  values: v,
});

const min = (n: number) => NOW - n * 60_000;

function lines(): VmExportLine[] {
  return [
    host(ORG_A, AG_A, 'host_cpu_usage_ratio', {}, [min(10), min(2)], [0.2, 0.4]),
    host(ORG_A, AG_A, 'host_memory_total_bytes', {}, [min(2)], [16e9]),
    host(ORG_A, AG_A, 'host_memory_available_bytes', {}, [min(2)], [4e9]),
    host(ORG_A, AG_A, 'host_filesystem_size_bytes', { mount: '/' }, [min(2)], [100e9]),
    host(ORG_A, AG_A, 'host_filesystem_available_bytes', { mount: '/' }, [min(2)], [10e9]),
    host(ORG_A, AG_A, 'host_filesystem_size_bytes', { mount: '/data' }, [min(2)], [500e9]),
    host(ORG_A, AG_A, 'host_filesystem_available_bytes', { mount: '/data' }, [min(2)], [400e9]),
    // 60 MB lidos em 60 s → 1 MB/s.
    host(ORG_A, AG_A, 'host_disk_read_bytes_total', { device: 'sda' }, [min(3), min(2)], [0, 60e6]),
    // 30 s ocupados em 60 s → 0,5.
    host(ORG_A, AG_A, 'host_disk_busy_ms_total', { device: 'sda' }, [min(3), min(2)], [0, 30_000]),
    // Série de banco com agent_id: nunca entra no escopo do servidor.
    {
      ...host(ORG_A, AG_A, 'host_load1', {}, [min(2)], [99]),
      metric: { ...host(ORG_A, AG_A, 'host_load1', {}, [], []).metric, instance_id: INST_A },
    },
    host(ORG_B, AG_B, 'host_cpu_usage_ratio', {}, [min(2)], [0.9]),
  ];
}

const summary = (id: string, os: 'linux' | 'windows' = 'linux'): AgentSummary => ({
  id,
  name: 'srv-erp',
  os,
  status: 'online',
  hostname: 'srv-erp',
  arch: 'amd64',
  osVersion: null,
  agentVersion: '0.2.0',
  enrolledAt: null,
  lastHeartbeatAt: null,
  createdAt: new Date(NOW).toISOString(),
  revokedAt: null,
  pendingEnrollmentExpiresAt: null,
  heartbeat: null,
});

function setup(opts: { enabled?: boolean; os?: 'linux' | 'windows'; data?: VmExportLine[] } = {}) {
  const reader = new MemoryMetricsReader(opts.data ?? lines());
  const metrics = new MetricsQueryService({
    pool: fakePool({ [AG_A]: ORG_A, [AG_B]: ORG_B }),
    reader,
    maxRangeMs: 27 * 3600_000,
  });
  const owner: Record<string, string> = { [AG_A]: ORG_A, [AG_B]: ORG_B };
  const service = new HostDashboardService({
    agents: {
      get: async (org, id) => {
        if (owner[id] !== org)
          throw new AppError('not_found', 'NOT_FOUND', 'Agente não encontrado.');
        return summary(id, opts.os);
      },
    },
    metrics,
    isEnabled: async () => opts.enabled ?? true,
    clock: new FixedClock(new Date(NOW).toISOString()),
  });
  return { service, metrics, reader };
}

describe('MetricsQueryService.hostRawSeries (T-121)', () => {
  it('só séries do agente e da organização, sem instance_id; seletor com os dois rótulos', async () => {
    const { metrics, reader } = setup();
    const out = await metrics.hostRawSeries(
      { orgId: ORG_A, agentId: AG_A },
      { metrics: ['host_load1', 'host_cpu_usage_ratio'], startMs: min(60), endMs: NOW },
    );
    expect(out.map((s) => s.metric)).toEqual(['host_cpu_usage_ratio']);
    expect(out[0]!.labels).toEqual({ collector: 'host.x' });
    expect(reader.selectors[0]).toContain(`organization_id="${ORG_A}",agent_id="${AG_A}"`);
  });

  it('agente de outra organização → 404 sem ler o VictoriaMetrics', async () => {
    const { metrics, reader } = setup();
    await expect(
      metrics.hostRawSeries(
        { orgId: ORG_A, agentId: AG_B },
        { metrics: ['host_load1'], startMs: min(60), endMs: NOW },
      ),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(reader.selectors).toEqual([]);
  });

  it('métrica de banco no escopo do servidor (e o contrário) é recusada', async () => {
    const { metrics } = setup();
    await expect(
      metrics.hostRawSeries(
        { orgId: ORG_A, agentId: AG_A },
        { metrics: ['db_up'], startMs: min(60), endMs: NOW },
      ),
    ).rejects.toMatchObject({ code: 'METRICS_QUERY_INVALID' });
    await expect(
      metrics.rawSeries(
        { orgId: ORG_A, instanceId: INST_A },
        { metrics: ['host_load1'], startMs: min(60), endMs: NOW },
      ),
    ).rejects.toMatchObject({ code: 'METRICS_QUERY_INVALID' });
  });
});

describe('HostDashboardService (T-121)', () => {
  it('números do servidor: CPU, memória, sistemas de arquivos, disco', async () => {
    const { service } = setup();
    const d = await service.get(ORG_A, AG_A, '1h');
    expect(d.status).toBe('ok');
    expect(d.stats.cpuUsage).toMatchObject({ current: 0.4, first: 0.2, unit: 'ratio' });
    expect(d.stats.memoryUsage.current).toBeCloseTo(0.75);
    expect(d.stats.load1.current).toBeNull();
    expect(d.filesystems.map((f) => [f.mount, Number(f.usedRatio!.toFixed(6))])).toEqual([
      ['/', 0.9],
      ['/data', 0.2],
    ]);
    const read = d.series.diskThroughput.find((s) => s.key === 'read:sda')!;
    expect(read.points.filter(([, v]) => v !== null).map(([, v]) => v)).toEqual([1e6]);
    const busy = d.series.diskBusy.find((s) => s.key === 'busy:sda')!;
    expect(busy.points.filter(([, v]) => v !== null).map(([, v]) => v)).toEqual([0.5]);
  });

  it('agente de outra organização → 404', async () => {
    const { service, reader } = setup();
    await expect(service.get(ORG_A, AG_B, '1h')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(reader.selectors).toEqual([]);
  });

  it('sem dado: explica o motivo e não mostra zero', async () => {
    const empty = await setup({ data: [] }).service.get(ORG_A, AG_A, '1h');
    expect(empty.status).toBe('no_data');
    expect(empty.stats.cpuUsage.current).toBeNull();
    expect(empty.filesystems).toEqual([]);
    const windows = await setup({ data: [], os: 'windows' }).service.get(ORG_A, AG_A, '1h');
    expect(windows.status).toBe('os_not_supported');
  });

  it('recurso desligado: nada é lido do VictoriaMetrics', async () => {
    const { service, reader } = setup({ enabled: false });
    const d = await service.get(ORG_A, AG_A, '1h');
    expect(d.status).toBe('feature_disabled');
    expect(reader.selectors).toEqual([]);
  });
});
