import { describe, expect, it } from 'vitest';
import {
  ENGINES,
  METRIC_CATALOG,
  RESERVED_LABELS,
  getMetricDefinition,
  metricNameSchema,
  metricSampleSchema,
  validateMetricCardinality,
  validateMetricSample,
  OBJECT_SERIES_PER_DATABASE,
  HOST_SERIES_PER_METRIC,
  type MetricSample,
} from './index';

function sample(over: Partial<MetricSample> = {}): MetricSample {
  return metricSampleSchema.parse({
    name: 'db_active_sessions',
    type: 'gauge',
    value: 12,
    unit: 'sessions',
    labels: { database: 'erp' },
    ...over,
  });
}

describe('catálogo de métricas', () => {
  it('tem nomes únicos em snake_case: db_ nas de banco, host_ nas do servidor (T-121)', () => {
    const names = METRIC_CATALOG.map((m) => m.name);
    expect(new Set(names).size).toBe(names.length);
    for (const m of METRIC_CATALOG) {
      expect(m.name).toMatch(m.scope === 'host' ? /^host_[a-z0-9_]+$/ : /^db_[a-z0-9_]+$/);
    }
  });

  it('cobre as métricas de exemplo do documento mestre (§8.4)', () => {
    const exemplos = [
      'db_up',
      'db_connections_total',
      'db_active_sessions',
      'db_blocked_sessions',
      'db_deadlocks_total',
      'db_transactions_total',
      'db_database_size_bytes',
      'db_cache_hit_ratio',
      'db_query_duration_ms',
      'db_wait_duration_ms',
      'db_cpu_usage_ratio',
      'db_io_read_bytes_total',
      'db_io_write_bytes_total',
    ];
    for (const n of exemplos) expect(getMetricDefinition(n), n).toBeDefined();
  });

  it('nenhuma métrica declara label reservado; as de banco têm engine e as do servidor não', () => {
    for (const m of METRIC_CATALOG) {
      for (const l of m.labels) expect(RESERVED_LABELS).not.toContain(l);
      if (m.scope === 'host') {
        expect(m.engines, m.name).toEqual([]);
        continue;
      }
      expect(m.engines.length).toBeGreaterThan(0);
      for (const e of m.engines) expect(ENGINES).toContain(e);
    }
  });

  it('counters terminam em _total ou são acumulados em ms; gauges não usam _total exceto o legado', () => {
    for (const m of METRIC_CATALOG) {
      if (m.type === 'counter') expect(m.name).toMatch(/(_total|_ms)$/);
    }
    expect(getMetricDefinition('db_connections_total')?.type).toBe('gauge');
  });

  it('aceita o nome pelo schema e rejeita desconhecido', () => {
    expect(metricNameSchema.safeParse('db_up').success).toBe(true);
    expect(metricNameSchema.safeParse('db_inexistente').success).toBe(false);
  });
});

describe('validateMetricSample', () => {
  it('amostra do exemplo de API_CONTRACTS §2.3 é válida', () => {
    expect(validateMetricSample(sample(), 'postgresql')).toEqual([]);
    expect(
      validateMetricSample(
        sample({
          name: 'db_deadlocks_total',
          type: 'counter',
          unit: 'count',
          value: 41,
          labels: {},
        }),
        'sqlserver',
      ),
    ).toEqual([]);
  });

  it('rejeita métrica fora do catálogo', () => {
    expect(validateMetricSample(sample({ name: 'db_xyz' }), 'oracle')[0]?.code).toBe(
      'unknown_metric',
    );
  });

  it('rejeita tipo e unidade divergentes', () => {
    const codes = validateMetricSample(sample({ type: 'counter', unit: 'count' }), 'oracle').map(
      (i) => i.code,
    );
    expect(codes).toEqual(['type_mismatch', 'unit_mismatch']);
  });

  it('rejeita label reservado, label fora da whitelist e valor de label inválido', () => {
    const codes = validateMetricSample(
      sample({ labels: { instance_id: 'x', query_text: 'select 1', database: '' } }),
      'sqlserver',
    ).map((i) => i.code);
    expect(codes).toEqual(['reserved_label', 'label_not_allowed', 'invalid_label_value']);
    expect(
      validateMetricSample(sample({ labels: { database: 'a\nb' } }), 'sqlserver')[0]?.code,
    ).toBe('invalid_label_value');
    expect(
      validateMetricSample(sample({ labels: { database: 'x'.repeat(129) } }), 'sqlserver')[0]?.code,
    ).toBe('invalid_label_value');
  });

  it('valida faixa por unidade', () => {
    const up = { name: 'db_up', type: 'gauge', unit: 'bool', labels: {} } as const;
    expect(validateMetricSample(sample({ ...up, value: 1 }), 'oracle')).toEqual([]);
    expect(validateMetricSample(sample({ ...up, value: 0.5 }), 'oracle')[0]?.code).toBe(
      'invalid_value',
    );
    const ratio = { name: 'db_cache_hit_ratio', type: 'gauge', unit: 'ratio', labels: {} } as const;
    expect(validateMetricSample(sample({ ...ratio, value: 1.2 }), 'oracle')[0]?.code).toBe(
      'invalid_value',
    );
    expect(validateMetricSample(sample({ value: -1 }), 'oracle')[0]?.code).toBe('invalid_value');
    // O schema já recusa NaN/Infinity; o catálogo também, para quem não passa pelo schema.
    expect(metricSampleSchema.safeParse({ ...sample(), value: Number.NaN }).success).toBe(false);
    const inf = { ...sample(), value: Number.POSITIVE_INFINITY };
    expect(validateMetricSample(inf, 'oracle')[0]?.code).toBe('invalid_value');
  });
});

describe('teto de séries por banco (T-99)', () => {
  const t = (db: string, table: string, name = 'db_table_live_rows') =>
    sample({
      name,
      unit: name === 'db_table_stats_age_ms' ? 'ms' : 'count',
      labels: { database: db, table },
    });

  it('métricas por objeto (table, query_id) sempre têm teto', () => {
    for (const m of METRIC_CATALOG) {
      const labels = m.labels as readonly string[];
      if (
        labels.includes('table') ||
        labels.includes('query_id') ||
        labels.includes('tablespace')
      ) {
        expect(m.maxSeriesPerDatabase, m.name).toBe(OBJECT_SERIES_PER_DATABASE);
      }
    }
  });

  it('conta por métrica e por banco; o excedente gera cardinality_exceeded', () => {
    const ok = Array.from({ length: OBJECT_SERIES_PER_DATABASE }, (_, i) => [
      t('erp', `s.t${i}`),
      t('bi', `s.t${i}`),
    ]).flat();
    ok.push(t('erp', 's.t0')); // repetida não conta duas vezes
    ok.push(t('erp', 's.extra', 'db_table_stats_age_ms')); // outra métrica, outra conta
    expect(validateMetricCardinality(ok)).toEqual([]);
    const issues = validateMetricCardinality([...ok, t('erp', 's.extra')]);
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ code: 'cardinality_exceeded' });
    expect(issues[0]!.message).toContain('db_table_live_rows tem 21 séries no banco erp');
  });

  it('métricas sem teto não são contadas', () => {
    const many = Array.from({ length: 200 }, (_, i) => sample({ labels: { database: `db${i}` } }));
    expect(validateMetricCardinality(many)).toEqual([]);
  });
});

describe('métricas do servidor (escopo host, E09-25, T-121)', () => {
  const host = (
    name: string,
    labels: Record<string, string> = {},
    over: Partial<MetricSample> = {},
  ) => {
    const def = getMetricDefinition(name)!;
    return metricSampleSchema.parse({
      name,
      type: def.type,
      unit: def.unit,
      value: 1,
      labels,
      ...over,
    });
  };

  it('cobre a lista v1 aprovada', () => {
    const names = METRIC_CATALOG.filter((m) => m.scope === 'host').map((m) => m.name);
    expect(names.sort()).toEqual(
      [
        'host_cpu_usage_ratio',
        'host_cpu_iowait_ratio',
        'host_load1',
        'host_cpu_count',
        'host_memory_total_bytes',
        'host_memory_available_bytes',
        'host_swap_total_bytes',
        'host_swap_used_bytes',
        'host_filesystem_size_bytes',
        'host_filesystem_available_bytes',
        'host_disk_read_bytes_total',
        'host_disk_written_bytes_total',
        'host_disk_busy_ms_total',
        'host_network_received_bytes_total',
        'host_network_sent_bytes_total',
        'host_uptime_ms',
      ].sort(),
    );
  });

  it('métrica com rótulo (mount, device, interface) tem teto de 20 séries por servidor', () => {
    for (const m of METRIC_CATALOG.filter((x) => x.scope === 'host')) {
      expect(m.maxSeriesPerHost, m.name).toBe(m.labels.length ? HOST_SERIES_PER_METRIC : undefined);
      expect(m.maxSeriesPerDatabase).toBeUndefined();
    }
  });

  it('host_* em items e db_* em host são recusadas (scope_mismatch)', () => {
    expect(validateMetricSample(host('host_load1'), 'host')).toEqual([]);
    expect(validateMetricSample(host('host_load1'), 'postgresql').map((i) => i.code)).toEqual([
      'scope_mismatch',
    ]);
    expect(validateMetricSample(sample(), 'host').map((i) => i.code)).toContain('scope_mismatch');
    // As de banco continuam como antes.
    expect(validateMetricSample(sample(), 'sqlserver')).toEqual([]);
  });

  it('rótulo do escopo: mount só em filesystem; database não vale no servidor', () => {
    expect(
      validateMetricSample(host('host_filesystem_size_bytes', { mount: '/' }), 'host'),
    ).toEqual([]);
    expect(
      validateMetricSample(host('host_load1', { database: 'erp' }), 'host').map((i) => i.code),
    ).toEqual(['label_not_allowed']);
    expect(
      validateMetricSample(host('host_cpu_usage_ratio', {}, { value: 1.5 }), 'host').map(
        (i) => i.code,
      ),
    ).toEqual(['invalid_value']);
  });

  it('a 21ª montagem passa do teto por servidor', () => {
    const mounts = Array.from({ length: HOST_SERIES_PER_METRIC }, (_, i) =>
      host('host_filesystem_size_bytes', { mount: `/m${i}` }),
    );
    expect(validateMetricCardinality(mounts)).toEqual([]);
    const issues = validateMetricCardinality([
      ...mounts,
      host('host_filesystem_size_bytes', { mount: '/extra' }),
    ]);
    expect(issues.map((i) => i.message)).toEqual([
      'host_filesystem_size_bytes tem 21 séries no servidor; máximo 20',
    ]);
  });
});
