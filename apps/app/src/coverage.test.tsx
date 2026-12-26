import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  type AgentSummary,
  COLLECTOR_CYCLES,
  type InstanceDashboard,
  type MetricName,
} from '@advisor/contracts';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  CollectorsWidget,
  TopWaitsWidget,
  WaitsHeatmapWidget,
} from '@/components/widgets/InstanceWidgets';
import { type CollectorState, collectorStates, missingReasons } from '@/lib/coverage';
import { collectorName, waitClassLabel } from '@/lib/dashboard';

const state = (id: string, s: CollectorState['state'], error?: [string, string]): CollectorState =>
  ({
    id,
    instanceRef: 'i1',
    state: s,
    lastSuccessAt: null,
    lastError: error ? { code: error[0], message: error[1] } : null,
  }) as CollectorState;
const d = (missing: MetricName[], engine = 'postgresql') =>
  ({ instance: { id: 'i1', agentId: 'a1', engine }, coverage: { missing } }) as InstanceDashboard;
const reason = (m: MetricName, states: CollectorState[] | null, engine?: string) =>
  missingReasons(d([m], engine), states)[0]!.reason;

describe('por que falta cada métrica', () => {
  it('não coletada na engine, sem relato do agente e agrupamento por motivo', () => {
    expect(reason('db_cpu_usage_ratio', null)).toBe('O agente não coleta no PostgreSQL.');
    expect(reason('db_active_sessions', null)).toMatch(/ainda não informou/);
    const g = missingReasons(
      d(['db_query_duration_ms', 'db_statement_executions', 'db_cpu_usage_ratio']),
      [state('postgresql.statements', 'disabled'), state('postgresql.query_stats', 'disabled')],
    );
    expect(g.map((x) => x.metrics.length)).toEqual([2, 1]);
  });

  it('pg_stat_statements: ausente ou não carregada, sempre com o impacto do reinício', () => {
    const absent = reason('db_query_duration_ms', [state('postgresql.statements', 'disabled')]);
    expect(absent).toContain('não está instalada');
    const notLoaded = reason('db_query_duration_ms', [
      state('postgresql.statements', 'disabled', [
        'UNSUPPORTED',
        'pg_stat_statements instalado, mas não carregado (falta em shared_preload_libraries)',
      ]),
    ]);
    expect(notLoaded).toContain('não carregada');
    for (const t of [absent, notLoaded]) {
      expect(t).toContain('opcional');
      expect(t).toContain('derruba as conexões');
    }
  });

  it('erro, permissão, espera pela primeira coleta e coletor sem valor', () => {
    const m = 'db_table_live_rows';
    const c = 'postgresql.table_stats';
    expect(reason(m, [state(c, 'error', ['TIMEOUT', 'demorou'])])).toContain('falhou: demorou');
    expect(reason(m, [state(c, 'error', ['PERMISSION_DENIED', 'x'])])).toMatch(/permissão/);
    expect(reason(m, [state(c, 'starting')])).toContain('5 minutos');
    expect(reason(m, [state(c, 'ok')])).toContain('não havia o que medir');
    expect(reason('db_table_stats_age_ms', [state(c, 'ok')])).toContain('estatísticas');
  });

  it('usa só os coletores deste banco', () => {
    const agents = [
      {
        id: 'a1',
        heartbeat: {
          collectors: [
            state('postgresql.locks', 'ok'),
            { ...state('postgresql.waits', 'ok'), instanceRef: 'outro' },
          ],
        },
      },
    ] as unknown as AgentSummary[];
    expect(collectorStates(agents, { id: 'i1', agentId: 'a1' })?.map((s) => s.id)).toEqual([
      'postgresql.locks',
    ]);
    expect(collectorStates(agents, { id: 'i1', agentId: 'x' })).toBeNull();
  });
});

describe('nomes legíveis', () => {
  it('todo coletor do agente tem nome em português', () => {
    for (const id of Object.keys(COLLECTOR_CYCLES)) expect(collectorName(id)).not.toBe(id);
  });

  it('toda classe de espera que o agente envia tem nome', () => {
    const dir = join(__dirname, '..', '..', '..', 'agent', 'internal', 'collectors');
    const sql = readFileSync(join(dir, 'sqlserver', 'waitclass.go'), 'utf8');
    const classes = new Set([...sql.matchAll(/\{"[A-Z_]+", "([a-z_]+)"\}/g)].map((m) => m[1]!));
    for (const f of ['postgresql/waits.go', 'oracle/normalize.go']) {
      const list = /[wW]aitClasses = \[\]string\{([^}]*)\}/.exec(
        readFileSync(join(dir, f), 'utf8'),
      )![1]!;
      for (const m of list.matchAll(/"([a-z_]+)"/g)) classes.add(m[1]!);
    }
    expect(classes.size).toBeGreaterThan(15);
    for (const c of [...classes, 'other']) expect(waitClassLabel(c), c).not.toBe(c);
  });

  it('coletor mostra o nome e guarda o técnico no title', () => {
    const html = renderToStaticMarkup(
      <CollectorsWidget
        title="Coletores"
        d={
          {
            coverage: { expected: [], received: [], missing: [], ratio: 0 },
            collectors: [
              {
                collector: 'postgresql.table_scans',
                up: true,
                lastSampleAt: null,
                failures: 0,
                samples: 1,
              },
            ],
          } as unknown as InstanceDashboard
        }
      />,
    );
    expect(html).toContain('title="postgresql.table_scans"');
    expect(html).toContain('Leituras completas e uso de índices');
    expect(html).not.toContain('>postgresql.table_scans');
  });
});

describe('esperas zeradas', () => {
  const waits = (v: number, classes = ['buffer_io']) => ({
    classes,
    buckets: [0],
    cells: classes.map((_, i): [number, number, number] => [0, i, v]),
    top: classes.map((label) => ({ label, value: v })),
  });
  it('medido e zerado ≠ não medido; com espera, nome legível', () => {
    for (const W of [WaitsHeatmapWidget, TopWaitsWidget]) {
      expect(renderToStaticMarkup(<W title="W" waits={waits(0)} />)).toContain(
        'Nenhuma espera no intervalo',
      );
      expect(renderToStaticMarkup(<W title="W" waits={waits(0, [])} />)).toContain(
        'Nenhum dado de espera recebido',
      );
      const html = renderToStaticMarkup(<W title="W" waits={waits(5)} />);
      expect(html).toContain('Disco: dados');
      expect(html).not.toContain('buffer_io');
    }
  });
});

describe('leituras novas do Oracle (T-171)', () => {
  it('mostra o GRANT como veio, sem pontuação dobrada', () => {
    const message = 'falta liberar esta leitura; rode como SYSDBA: GRANT SELECT ON X TO C##M;';
    const states = [state('oracle.rman', 'disabled', ['OPTIONAL_GRANT_MISSING', message])];
    expect(reason('db_backup_age_ms', states, 'oracle')).toBe(`Coleta desligada: ${message}`);
  });
  it('agente antigo: pede para atualizar', () => {
    expect(reason('db_standby_count', [state('oracle.waits', 'ok')], 'oracle')).toContain(
      'Atualize o agente',
    );
  });
});
