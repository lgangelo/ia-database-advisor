'use client';

import {
  type AgentSummary,
  type FindingSummary,
  type GlobalDashboard,
  type InstanceDashboard,
  type ManagementOverview,
  type PanelLayout,
  type PanelWidget,
  WIDGET_CATALOG,
} from '@advisor/contracts';
import { memo, useCallback, useEffect, useMemo, useState } from 'react';
import { BankStateDonut } from '@/components/widgets/Donut';
import { EChart } from '@/components/widgets/EChart';
import {
  CollectorsWidget,
  CoverageWidget,
  TopWaitsWidget,
  WaitsHeatmapWidget,
} from '@/components/widgets/InstanceWidgets';
import { FindingsListWidget, StatWidget, TopNWidget, Widget } from '@/components/widgets/Widgets';
import { timeAgo } from '@/lib/agents';
import { api, ApiError, errorMessage } from '@/lib/api';
import { useNewestOnly } from '@/lib/latest';
import { collectorStates } from '@/lib/coverage';
import {
  collectorsFailingText,
  CONNECTION_USAGE_NOTE,
  connectionCapacityText,
  formatBytes,
  formatValue,
  NO_DATA,
  seriesSummary,
  statTrails,
  timeSeriesOption,
} from '@/lib/dashboard';
import { type DashboardFilters, globalDashboardQuery } from '@/lib/filters';
import { filteredSummary, managementPeriod, usesManagement } from '@/lib/management';
import { bankState, type FindingsList } from '@/lib/summary';
import { type ManagementData, ManagementWidget } from './ManagementWidgets';
import { SEVERITY_LABELS, SEVERITY_ORDER } from '@/lib/findings';
import { capacityRows, HEALTH_LABELS, severityRows } from '@/lib/onboarding';
import { plainAttention, plainSummary, plainSummaryLines } from '@/lib/panels';

const POLL_MS = 30_000;

export interface InstanceData {
  data: InstanceDashboard | null;
  error: string | null;
  findings: FindingSummary[] | null;
  findingsError: string | null;
}

export interface PanelData {
  base: string;
  range: DashboardFilters['range'];
  /** Banco dos widgets de um banco só (ver `panelBank`). */
  bankId: string | null;
  global: GlobalDashboard | null;
  globalError: string | null;
  instances: ReadonlyMap<string, InstanceData>;
  /** Relato dos agentes (só com o widget de cobertura, para explicar o que falta). */
  agents: readonly AgentSummary[];
  management: ManagementData;
}

const NO_MANAGEMENT: ManagementData = {
  overview: null,
  overviewError: null,
  summary: null,
  summaryError: null,
  open: null,
};

/** Banco de que um widget de banco precisa: o fixado nele ou o do painel. */
export function widgetInstanceId(w: PanelWidget, bankId: string | null): string | null {
  return WIDGET_CATALOG[w.type].scope === 'instance' ? (w.instanceId ?? bankId) : null;
}

/**
 * Busca só o que o layout usa: o painel global (filtrado) se houver widget da organização, e o
 * painel de cada banco usado por widget de banco. Tudo pela API (MetricsQueryService por trás).
 */
export function usePanelData(
  orgId: string,
  layout: PanelLayout,
  filters: DashboardFilters,
  bankId: string | null = filters.instanceId,
): PanelData & { reload: () => Promise<void> } {
  const base = `/orgs/${encodeURIComponent(orgId)}`;
  const needsManagement = usesManagement(layout);
  const needsOrg = layout.widgets.some(
    (w) => WIDGET_CATALOG[w.type].scope === 'org' && !w.type.startsWith('org.mgmt_'),
  );
  const ids = useMemo(
    () =>
      [
        ...new Set(
          layout.widgets.map((w) => widgetInstanceId(w, bankId)).filter((x): x is string => !!x),
        ),
      ].sort(),
    [layout, bankId],
  );
  const idsKey = ids.join(',');
  const idCount = ids.length;
  const query = globalDashboardQuery(filters);
  const [global, setGlobal] = useState<GlobalDashboard | null>(null);
  const [globalError, setGlobalError] = useState<string | null>(null);
  const [management, setManagement] = useState<ManagementData>(NO_MANAGEMENT);
  const [instances, setInstances] = useState<Map<string, InstanceData>>(new Map());
  const [agents, setAgents] = useState<readonly AgentSummary[]>([]);
  const needsAgents = layout.widgets.some((w) => w.type === 'db.coverage');
  useEffect(() => {
    if (!orgId || !needsAgents) return;
    api.get<{ items: AgentSummary[] }>(`${base}/agents`).then(
      (r) => setAgents(r.items),
      () => undefined,
    );
  }, [base, orgId, needsAgents]);

  const newest = useNewestOnly();
  const reload = useCallback(async () => {
    if (!orgId) return;
    const isNewest = newest(`${query} ${idsKey} ${filters.range}`);
    const jobs: Promise<void>[] = [];
    if (needsOrg) {
      jobs.push(
        api.get<GlobalDashboard>(`${base}/dashboard?${query}`).then(
          (g) => {
            if (!isNewest()) return;
            setGlobal(g);
            setGlobalError(null);
          },
          (err) => {
            if (isNewest()) setGlobalError(errorMessage(err));
          },
        ),
      );
    }
    if (needsManagement) {
      // Só banco e ambiente: o período é 7 ou 30 dias; a situação de agora é a da Visão geral.
      const only = new URLSearchParams(query);
      only.delete('range');
      const suffix = only.size ? `&${only.toString()}` : '';
      jobs.push(
        Promise.all([
          api
            .get<ManagementOverview>(
              `${base}/management?period=${managementPeriod(filters.range)}${suffix}`,
            )
            .then(
              (overview) => ({ overview, overviewError: null }),
              (err) => ({ overview: null, overviewError: errorMessage(err) }),
            ),
          Promise.all([
            api.get<GlobalDashboard>(`${base}/dashboard?range=15m${suffix}`),
            api.get<FindingsList>(`${base}/findings?state=open&limit=100`).catch(() => null),
            api.get<{ items: AgentSummary[] }>(`${base}/agents`).catch(() => null),
          ]).then(
            ([g, open, a]) => ({
              summary: filteredSummary(g, open, a?.items ?? null),
              summaryError: null,
              open,
            }),
            (err) => ({ summary: null, summaryError: errorMessage(err), open: null }),
          ),
        ]).then(([a, b]) => {
          if (isNewest()) setManagement({ ...a, ...b });
        }),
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
    if (isNewest()) setInstances(next);
  }, [base, filters.range, idsKey, newest, needsManagement, needsOrg, orgId, query]);

  useEffect(() => {
    void reload();
    // Muitos bancos fixados: espaça para não estourar o limite de consultas por minuto da API.
    const t = window.setInterval(() => void reload(), Math.max(POLL_MS, idCount * 2_000));
    return () => window.clearInterval(t);
  }, [reload, idCount]);

  // Mesmo objeto enquanto os dados não mudam: editar o layout não redesenha os gráficos.
  return useMemo(
    () => ({
      base,
      range: filters.range,
      bankId,
      global,
      globalError,
      instances,
      agents,
      management,
      reload,
    }),
    [base, filters.range, bankId, global, globalError, instances, agents, management, reload],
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
  if (widget.type.startsWith('org.mgmt_')) {
    return <ManagementWidget type={widget.type} data={data.management} base={data.base} />;
  }
  if (entry.scope === 'org') return <OrgWidget widget={widget} data={data} />;
  const id = widgetInstanceId(widget, data.bankId);
  if (!id) {
    return (
      <Widget title={entry.title}>
        <p className="muted empty">Nenhum banco para mostrar neste bloco.</p>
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
  return (
    <InstanceWidget
      widget={widget}
      d={inst.data}
      inst={inst}
      base={data.base}
      agents={data.agents}
    />
  );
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
          <BankStateDonut rows={g.instances} />
        </Widget>
      );
    case 'org.findings':
      return (
        <TopNWidget
          title={entry.title}
          items={severityRows(g.totals.findingsBySeverity)}
          format={(v) => String(v)}
          empty="Nenhum problema aberto."
          note={<a href={`${base}/diagnosticos`}>Ver diagnósticos →</a>}
        />
      );
    case 'org.capacity':
      return (
        <TopNWidget
          title={entry.title}
          max={1}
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
                  <th scope="col">Situação</th>
                  <th scope="col">Sessões ativas</th>
                  <th scope="col">Conexões</th>
                  <th scope="col">Problemas abertos</th>
                  <th scope="col">Último dado</th>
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
                        href={`${base}/servidores/bancos/${r.instance.id}?intervalo=${data.range}`}
                      >
                        <strong>{r.instance.name}</strong>
                      </a>
                    </td>
                    <td data-label="Situação">
                      {HEALTH_LABELS[r.health]}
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
                      {formatValue(r.stats.connections.current, 'connections')}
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
                    // A mesma situação da Visão geral.
                    const st = bankState(r, null);
                    return (
                      <tr key={r.instance.id}>
                        <td>
                          <strong>{r.instance.name}</strong>
                        </td>
                        <td
                          data-label="Situação"
                          className={`tone-${st.level === 'ok' ? 'ok' : st.level === 'problem' ? 'bad' : 'warn'}`}
                        >
                          {st.label}
                        </td>
                        <td data-label="Pede atenção">{plainAttention(r)}</td>
                        <td data-label="Última notícia">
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
  agents: readonly AgentSummary[];
}) {
  const { widget, d, inst, base, agents } = props;
  const entry = WIDGET_CATALOG[widget.type];
  // Widget fixado num banco leva o nome dele no título; o do filtro já aparece no filtro.
  const title = widget.instanceId ? `${entry.title} · ${d.instance.name}` : entry.title;
  if (!d.hasData && widget.type !== 'db.findings') {
    return (
      <Widget title={title}>
        <p className="muted empty">Ainda não há dados deste banco no intervalo.</p>
      </Widget>
    );
  }
  switch (widget.type) {
    case 'db.active_sessions':
      return (
        <StatWidget title={title} stat={d.stats.activeSessions} trail={statTrails(d).active} />
      );
    case 'db.blocked_sessions':
      return (
        <StatWidget
          title={title}
          stat={d.stats.blockedSessions}
          trail={statTrails(d).blocked}
          detail={
            d.stats.deadlocks.total === null
              ? 'Conflitos (deadlocks): sem dado'
              : `Conflitos (deadlocks) no intervalo: ${d.stats.deadlocks.total}`
          }
        />
      );
    case 'db.connection_usage':
      return (
        <StatWidget
          title={title}
          stat={d.stats.connectionUsage}
          trail={statTrails(d).connectionUsage}
          detail={connectionCapacityText(d)}
        />
      );
    case 'db.cache_hit':
      return (
        <StatWidget
          title={title}
          stat={d.stats.cacheHitRatio}
          trail={d.series.cache[0]}
          higherIsBetter
        />
      );
    case 'db.cpu':
      return <StatWidget title={title} stat={d.stats.cpuUsage} trail={d.series.cpu[0]} />;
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
      return <WaitsHeatmapWidget title={title} waits={d.waits} />;
    case 'db.top_waits':
      return <TopWaitsWidget title={title} waits={d.waits} />;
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
      return <CollectorsWidget title={title} d={d} />;
    case 'db.coverage':
      return <CoverageWidget title={title} d={d} states={collectorStates(agents, d.instance)} />;
    case 'db.findings':
      return <FindingsListWidget items={inst.findings} base={base} error={inst.findingsError} />;
    default:
      return null;
  }
}
