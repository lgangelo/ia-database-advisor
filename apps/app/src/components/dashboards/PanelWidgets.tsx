'use client';

import {
  type FindingSummary,
  type GlobalDashboard,
  type InstanceDashboard,
  type PanelLayout,
  type PanelWidget,
  WIDGET_CATALOG,
} from '@advisor/contracts';
import { memo, useCallback, useEffect, useMemo, useState } from 'react';
import { EChart } from '@/components/widgets/EChart';
import { FindingsListWidget, StatWidget, TopNWidget, Widget } from '@/components/widgets/Widgets';
import { timeAgo } from '@/lib/agents';
import { api, ApiError, errorMessage } from '@/lib/api';
import {
  collectorLabel,
  CONNECTION_USAGE_NOTE,
  connectionCapacityText,
  coverageText,
  formatBytes,
  formatDurationMs,
  formatValue,
  METRIC_LABELS,
  NO_DATA,
  seriesSummary,
  timeSeriesOption,
  waitHeatmapOption,
} from '@/lib/dashboard';
import { type DashboardFilters, globalDashboardQuery } from '@/lib/filters';
import { SEVERITY_LABELS, SEVERITY_ORDER } from '@/lib/findings';
import { capacityRows, HEALTH_LABELS, severityRows } from '@/lib/onboarding';
import {
  PLAIN_STATE_LABELS,
  plainAttention,
  plainState,
  plainSummary,
  plainSummaryLines,
} from '@/lib/panels';

const POLL_MS = 30_000;

export interface InstanceData {
  data: InstanceDashboard | null;
  error: string | null;
  findings: FindingSummary[] | null;
  findingsError: string | null;
}

export interface PanelData {
  base: string;
  filters: DashboardFilters;
  global: GlobalDashboard | null;
  globalError: string | null;
  instances: ReadonlyMap<string, InstanceData>;
}

/** Banco de que um widget de banco precisa: o fixado nele ou o do filtro. */
export function widgetInstanceId(w: PanelWidget, filters: DashboardFilters): string | null {
  return WIDGET_CATALOG[w.type].scope === 'instance' ? (w.instanceId ?? filters.instanceId) : null;
}

/**
 * Busca só o que o layout usa: o painel global (filtrado) se houver widget da organização, e o
 * painel de cada banco usado por widget de banco. Tudo pela API (MetricsQueryService por trás).
 */
export function usePanelData(
  orgId: string,
  layout: PanelLayout,
  filters: DashboardFilters,
): PanelData & { reload: () => Promise<void> } {
  const base = `/orgs/${encodeURIComponent(orgId)}`;
  const needsOrg = layout.widgets.some((w) => WIDGET_CATALOG[w.type].scope === 'org');
  const ids = useMemo(
    () =>
      [
        ...new Set(
          layout.widgets.map((w) => widgetInstanceId(w, filters)).filter((x): x is string => !!x),
        ),
      ].sort(),
    [layout, filters],
  );
  const idsKey = ids.join(',');
  const idCount = ids.length;
  const query = globalDashboardQuery(filters);
  const [global, setGlobal] = useState<GlobalDashboard | null>(null);
  const [globalError, setGlobalError] = useState<string | null>(null);
  const [instances, setInstances] = useState<Map<string, InstanceData>>(new Map());

  const reload = useCallback(async () => {
    if (!orgId) return;
    const jobs: Promise<void>[] = [];
    if (needsOrg) {
      jobs.push(
        api.get<GlobalDashboard>(`${base}/dashboard?${query}`).then(
          (g) => {
            setGlobal(g);
            setGlobalError(null);
          },
          (err) => setGlobalError(errorMessage(err)),
        ),
      );
    }
    const next = new Map<string, InstanceData>();
    for (const id of idsKey ? idsKey.split(',') : []) {
      const url = `${base}/instances/${encodeURIComponent(id)}`;
      jobs.push(
        Promise.all([
          api.get<InstanceDashboard>(`${url}/dashboard?range=${filters.range}`).then(
            (data) => ({ data, error: null }),
            (err) => ({
              data: null,
              error:
                err instanceof ApiError && err.status === 404
                  ? 'Banco não encontrado nesta organização.'
                  : errorMessage(err),
            }),
          ),
          api
            .get<{ items: FindingSummary[] }>(
              `${base}/findings?state=open&instanceId=${encodeURIComponent(id)}&limit=20`,
            )
            .then(
              (r) => ({ findings: r.items, findingsError: null }),
              (err) => ({ findings: null, findingsError: errorMessage(err) }),
            ),
        ]).then(([d, f]) => {
          next.set(id, { ...d, ...f });
        }),
      );
    }
    await Promise.all(jobs);
    setInstances(next);
  }, [base, filters.range, idsKey, needsOrg, orgId, query]);

  useEffect(() => {
    void reload();
    // Muitos bancos fixados: espaça para não estourar o limite de consultas por minuto da API.
    const t = window.setInterval(() => void reload(), Math.max(POLL_MS, idCount * 2_000));
    return () => window.clearInterval(t);
  }, [reload, idCount]);

  // Mesmo objeto enquanto os dados não mudam: editar o layout não redesenha os gráficos.
  const { instanceId, environment, range } = filters;
  return useMemo(
    () => ({
      base,
      filters: { instanceId, environment, range },
      global,
      globalError,
      instances,
      reload,
    }),
    [base, instanceId, environment, range, global, globalError, instances, reload],
  );
}

/** Conteúdo de um widget. Sem dado: diz que não há dado, nunca zero nem "tudo bem". */
export const PanelWidgetView = memo(
  WidgetView,
  (a, b) =>
    a.data === b.data &&
    a.widget.type === b.widget.type &&
    a.widget.instanceId === b.widget.instanceId,
);

function WidgetView({ widget, data }: { widget: PanelWidget; data: PanelData }) {
  const entry = WIDGET_CATALOG[widget.type];
  if (entry.scope === 'org') return <OrgWidget widget={widget} data={data} />;
  const id = widgetInstanceId(widget, data.filters);
  if (!id) {
    return (
      <Widget title={entry.title}>
        <p className="muted empty">Escolha um banco no filtro do painel para ver este widget.</p>
      </Widget>
    );
  }
  const inst = data.instances.get(id);
  if (!inst) {
    return (
      <Widget title={entry.title}>
        <p className="loading">Carregando…</p>
      </Widget>
    );
  }
  if (!inst.data) {
    return (
      <Widget title={entry.title}>
        <p className="muted empty">{inst.error ?? 'Sem dado.'}</p>
      </Widget>
    );
  }
  return <InstanceWidget widget={widget} d={inst.data} inst={inst} base={data.base} />;
}

function OrgWidget({ widget, data }: { widget: PanelWidget; data: PanelData }) {
  const entry = WIDGET_CATALOG[widget.type];
  const g = data.global;
  if (!g) {
    return (
      <Widget title={entry.title}>
        {data.globalError ? (
          <p className="muted empty">{data.globalError}</p>
        ) : (
          <p className="loading">Carregando…</p>
        )}
      </Widget>
    );
  }
  const base = data.base;
  switch (widget.type) {
    case 'org.status':
      return (
        <Widget title={entry.title}>
          <p className="stat-value">{g.totals.instances}</p>
          <p className="muted stat-detail">
            {g.totals.instances === 0
              ? 'Nenhum banco neste filtro.'
              : (['up', 'down', 'no_data', 'unknown'] as const)
                  .filter((h) => g.totals.byHealth[h])
                  .map((h) => `${g.totals.byHealth[h]} ${HEALTH_LABELS[h].toLowerCase()}`)
                  .join(' · ')}
          </p>
        </Widget>
      );
    case 'org.findings':
      return (
        <TopNWidget
          title={entry.title}
          items={severityRows(g.totals.findingsBySeverity)}
          format={(v) => String(v)}
          empty="Nenhum achado aberto."
          note={<a href={`${base}/diagnosticos`}>Ver diagnósticos →</a>}
        />
      );
    case 'org.capacity':
      return (
        <TopNWidget
          title={entry.title}
          items={capacityRows(g.instances)}
          format={(v) => formatValue(v, 'ratio')}
          empty="Nenhum banco informou conexões e limite ainda."
          note={CONNECTION_USAGE_NOTE}
        />
      );
    case 'org.instances':
      return (
        <Widget title={entry.title}>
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
                {g.instances.length === 0 && (
                  <tr>
                    <td colSpan={6} className="muted">
                      Nenhum banco neste filtro.
                    </td>
                  </tr>
                )}
                {g.instances.map((r) => (
                  <tr key={r.instance.id}>
                    <td>
                      <a
                        href={`${base}/servidores/bancos/${r.instance.id}?intervalo=${data.filters.range}`}
                      >
                        <strong>{r.instance.name}</strong>
                      </a>
                    </td>
                    <td>
                      {HEALTH_LABELS[r.health]}
                      {r.collectorsFailing > 0 && (
                        <>
                          <br />
                          <span className="muted">{r.collectorsFailing} coletor(es) com falha</span>
                        </>
                      )}
                    </td>
                    <td>{formatValue(r.stats.activeSessions.current, 'sessions')}</td>
                    <td>{formatValue(r.stats.connections.current, 'connections')}</td>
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
        </Widget>
      );
    case 'org.plain_summary':
      return (
        <Widget title={entry.title}>
          <ul className="plain-summary">
            {plainSummaryLines(plainSummary(g)).map((l) => (
              <li key={l.text} className={`tone-${l.tone}`}>
                {l.text}
              </li>
            ))}
          </ul>
        </Widget>
      );
    case 'org.plain_instances':
      return (
        <Widget title={entry.title}>
          {g.instances.length === 0 ? (
            <p className="muted empty">Nenhum banco neste filtro.</p>
          ) : (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th scope="col">Banco</th>
                    <th scope="col">Situação</th>
                    <th scope="col">Pede atenção</th>
                    <th scope="col">Última notícia</th>
                  </tr>
                </thead>
                <tbody>
                  {g.instances.map((r) => {
                    const st = plainState(r);
                    return (
                      <tr key={r.instance.id}>
                        <td>
                          <strong>{r.instance.name}</strong>
                        </td>
                        <td
                          className={`tone-${st === 'ok' ? 'ok' : st === 'stopped' ? 'bad' : 'warn'}`}
                        >
                          {PLAIN_STATE_LABELS[st]}
                        </td>
                        <td>{plainAttention(r)}</td>
                        <td>
                          {r.lastSampleAt ? (
                            <time dateTime={r.lastSampleAt}>{timeAgo(r.lastSampleAt)}</time>
                          ) : (
                            <span className="muted">sem informação</span>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </Widget>
      );
    default:
      return null;
  }
}

function InstanceWidget(props: {
  widget: PanelWidget;
  d: InstanceDashboard;
  inst: InstanceData;
  base: string;
}) {
  const { widget, d, inst, base } = props;
  const entry = WIDGET_CATALOG[widget.type];
  // Widget fixado num banco leva o nome dele no título; o do filtro já aparece no filtro.
  const title = widget.instanceId ? `${entry.title} · ${d.instance.name}` : entry.title;
  if (!d.hasData && widget.type !== 'db.findings') {
    return (
      <Widget title={title}>
        <p className="muted empty">Ainda não há telemetria deste banco no intervalo.</p>
      </Widget>
    );
  }
  switch (widget.type) {
    case 'db.active_sessions':
      return <StatWidget title={title} stat={d.stats.activeSessions} />;
    case 'db.blocked_sessions':
      return (
        <StatWidget
          title={title}
          stat={d.stats.blockedSessions}
          detail={
            d.stats.deadlocks.total === null
              ? 'Deadlocks: sem dado'
              : `Deadlocks no intervalo: ${d.stats.deadlocks.total}`
          }
        />
      );
    case 'db.connection_usage':
      return (
        <StatWidget
          title={title}
          stat={d.stats.connectionUsage}
          detail={connectionCapacityText(d)}
        />
      );
    case 'db.cache_hit':
      return <StatWidget title={title} stat={d.stats.cacheHitRatio} />;
    case 'db.cpu':
      return <StatWidget title={title} stat={d.stats.cpuUsage} />;
    case 'db.sessions_chart':
      return (
        <Widget title={title} note={d.series.sessions.map(seriesSummary).join(' ')}>
          <EChart
            option={(t) => timeSeriesOption(d.series.sessions, t)}
            label={`Gráfico de sessões ativas e bloqueadas de ${d.instance.name}`}
          />
        </Widget>
      );
    case 'db.connections_chart':
      return (
        <Widget title={title} note={d.series.connections.map(seriesSummary).join(' ')}>
          <EChart
            option={(t) => timeSeriesOption(d.series.connections, t)}
            label={`Gráfico de conexões abertas e limite utilizável de ${d.instance.name}`}
          />
        </Widget>
      );
    case 'db.waits_heatmap':
      return (
        <Widget
          title={title}
          note="Tempo de espera por segundo em cada intervalo; mais claro, mais espera."
        >
          {d.waits.classes.length === 0 ? (
            <p className="muted empty">Nenhum wait recebido no intervalo.</p>
          ) : (
            <EChart
              option={(t) => waitHeatmapOption(d.waits, t)}
              height={Math.max(160, 28 * d.waits.classes.length + 72)}
              label={`Mapa de calor de waits: ${d.waits.classes.join(', ')}`}
            />
          )}
        </Widget>
      );
    case 'db.top_waits':
      return (
        <TopNWidget
          title={title}
          items={d.waits.top}
          format={formatDurationMs}
          empty="Nenhum wait recebido no intervalo."
        />
      );
    case 'db.top_sizes':
      return (
        <TopNWidget
          title={title}
          items={d.topDatabasesBySize}
          format={formatBytes}
          empty="Tamanho dos bancos ainda não recebido."
        />
      );
    case 'db.collectors':
      return (
        <Widget title={title} note={coverageText(d.coverage)}>
          {d.collectors.length === 0 ? (
            <p className="muted empty">Nenhum coletor informou estado no intervalo.</p>
          ) : (
            <ul className="collector-list">
              {d.collectors.map((c) => (
                <li key={c.collector}>
                  <span className={`dot ${c.up ? 'dot-ok' : 'dot-fail'}`} aria-hidden="true" />
                  <span>
                    {collectorLabel(c.collector)}
                    <br />
                    <span className="muted">
                      {c.up ? 'ok' : 'falhou'} ·{' '}
                      {c.lastSampleAt ? timeAgo(c.lastSampleAt) : 'nunca'}
                    </span>
                  </span>
                </li>
              ))}
            </ul>
          )}
        </Widget>
      );
    case 'db.coverage':
      return (
        <Widget title={title} note="Métricas sem dado não contam como saudáveis.">
          <p>{coverageText(d.coverage)}</p>
          {d.coverage.missing.length > 0 && (
            <p className="muted">
              Sem dado: {d.coverage.missing.map((m) => METRIC_LABELS[m]).join(', ')}.
            </p>
          )}
        </Widget>
      );
    case 'db.findings':
      return <FindingsListWidget items={inst.findings} base={base} error={inst.findingsError} />;
    default:
      return null;
  }
}
