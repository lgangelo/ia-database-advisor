import type { LatestDataItem, LatestDataResponse } from '@advisor/contracts';
import { renderToStaticMarkup } from 'react-dom/server';
import { CollectorsTable, ItemRow, TargetSummary } from '@/components/latest-data/LatestData';
import { describe, expect, it } from 'vitest';
import {
  latestDataQuery,
  latestFiltersToSearch,
  metricsMatchingName,
  parseLatestFilters,
  primaryValue,
  rawValue,
} from './lib/latest-data';

const ID = '0193f6c2-0000-7000-8000-000000000001';

const item = (over: Partial<LatestDataItem>): LatestDataItem => ({
  key: 'db_transactions_total{database="erp"}',
  metric: 'db_transactions_total',
  type: 'counter',
  unit: 'count',
  labels: { database: 'erp' },
  collector: 'postgresql.stat_database',
  status: 'fresh',
  reason: null,
  lastSampleAt: '2026-12-25T12:00:00Z',
  value: 1600,
  ratePerSecond: 10,
  expectedIntervalMs: 60_000,
  ...over,
});

describe('Últimas coletas: filtros na URL (E10-11)', () => {
  it('lê os filtros e ignora valores inválidos', () => {
    expect(
      parseLatestFilters(
        `?banco=${ID.toUpperCase()}&coletor=postgresql.locks&situacao=late&busca=pedidos&pagina=3&intervalo=6h`,
      ),
    ).toEqual({
      instanceId: ID,
      collector: 'postgresql.locks',
      status: 'late',
      search: 'pedidos',
      page: 3,
      series: null,
      range: '6h',
    });
    expect(
      parseLatestFilters('?banco=x&coletor=%22%3E&situacao=talvez&pagina=-1&intervalo=30d'),
    ).toMatchObject({ instanceId: null, collector: null, status: null, page: 1, range: '1h' });
  });

  it('grava na URL sem os padrões e preserva outros parâmetros', () => {
    expect(latestFiltersToSearch('?x=1', { status: 'missing', page: 1, range: '1h' })).toBe(
      '?x=1&situacao=missing',
    );
    expect(latestFiltersToSearch('?situacao=late&pagina=2', { status: null, page: 1 })).toBe('');
  });

  it('busca casa o nome legível no app e manda o texto para a API', () => {
    expect(metricsMatchingName('sessões')).toEqual(
      expect.arrayContaining(['db_active_sessions', 'db_blocked_sessions']),
    );
    const q = new URLSearchParams(
      latestDataQuery(parseLatestFilters('?busca=Deadlocks&pagina=2'), ID),
    );
    expect(q.get('q')).toBe('Deadlocks');
    expect(q.get('metrics')).toBe('db_deadlocks_total');
    expect(q.get('offset')).toBe('100');
    expect(q.get('targetId')).toBe(ID);
  });
});

describe('Últimas coletas: valores', () => {
  it('contador mostra por segundo e o acumulado à parte; sem amostra nunca vira zero', () => {
    expect(primaryValue(item({}))).toMatch(/\/s$/);
    expect(rawValue(item({}))).toMatch(/^acumulado: /);
    expect(primaryValue(item({ ratePerSecond: null }))).toBe('aguardando 2ª amostra');
    expect(primaryValue(item({ value: null, ratePerSecond: null }))).toBe('sem dado');
    expect(rawValue(item({ value: null }))).toBeNull();
    expect(
      primaryValue(
        item({
          type: 'gauge',
          metric: 'db_active_sessions',
          unit: 'sessions',
          value: 0,
          ratePerSecond: null,
        }),
      ),
    ).not.toBe('sem dado');
  });
});

describe('Últimas coletas: tela', () => {
  const data: LatestDataResponse = {
    target: {
      type: 'instance',
      id: ID,
      name: 'ERP',
      engine: 'postgresql',
      agent: { id: ID, name: 'srv-01', status: 'online', lastHeartbeatAt: '2026-12-25T11:59:00Z' },
    },
    generatedAt: '2026-12-25T12:00:00Z',
    windowMs: 15 * 60_000,
    collectors: [
      {
        id: 'postgresql.locks',
        cycle: 'fast',
        intervalMs: 60_000,
        state: 'error',
        lastRunAt: '2026-12-25T11:59:00Z',
        lastSuccessAt: null,
        lastError: { code: 'PERMISSION_DENIED', message: 'permissão negada' },
        runsInWindow: 15,
        failuresInWindow: 15,
      },
    ],
    counts: { fresh: 1, late: 0, missing: 1 },
    total: 2,
    items: [],
  };

  it('resumo e coletores: estado, execuções com falhas e último erro, sem SQL', () => {
    const html = renderToStaticMarkup(
      <>
        <TargetSummary data={data} />
        <CollectorsTable data={data} />
      </>,
    );
    expect(html).toContain('1 em dia');
    expect(html).toContain('1 sem dado');
    expect(html).toContain('Com erro');
    expect(html).toContain('(15)');
    expect(html).toContain('PERMISSION_DENIED');
    expect(html).toContain('15 min');
  });

  it('linha sem dado: "sem dado", motivo e detalhe do agente; sem botão de histórico', () => {
    const html = renderToStaticMarkup(
      <table>
        <tbody>
          <ItemRow
            item={item({
              key: 'db_blocked_sessions',
              metric: 'db_blocked_sessions',
              type: 'gauge',
              unit: 'sessions',
              labels: {},
              collector: 'postgresql.locks',
              status: 'missing',
              value: null,
              ratePerSecond: null,
              lastSampleAt: null,
              reason: {
                code: 'collector_error',
                message: 'O coletor postgresql.locks falhou.',
                detail: { code: 'PERMISSION_DENIED', message: 'permissão negada' },
              },
            })}
            now={data.generatedAt}
            open={false}
            onOpen={() => undefined}
          />
        </tbody>
      </table>,
    );
    expect(html).toContain('Sessões bloqueadas');
    expect(html).toContain('db_blocked_sessions');
    expect(html).toContain('sem dado');
    expect(html).toContain('Coletor falhou');
    expect(html).toContain('PERMISSION_DENIED');
    expect(html).not.toContain('<button');
  });

  it('linha de consulta: rótulos com query_id e valor por segundo; abre o histórico', () => {
    const html = renderToStaticMarkup(
      <table>
        <tbody>
          <ItemRow
            item={item({
              key: 'db_statement_executions{database="erp",query_id="123"}',
              metric: 'db_statement_executions',
              type: 'gauge',
              unit: 'count',
              labels: { database: 'erp', query_id: '123' },
              ratePerSecond: null,
              value: 42,
            })}
            now={data.generatedAt}
            open={false}
            onOpen={() => undefined}
          />
        </tbody>
      </table>,
    );
    expect(html).toContain('query_id=123');
    expect(html).toContain('aria-expanded="false"');
  });
});
