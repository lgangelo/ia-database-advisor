'use client';

import type { GlobalDashboard } from '@advisor/contracts';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useWorkspace } from '@/components/AppShell';
import { FleetEmpty, FleetTools, Pager } from '@/components/FleetTools';
import { FilterBar } from '@/components/dashboards/FilterBar';
import { Notice } from '@/components/ui';
import { BankStateDonut } from '@/components/widgets/Donut';
import { TopNWidget, Widget } from '@/components/widgets/Widgets';
import { timeAgo } from '@/lib/agents';
import { api, errorMessage } from '@/lib/api';
import {
  collectorsFailingText,
  CONNECTION_USAGE_NOTE,
  ENGINE_LABELS,
  formatValue,
  NO_DATA,
} from '@/lib/dashboard';
import { useFleetList } from '@/lib/fleet';
import { BANK_LIST } from '@/lib/fleet-specs';
import { globalDashboardQuery, useDashboardFilters } from '@/lib/filters';
import { SEVERITY_LABELS, SEVERITY_ORDER } from '@/lib/findings';
import { useNewestOnly } from '@/lib/latest';
import { capacityRows, ENVIRONMENT_LABELS, HEALTH_LABELS, severityRows } from '@/lib/onboarding';
import { bankState, type FindingsList } from '@/lib/summary';

const POLL_MS = 30_000;

/**
 * Painel global (E10-04): todos os bancos da organização, com estado, achados abertos por
 * severidade e capacidade. Dados só da API (MetricsQueryService e achados); sem banco ou sem
 * telemetria, a tela diz isso em vez de mostrar números.
 */
export function GlobalDashboardView() {
  const { org } = useWorkspace();
  const [filters, setFilters] = useDashboardFilters('15m');
  const query = globalDashboardQuery(filters);
  const [data, setData] = useState<GlobalDashboard | null>(null);
  /** Problemas abertos: a situação daqui é a mesma da Visão geral, sem os silenciados. */
  const [open, setOpen] = useState<FindingsList | null>(null);
  const [error, setError] = useState<string | null>(null);
  const base = org ? `/orgs/${encodeURIComponent(org.id)}` : '';

  const newest = useNewestOnly();
  const load = useCallback(async () => {
    if (!base) return;
    const isNewest = newest(query);
    try {
      const [next, findings] = await Promise.all([
        api.get<GlobalDashboard>(`${base}/dashboard?${query}`),
        api.get<FindingsList>(`${base}/findings?state=open&limit=100`).catch(() => null),
      ]);
      if (!isNewest()) return;
      setOpen(findings);
      setData(next);
      setError(null);
    } catch (err) {
      if (!isNewest()) return;
      setError(errorMessage(err));
    }
  }, [base, newest, query]);

  useEffect(() => {
    void load();
    const t = window.setInterval(() => void load(), POLL_MS);
    return () => window.clearInterval(t);
  }, [load]);

  const banks = useMemo(
    () => (data?.instances ?? []).map((row) => ({ row, state: bankState(row, open) })),
    [data, open],
  );
  const list = useFleetList(banks, BANK_LIST);

  if (!org) return null;
  return (
    <>
      <div className="page-head">
        <div>
          <p className="eyebrow">{org.name}</p>
          <h1>Painel geral</h1>
          <p className="muted">Todos os bancos da organização, numa tela.</p>
        </div>
      </div>
      <FilterBar filters={filters} onChange={setFilters} instances={data?.options} />
      {error && <Notice kind="error">{error}</Notice>}
      {!data ? (
        !error && <p className="loading">Carregando…</p>
      ) : data.options.length === 0 ? (
        <section className="panel">
          <p className="muted empty">
            Nenhum banco cadastrado ainda. Siga os{' '}
            <a href={`${base}/primeiros-passos`}>primeiros passos</a> para instalar o agente e
            cadastrar o primeiro banco.
          </p>
        </section>
      ) : (
        <>
          {!data.metricsAvailable && (
            <Notice kind="warning">
              As métricas estão indisponíveis no momento. Os problemas abaixo continuam valendo.
            </Notice>
          )}
          {data.instances.length === 0 && (
            <Notice kind="info">
              Nenhum banco desta organização corresponde aos filtros.{' '}
              <button
                type="button"
                className="text-link"
                onClick={() => setFilters({ instanceId: null, environment: null })}
              >
                Limpar filtros
              </button>
            </Notice>
          )}
          <div className="widget-grid">
            <Widget title="Bancos por situação">
              <BankStateDonut rows={data.instances} open={open} />
            </Widget>
            <TopNWidget
              title="Problemas abertos por gravidade"
              items={severityRows(data.totals.findingsBySeverity)}
              format={(v) => String(v)}
              empty="Nenhum problema aberto."
              note={<a href={`${base}/diagnosticos`}>Ver diagnósticos →</a>}
            />
            <TopNWidget
              title="Uso de conexões"
              max={1}
              items={capacityRows(data.instances)}
              format={(v) => formatValue(v, 'ratio')}
              empty="Nenhum banco informou conexões e limite ainda."
              note={CONNECTION_USAGE_NOTE}
            />
          </div>

          <section className="panel panel-flush" aria-labelledby="bancos-painel">
            <h2 id="bancos-painel" className="panel-pad">
              Bancos
            </h2>
            <FleetTools
              list={list}
              spec={BANK_LIST}
              items={banks}
              noun="bancos"
              placeholder="Nome, tipo ou ambiente"
            />
            {list.found === 0 && list.filtered ? (
              <FleetEmpty noun="bancos" clear={list.clear} />
            ) : (
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th scope="col">Banco</th>
                      <th scope="col">Situação</th>
                      <th scope="col">Sessões ativas</th>
                      <th scope="col">Conexões</th>
                      <th scope="col">Problemas abertos</th>
                      <th scope="col">Último dado</th>
                    </tr>
                  </thead>
                  <tbody>
                    {list.items.map(({ row: r, state }) => (
                      <tr key={r.instance.id}>
                        <td>
                          <a
                            href={`${base}/servidores/bancos/${r.instance.id}?intervalo=${filters.range}`}
                          >
                            <strong>{r.instance.name}</strong>
                          </a>
                          <br />
                          <span className="muted">
                            {ENGINE_LABELS[r.instance.engine]} ·{' '}
                            {ENVIRONMENT_LABELS[r.instance.environment]}
                          </span>
                        </td>
                        <td data-label="Situação">
                          <span className={`tone-${state.level}`}>{state.label}</span>
                          {state.level === 'problem' &&
                            r.health !== 'up' &&
                            r.health !== 'down' && (
                              <>
                                <br />
                                <span className="muted">{HEALTH_LABELS[r.health]}</span>
                              </>
                            )}
                          {r.collectorsFailing > 0 && (
                            <>
                              <br />
                              <span className="muted">
                                {collectorsFailingText(r.collectorsFailing)}
                              </span>
                            </>
                          )}
                        </td>
                        <td data-label="Sessões ativas">
                          {formatValue(r.stats.activeSessions.current, 'sessions')}
                        </td>
                        <td data-label="Conexões">
                          {r.stats.connections.current === null
                            ? NO_DATA
                            : r.stats.connectionsUsableMax.current
                              ? `${formatValue(r.stats.connections.current, 'connections')} de ${formatValue(r.stats.connectionsUsableMax.current, 'connections')}`
                              : formatValue(r.stats.connections.current, 'connections')}
                        </td>
                        <td data-label="Problemas abertos">
                          {r.findings.open === 0 ? (
                            <span className="muted">nenhum</span>
                          ) : (
                            SEVERITY_ORDER.filter((s) => r.findings.bySeverity[s] > 0).map((s) => (
                              <span key={s} className={`severity severity-${s.toLowerCase()}`}>
                                {r.findings.bySeverity[s]} {SEVERITY_LABELS[s]}
                              </span>
                            ))
                          )}
                        </td>
                        <td data-label="Último dado">
                          {r.lastSampleAt ? (
                            <time dateTime={r.lastSampleAt}>{timeAgo(r.lastSampleAt)}</time>
                          ) : (
                            <span className="muted">{NO_DATA}</span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
          <Pager {...list} label="Páginas de bancos" />
          <p className="muted">Atualiza sozinho a cada {POLL_MS / 1000} segundos.</p>
        </>
      )}
    </>
  );
}
