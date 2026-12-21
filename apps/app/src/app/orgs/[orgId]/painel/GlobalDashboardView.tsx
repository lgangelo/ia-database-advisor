'use client';

import type { DashboardRange, GlobalDashboard } from '@advisor/contracts';
import { useCallback, useEffect, useState } from 'react';
import { useWorkspace } from '@/components/AppShell';
import { Notice } from '@/components/ui';
import { TopNWidget, Widget } from '@/components/widgets/Widgets';
import { timeAgo } from '@/lib/agents';
import { api, errorMessage } from '@/lib/api';
import { formatValue, NO_DATA, RANGE_OPTIONS } from '@/lib/dashboard';
import { SEVERITY_LABELS, SEVERITY_ORDER } from '@/lib/findings';
import { capacityRows, HEALTH_LABELS, severityRows } from '@/lib/onboarding';

const POLL_MS = 30_000;

/**
 * Painel global (E10-04): todos os bancos da organização, com estado, achados abertos por
 * severidade e capacidade. Dados só da API (MetricsQueryService e achados); sem banco ou sem
 * telemetria, a tela diz isso em vez de mostrar números.
 */
export function GlobalDashboardView() {
  const { org } = useWorkspace();
  const [range, setRange] = useState<DashboardRange>('15m');
  const [data, setData] = useState<GlobalDashboard | null>(null);
  const [error, setError] = useState<string | null>(null);
  const base = org ? `/orgs/${encodeURIComponent(org.id)}` : '';

  const load = useCallback(async () => {
    if (!base) return;
    try {
      setData(await api.get<GlobalDashboard>(`${base}/dashboard?range=${range}`));
      setError(null);
    } catch (err) {
      setError(errorMessage(err));
    }
  }, [base, range]);

  useEffect(() => {
    void load();
    const t = window.setInterval(() => void load(), POLL_MS);
    return () => window.clearInterval(t);
  }, [load]);

  if (!org) return null;
  return (
    <>
      <div className="page-head">
        <div>
          <p className="eyebrow">{org.name}</p>
          <h1>Painel</h1>
          <p className="muted">Todos os bancos da organização, numa tela.</p>
        </div>
        <div className="row" role="group" aria-label="Intervalo">
          {RANGE_OPTIONS.filter((o) => o.key === '15m' || o.key === '1h').map((o) => (
            <button
              key={o.key}
              type="button"
              className={o.key === range ? undefined : 'secondary'}
              aria-pressed={o.key === range}
              onClick={() => setRange(o.key)}
            >
              {o.label}
            </button>
          ))}
        </div>
      </div>
      {error && <Notice kind="error">{error}</Notice>}
      {!data ? (
        !error && <p className="loading">Carregando…</p>
      ) : data.instances.length === 0 ? (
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
              As métricas estão indisponíveis no momento. Os achados abaixo continuam valendo.
            </Notice>
          )}
          <div className="widget-grid">
            <Widget title="Bancos">
              <p className="stat-value">{data.totals.instances}</p>
              <p className="muted stat-detail">
                {(['up', 'down', 'no_data', 'unknown'] as const)
                  .filter((h) => data.totals.byHealth[h])
                  .map((h) => `${data.totals.byHealth[h]} ${HEALTH_LABELS[h].toLowerCase()}`)
                  .join(' · ')}
              </p>
            </Widget>
            <TopNWidget
              title="Achados abertos por severidade"
              items={severityRows(data.totals.findingsBySeverity)}
              format={(v) => String(v)}
              empty="Nenhum achado aberto."
              note={<a href={`${base}/diagnosticos`}>Ver diagnósticos →</a>}
            />
            <TopNWidget
              title="Uso de conexões"
              items={capacityRows(data.instances)}
              format={(v) => formatValue(v, 'ratio')}
              empty="Nenhum banco informou conexões e limite ainda."
              note="Conexões abertas sobre o limite utilizável (db_connections_usable_max)."
            />
          </div>

          <section className="panel panel-flush" aria-labelledby="bancos-painel">
            <h2 id="bancos-painel" className="panel-pad">
              Bancos
            </h2>
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th scope="col">Banco</th>
                    <th scope="col">Estado</th>
                    <th scope="col">Sessões ativas</th>
                    <th scope="col">Conexões</th>
                    <th scope="col">Achados abertos</th>
                    <th scope="col">Última amostra</th>
                  </tr>
                </thead>
                <tbody>
                  {data.instances.map((r) => (
                    <tr key={r.instance.id}>
                      <td>
                        <a href={`${base}/servidores/bancos/${r.instance.id}`}>
                          <strong>{r.instance.name}</strong>
                        </a>
                        <br />
                        <span className="muted">{r.instance.engine}</span>
                      </td>
                      <td>
                        <span
                          className={`dot ${r.health === 'up' ? 'dot-ok' : r.health === 'down' ? 'dot-fail' : ''}`}
                          aria-hidden="true"
                        />{' '}
                        {HEALTH_LABELS[r.health]}
                        {r.collectorsFailing > 0 && (
                          <>
                            <br />
                            <span className="muted">
                              {r.collectorsFailing} coletor(es) com falha
                            </span>
                          </>
                        )}
                      </td>
                      <td>{formatValue(r.stats.activeSessions.current, 'sessions')}</td>
                      <td>
                        {r.stats.connections.current === null
                          ? NO_DATA
                          : r.stats.connectionsUsableMax.current
                            ? `${formatValue(r.stats.connections.current, 'connections')} de ${formatValue(r.stats.connectionsUsableMax.current, 'connections')}`
                            : formatValue(r.stats.connections.current, 'connections')}
                      </td>
                      <td>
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
                      <td>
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
          </section>
          <p className="muted">Atualiza sozinho a cada {POLL_MS / 1000} segundos.</p>
        </>
      )}
    </>
  );
}
