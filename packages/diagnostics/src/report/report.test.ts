import {
  type CollectorStatus,
  type DatabaseInstance,
  type ReportFinding,
  technicalReportSchema,
} from '@advisor/contracts';
import { AppError } from '@advisor/core';
import type { RawSeries } from '@advisor/telemetry';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { DEFAULT_RULE_SET } from '../rules';
import { buildTechnicalReport, type ReportFindings } from './build';
import { GapTracker, MetricsDigest } from './digest';
import { REPORT_CHUNK_MS, TechnicalReportService } from './service';

const ORG = '0193f6c2-0000-7000-8000-00000000000a';
const OTHER_ORG = '0193f6c2-0000-7000-8000-00000000000b';
const INST = '0193f6a0-1111-7222-8333-000000000001';
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const END = Date.parse('2026-12-24T12:00:00Z');

const instance = (over: Partial<DatabaseInstance> = {}): DatabaseInstance => ({
  id: INST,
  agentId: '0193f6c2-0000-7000-8000-0000000000a1',
  name: 'ERP',
  engine: 'postgresql',
  environment: 'production',
  collectionIntervalSeconds: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  ...over,
});

const noFindings = (): ReportFindings => ({
  open: [],
  acknowledged: [],
  suppressed: [],
  resolved: [],
  totals: { open: 0, acknowledged: 0, suppressed: 0, resolved: 0 },
  truncated: false,
});

let seq = 0;
function finding(over: Partial<ReportFinding> = {}): ReportFinding {
  seq++;
  return {
    id: `0193f6c2-0000-7000-8000-${String(seq).padStart(12, '0')}`,
    instanceId: INST,
    instanceName: 'ERP',
    engine: 'postgresql',
    ruleId: 'DB-002',
    ruleVersion: 3,
    title: 'Sessões bloqueadas',
    summary: 'Há sessões bloqueadas.',
    subject: 'instância',
    severity: 'HIGH',
    dimension: 'concorrencia',
    status: 'OPEN',
    firstSeenAt: new Date(END - DAY).toISOString(),
    lastSeenAt: new Date(END - HOUR).toISOString(),
    occurrences: 3,
    resolvedAt: null,
    recommendation: 'Veja quem bloqueia.',
    ruleSetVersion: 17,
    evidence: [],
    evidenceTruncated: false,
    ...over,
  };
}

/** Séries regulares: coletores rápidos a cada 60 s, lento a cada 5 min com jitter de ±10%. */
function regular(fromMs: number, toMs: number, opts: { holes?: [number, number][] } = {}) {
  const inHole = (t: number) => (opts.holes ?? []).some(([a, b]) => t >= a && t < b);
  const fast = (collector: string): RawSeries => {
    const samples = [];
    for (let t = fromMs; t <= toMs; t += MIN) if (!inHole(t)) samples.push({ t, v: 1 });
    return { metric: 'db_collector_up', labels: { collector }, samples };
  };
  const slowTimes: number[] = [];
  let k = 0;
  for (let t = fromMs; t <= toMs; t += 5 * MIN * (1 + ((k++ % 7) - 3) / 30)) {
    if (!inHole(t)) slowTimes.push(Math.round(t));
  }
  const up: RawSeries = {
    metric: 'db_up',
    labels: {},
    samples: fast('postgresql.instance').samples.map((s) => ({ ...s })),
  };
  return [
    fast('postgresql.instance'),
    fast('postgresql.sessions'),
    {
      metric: 'db_collector_up',
      labels: { collector: 'postgresql.database_size' },
      samples: slowTimes.map((t) => ({ t, v: 1 })),
    },
    up,
    {
      metric: 'db_database_size_bytes',
      labels: { database: 'erp' },
      samples: slowTimes.map((t) => ({ t, v: 10e9 + ((t - fromMs) / DAY) * 1e9 })),
    },
  ] as RawSeries[];
}

/** Fatia as séries como o serviço faz (janelas de até 24 h). */
function digestOf(series: RawSeries[], fromMs: number, endMs: number, collectors: string[] = []) {
  const d = new MetricsDigest({
    fromMs,
    endMs,
    intervalSeconds: 60,
    expectedCollectors: collectors,
  });
  for (let s = fromMs; s < endMs; s += DAY) {
    const e = Math.min(s + DAY, endMs);
    d.add(series.map((x) => ({ ...x, samples: x.samples.filter((p) => p.t >= s && p.t <= e) })));
  }
  return d;
}

function build(
  digest: MetricsDigest,
  over: Partial<Parameters<typeof buildTechnicalReport>[0]> = {},
) {
  const report = buildTechnicalReport({
    generatedAt: new Date(END),
    organizationName: 'Acme',
    instance: instance(),
    range: '7d',
    startMs: END - 7 * DAY,
    endMs: END,
    observedFromMs: END - 7 * DAY,
    intervalSeconds: 60,
    digest,
    collectors: [],
    lastHeartbeatAt: new Date(END - MIN),
    findings: noFindings(),
    ruleSet: DEFAULT_RULE_SET,
    hostPresent: new Set(),
    ...over,
  });
  // O laudo sempre respeita o contrato publicado.
  expect(() => technicalReportSchema.parse(report)).not.toThrow();
  return report;
}

describe('GapTracker', () => {
  it('buraco maior que o limite vira lacuna, inclusive no começo e no fim', () => {
    const g = new GapTracker(0, 10);
    for (const t of [20, 25, 30, 50, 55]) g.add(t);
    const { gaps, coveredRatio } = g.finish(100);
    expect(gaps).toEqual([
      { startMs: 0, endMs: 20 },
      { startMs: 30, endMs: 50 },
      { startMs: 55, endMs: 100 },
    ]);
    expect(coveredRatio).toBeCloseTo(1 - 85 / 100);
  });

  it('horário repetido ou fora de ordem (fronteira das fatias) não conta duas vezes', () => {
    const g = new GapTracker(0, 10);
    for (const t of [5, 10, 10, 8, 15]) g.add(t);
    expect(g.samples).toBe(3);
  });
});

describe('laudo técnico — montagem (T-114)', () => {
  it('7 dias regulares, com ciclo lento e jitter: cobertura boa, sem lacunas e conclusivo', () => {
    const from = END - 7 * DAY;
    const r = build(digestOf(regular(from, END), from, END));
    expect(r.coverage.level).toBe('good');
    expect(r.coverage.ratio).toBeCloseTo(1, 5);
    expect(r.coverage.gapCount).toBe(0);
    const slow = r.coverage.collectors.find((c) => c.collector === 'postgresql.database_size')!;
    expect(slow).toMatchObject({ cycle: 'slow', intervalMs: 5 * MIN, gapCount: 0 });
    expect(r.summary).toMatchObject({
      conclusive: true,
      headline: 'Nenhum problema em aberto nas regras avaliadas.',
    });
    expect(r.availability).toMatchObject({ upRatio: 1, downtimeMs: 0 });
    expect(r.summary.points).toContain('O banco respondeu em todas as verificações do período.');
  });

  it('capacidade: crescimento por dia só com cobertura suficiente', () => {
    const from = END - 7 * DAY;
    const r = build(digestOf(regular(from, END), from, END));
    const erp = r.capacity.databases[0]!;
    expect(erp.database).toBe('erp');
    expect(erp.growthPerDayBytes).toBeCloseTo(1e9, -6);
    expect(r.summary.points.some((p) => p.startsWith('Maior crescimento: erp, +'))).toBe(true);

    const short = buildTechnicalReport({
      ...baseInput(),
      digest: digestOf(regular(END - 2 * HOUR, END), END - 2 * HOUR, END),
    });
    expect(short.capacity.databases[0]!.growthPerDayBytes).toBeNull();
  });

  it('lacuna de 2 h: aparece com início e fim e a cobertura cai', () => {
    const from = END - DAY;
    const hole: [number, number] = [END - 10 * HOUR, END - 8 * HOUR];
    const r = build(digestOf(regular(from, END, { holes: [hole] }), from, END), {
      range: '24h',
      startMs: from,
      observedFromMs: from,
    });
    expect(r.coverage.gapCount).toBe(1);
    expect(r.coverage.gaps[0]!.endMs - r.coverage.gaps[0]!.startMs).toBeGreaterThanOrEqual(
      2 * HOUR,
    );
    expect(r.coverage.ratio).toBeCloseTo(1 - 2 / 24, 2);
    expect(r.coverage.level).toBe('good');
  });

  it('período sem dados: diz que não é possível avaliar, nada de "sem problemas"', () => {
    const r = build(digestOf([], END - 7 * DAY, END));
    expect(r.coverage).toMatchObject({ level: 'none', ratio: null, firstSampleAt: null });
    expect(r.availability).toMatchObject({ samples: 0, upRatio: null, downtimeMs: null });
    expect(r.summary.conclusive).toBe(false);
    expect(r.summary.headline).toBe(
      'Não houve coleta neste período: não é possível avaliar o banco.',
    );
    expect(r.summary.points.join(' ')).not.toMatch(/Nenhum problema/);
    // Sem dado nenhum, nenhuma regra é dada como avaliada.
    expect(r.rules.every((x) => !x.evaluable)).toBe(true);
  });

  it('cobertura baixa sem achados: não conclui que o banco está saudável', () => {
    const from = END - 7 * DAY;
    const r = build(digestOf(regular(END - DAY, END), from, END));
    expect(r.coverage.level).toBe('low');
    expect(r.summary.conclusive).toBe(false);
    expect(r.summary.headline).toMatch(/não dá para concluir que o banco está saudável/);
    expect(r.summary.points).toContain(
      'Com a cobertura baixa, a ausência de problemas não indica que o banco está saudável.',
    );
  });

  it('achados: manchete por gravidade, reconhecidos e resolvidos no resumo', () => {
    const from = END - 7 * DAY;
    const r = build(digestOf(regular(from, END), from, END), {
      findings: {
        open: [
          finding(),
          finding({ severity: 'MEDIUM', title: 'Waits elevados', ruleId: 'DB-006' }),
        ],
        acknowledged: [finding({ status: 'ACKNOWLEDGED', severity: 'LOW', title: 'Índice' })],
        suppressed: [],
        resolved: [finding({ status: 'RESOLVED', resolvedAt: new Date(END - DAY).toISOString() })],
        totals: { open: 2, acknowledged: 1, suppressed: 0, resolved: 1 },
        truncated: false,
      },
    });
    expect(r.summary.headline).toBe('3 problemas em aberto, 1 de gravidade alta ou crítica.');
    expect(r.summary.points).toEqual(
      expect.arrayContaining([
        'Em aberto por gravidade: 1 alto, 1 médio, 1 baixo.',
        'Principais: Sessões bloqueadas; Waits elevados; Índice.',
        '1 problema já foi reconhecido pela equipe e continua em acompanhamento.',
        '1 problema foi resolvido no período (resolução confirmada pela coleta).',
      ]),
    );
  });

  it('indisponibilidade: soma o tempo fora do ar, sem contar buraco de coleta como queda', () => {
    const from = END - DAY;
    const series = regular(from, END);
    const down = (t: number) => t >= END - 5 * HOUR && t < END - 5 * HOUR + 10 * MIN;
    const i = series.findIndex((s) => s.metric === 'db_up');
    series[i] = {
      ...series[i]!,
      samples: series[i]!.samples.map((p) => ({ t: p.t, v: down(p.t) ? 0 : p.v })),
    };
    const r = build(digestOf(series, from, END), {
      range: '24h',
      startMs: from,
      observedFromMs: from,
    });
    expect(r.availability.downtimeMs).toBe(10 * MIN);
    expect(r.availability.lastDownAt).toBe(new Date(END - 5 * HOUR + 9 * MIN).toISOString());
    expect(
      r.summary.points.some((p) => p.startsWith('O banco ficou fora do ar por cerca de 10 min')),
    ).toBe(true);

    // Última verificação com o banco fora e depois silêncio: conta só até o limite de silêncio.
    const d = new MetricsDigest({
      fromMs: 0,
      endMs: 10 * HOUR,
      intervalSeconds: 60,
      expectedCollectors: [],
    });
    d.add([{ metric: 'db_up', labels: {}, samples: [{ t: HOUR, v: 0 }] }]);
    d.finishAvailability();
    expect(d.downMs).toBe(5 * MIN);
  });

  it('limitações: permissão, extensão do PostgreSQL, coletor sem dado, cadastro no meio do período', () => {
    const created = END - 2 * DAY;
    const collectors: CollectorStatus[] = [
      {
        id: 'postgresql.instance',
        instanceRef: INST,
        state: 'ok',
        lastSuccessAt: null,
        lastError: null,
      },
      {
        id: 'postgresql.locks',
        instanceRef: INST,
        state: 'error',
        lastSuccessAt: null,
        lastError: { code: 'PERMISSION_DENIED', message: 'falta GRANT pg_read_all_stats' },
      },
    ];
    const series = regular(created, END);
    const r = build(digestOf(series, created, END, ['postgresql.instance', 'postgresql.locks']), {
      observedFromMs: created,
      instance: instance({ createdAt: new Date(created).toISOString() }),
      collectors,
    });
    const kinds = r.limitations.map((l) => `${l.kind}:${l.subject}`);
    expect(kinds).toEqual(
      expect.arrayContaining([
        'permission:postgresql.locks',
        'no_data:postgresql.locks',
        'extension:DB-007',
        'no_data:período',
        'scope:escopo',
      ]),
    );
    expect(
      r.limitations.find((l) => l.subject === 'postgresql.locks' && l.kind === 'permission')!.text,
    ).toBe('Coletor postgresql.locks: sem permissão. falta GRANT pg_read_all_stats');
    // O período antes do cadastro não conta como lacuna.
    expect(r.coverage.level).toBe('good');
    expect(r.rules.find((x) => x.id === 'DB-012')).toBeUndefined();
  });

  it('heartbeat antigo e Oracle: avisos próprios', () => {
    const from = END - DAY;
    const r = build(digestOf(regular(from, END), from, END), {
      instance: instance({ engine: 'oracle' }),
      lastHeartbeatAt: new Date(END - HOUR),
      range: '24h',
      startMs: from,
      observedFromMs: from,
    });
    expect(r.limitations.map((l) => l.subject)).toEqual(
      expect.arrayContaining(['agente', 'tablespaces']),
    );
    expect(r.rules.some((x) => x.id === 'DB-012')).toBe(true);
  });
});

function baseInput(): Parameters<typeof buildTechnicalReport>[0] {
  return {
    generatedAt: new Date(END),
    organizationName: 'Acme',
    instance: instance(),
    range: '24h',
    startMs: END - DAY,
    endMs: END,
    observedFromMs: END - DAY,
    intervalSeconds: 60,
    digest: new MetricsDigest({
      fromMs: END - DAY,
      endMs: END,
      intervalSeconds: 60,
      expectedCollectors: [],
    }),
    collectors: [],
    lastHeartbeatAt: null,
    findings: noFindings(),
    ruleSet: DEFAULT_RULE_SET,
    hostPresent: new Set(),
  };
}

it('escopo do laudo: o servidor só entra quando as métricas dele chegam (T-148)', () => {
  const scope = (hostPresent: Parameters<typeof buildTechnicalReport>[0]['hostPresent']) =>
    buildTechnicalReport({ ...baseInput(), hostPresent });
  const text = (r: ReturnType<typeof scope>) =>
    r.limitations.find((l) => l.subject === 'escopo')!.text;
  const without = scope(new Set());
  expect(text(without)).toContain('não avalia o sistema operacional, o espaço em disco');
  expect(without.limitations.some((l) => l.subject === 'DB-014')).toBe(false);
  const withDisk = scope(
    new Set(['host_filesystem_available_bytes', 'host_filesystem_size_bytes']),
  );
  expect(text(withDisk)).toContain('avalia só o espaço em disco. Se o banco fica em outra máquina');
  expect(withDisk.rules.find((r) => r.id === 'DB-014')!.evaluable).toBe(true);
});

// ---------------------------------------------------------------------------------------------

function fakePool() {
  const sql: { text: string; params: unknown[] }[] = [];
  const client = {
    query: async (text: string, params: unknown[] = []) => {
      sql.push({ text, params });
      if (text.includes('AS organization_name')) {
        return {
          rows: [
            {
              organization_name: 'Acme',
              last_heartbeat_at: new Date(END - MIN),
              last_heartbeat: null,
            },
          ],
        };
      }
      return { rows: [] };
    },
    release: () => undefined,
  };
  return { pool: { connect: async () => client } as unknown as pg.Pool, sql };
}

function service(opts: { created?: string; foreign?: boolean } = {}) {
  const { pool, sql } = fakePool();
  const reads: {
    orgId: string;
    instanceId: string;
    startMs: number;
    endMs: number;
    metrics: readonly string[];
  }[] = [];
  const findingsCalls: unknown[][] = [];
  const svc = new TechnicalReportService({
    pool,
    instances: {
      get: async (orgId, id) => {
        if (opts.foreign || orgId !== ORG) {
          throw new AppError('not_found', 'NOT_FOUND', 'Banco não encontrado.');
        }
        return instance({ id, createdAt: opts.created ?? '2026-01-01T00:00:00.000Z' });
      },
    },
    metrics: {
      hostSampledSeries: async () => [],
      rawSeries: async (scope, q) => {
        reads.push({ ...scope, startMs: q.startMs, endMs: q.endMs, metrics: q.metrics });
        return regular(q.startMs, q.endMs);
      },
    },
    findings: {
      forReport: async (...args) => {
        findingsCalls.push(args);
        return noFindings();
      },
    },
    clock: { now: () => new Date(END) },
  });
  return { svc, sql, reads, findingsCalls };
}

describe('TechnicalReportService (T-114)', () => {
  it('30 dias: 30 leituras de até 24 h, só no escopo da organização, e auditoria', async () => {
    const { svc, sql, reads, findingsCalls } = service();
    const r = await svc.generate({ orgId: ORG, userId: 'u1' }, INST, '30d', {
      requestId: 'r1',
      ip: '10.0.0.1',
    });
    expect(reads).toHaveLength(30);
    expect(reads.every((x) => x.endMs - x.startMs <= REPORT_CHUNK_MS)).toBe(true);
    expect(reads.every((x) => x.orgId === ORG && x.instanceId === INST)).toBe(true);
    expect(reads[0]!.startMs).toBe(END - 30 * DAY);
    expect(reads.at(-1)!.endMs).toBe(END);
    // Só a última fatia lê o catálogo inteiro (presença das métricas das regras).
    expect(reads.slice(0, -1).every((x) => x.metrics.length === 6)).toBe(true);
    expect(reads.at(-1)!.metrics.length).toBeGreaterThan(6);
    expect(findingsCalls).toEqual([[ORG, INST, END - 30 * DAY]]);
    const audit = sql.find((q) => q.text.includes('INSERT INTO audit_logs'))!;
    expect(audit.params).toEqual(
      expect.arrayContaining([
        ORG,
        'user',
        'u1',
        'report.generated',
        'database_instance',
        INST,
        'r1',
        '10.0.0.1',
      ]),
    );
    expect(JSON.parse(audit.params.at(-1) as string)).toMatchObject({
      range: '30d',
      coverage: 'good',
    });
    expect(r.organizationName).toBe('Acme');
  });

  it('banco cadastrado ontem: o laudo de 30 dias só lê desde o cadastro', async () => {
    const created = new Date(END - 30 * HOUR).toISOString();
    const { svc, reads } = service({ created });
    const r = await svc.generate({ orgId: ORG, userId: 'u1' }, INST, '30d');
    expect(reads).toHaveLength(2);
    expect(reads[0]!.startMs).toBe(END - 30 * HOUR);
    expect(r.period.observedFromMs).toBe(END - 30 * HOUR);
  });

  it('banco de outra organização: 404, nenhuma leitura de métricas ou achados e nada auditado', async () => {
    const { svc, sql, reads, findingsCalls } = service();
    await expect(
      svc.generate({ orgId: OTHER_ORG, userId: 'u2' }, INST, '7d'),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(reads).toHaveLength(0);
    expect(findingsCalls).toHaveLength(0);
    expect(sql.some((q) => q.text.includes('audit_logs'))).toBe(false);
  });

  it('VictoriaMetrics fora: erro METRICS_UNAVAILABLE e nada auditado', async () => {
    const { pool, sql } = fakePool();
    const svc = new TechnicalReportService({
      pool,
      instances: { get: async () => instance() },
      metrics: {
        hostSampledSeries: async () => [],
        rawSeries: async () => {
          throw new Error('ECONNREFUSED');
        },
      },
      findings: { forReport: async () => noFindings() },
      clock: { now: () => new Date(END) },
    });
    await expect(svc.generate({ orgId: ORG, userId: 'u1' }, INST, '24h')).rejects.toMatchObject({
      code: 'METRICS_UNAVAILABLE',
    });
    expect(sql.some((q) => q.text.includes('audit_logs'))).toBe(false);
  });
});
