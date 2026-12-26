'use client';

import type {
  DatabaseInstance,
  LatestDataHistory,
  LatestDataItem,
  LatestDataResponse,
} from '@advisor/contracts';
import { useCallback, useEffect, useState } from 'react';
import { useWorkspace } from '@/components/AppShell';
import { Notice } from '@/components/ui';
import { EChart } from '@/components/widgets/EChart';
import { timeAgo } from '@/lib/agents';
import { api, ApiError, errorMessage } from '@/lib/api';
import { useNewestOnly } from '@/lib/latest';
import { collectorLabel, RANGE_OPTIONS, timeSeriesOption } from '@/lib/dashboard';
import {
  COLLECTOR_STATE_LABELS,
  formatInterval,
  historyQuery,
  type LatestDataFilters,
  latestDataQuery,
  metricLabel,
  PAGE_SIZE,
  primaryValue,
  rawValue,
  REASON_LABELS,
  STATUS_LABELS,
  STATUS_TONE,
  useLatestDataFilters,
} from '@/lib/latest-data';

/** O agente envia a cada intervalo de coleta; a tela acompanha sem recarregar. */
const POLL_MS = 30_000;
const SEARCH_DEBOUNCE_MS = 300;

/**
 * Últimas coletas (E10-11, D-22): para cada série, o último valor, o horário, o coletor e a
 * situação; o que nunca chegou também aparece, com o motivo quando o sistema sabe. Responde
 * "coletou ou não, e por quê" sem abrir log. Nada de texto de SQL: por consulta, só o query_id.
 */
export function LatestData() {
  const ws = useWorkspace();
  const orgId = ws.org?.id ?? '';
  const base = `/orgs/${encodeURIComponent(orgId)}`;
  const [filters, setFilters] = useLatestDataFilters();
  const [instances, setInstances] = useState<DatabaseInstance[] | null>(null);
  const [data, setData] = useState<LatestDataResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState(filters.search);

  useEffect(() => {
    if (!orgId) return;
    api
      .get<{ items: DatabaseInstance[] }>(`${base}/instances`)
      .then((r) => setInstances(r.items))
      .catch((err: unknown) => setError(errorMessage(err)));
  }, [base, orgId]);

  // Busca vai à URL depois de uma pausa na digitação.
  useEffect(() => {
    if (search === filters.search) return;
    const t = window.setTimeout(() => setFilters({ search, page: 1 }), SEARCH_DEBOUNCE_MS);
    return () => window.clearTimeout(t);
  }, [search, filters.search, setFilters]);

  const instanceId = filters.instanceId ?? instances?.[0]?.id ?? null;
  const query = instanceId ? latestDataQuery(filters, instanceId) : null;

  const newest = useNewestOnly();
  const load = useCallback(async () => {
    if (!query) return;
    const isNewest = newest(query);
    try {
      const next = await api.get<LatestDataResponse>(`${base}/latest-data?${query}`);
      if (!isNewest()) return;
      setData(next);
      setError(null);
    } catch (err) {
      if (!isNewest()) return;
      setError(
        err instanceof ApiError && err.status === 404
          ? 'Banco não encontrado nesta organização.'
          : errorMessage(err),
      );
    }
  }, [base, newest, query]);

  useEffect(() => {
    void load();
    const t = window.setInterval(() => void load(), POLL_MS);
    return () => window.clearInterval(t);
  }, [load]);

  const head = (
    <div className="page-head">
      <div>
        <p className="eyebrow">{ws.org?.name}</p>
        <h1>Últimas coletas</h1>
        <p className="muted">
          O último valor de cada métrica, quando chegou e qual parte do agente a leu (coletor). O
          que não chegou também aparece, com o motivo quando o sistema sabe.
        </p>
      </div>
    </div>
  );

  if (instances === null && !error) return <p className="loading">Carregando…</p>;
  if (instances !== null && instances.length === 0) {
    return (
      <>
        {head}
        <section className="panel panel-pad">
          <p>Nenhum banco cadastrado ainda.</p>
          <a className="button-link" href={`${base}/servidores`}>
            Cadastrar servidor e banco
          </a>
        </section>
      </>
    );
  }

  const selected = data?.items.find((i) => i.key === filters.series) ?? null;
  const pages = data ? Math.max(1, Math.ceil(data.total / PAGE_SIZE)) : 1;

  return (
    <>
      {head}
      {error && <Notice kind="error">{error}</Notice>}

      <div className="filter-bar" role="group" aria-label="Filtros das últimas coletas">
        <div className="field">
          <label htmlFor="coletas-banco">Banco</label>
          <select
            id="coletas-banco"
            value={instanceId ?? ''}
            onChange={(e) =>
              setFilters({ instanceId: e.target.value, collector: null, page: 1, series: null })
            }
          >
            {filters.instanceId && !instances?.some((i) => i.id === filters.instanceId) && (
              <option value={filters.instanceId}>Banco não encontrado</option>
            )}
            {instances?.map((i) => (
              <option key={i.id} value={i.id}>
                {i.name}
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label htmlFor="coletas-coletor">Coletor</label>
          <select
            id="coletas-coletor"
            value={filters.collector ?? ''}
            onChange={(e) => setFilters({ collector: e.target.value || null, page: 1 })}
          >
            <option value="">Todos</option>
            {data?.collectors.map((c) => (
              <option key={c.id} value={c.id}>
                {collectorLabel(c.id)}
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label htmlFor="coletas-situacao">Situação</label>
          <select
            id="coletas-situacao"
            value={filters.status ?? ''}
            onChange={(e) =>
              setFilters({
                status: (e.target.value || null) as LatestDataFilters['status'],
                page: 1,
              })
            }
          >
            <option value="">Todas</option>
            {(Object.keys(STATUS_LABELS) as (keyof typeof STATUS_LABELS)[]).map((s) => (
              <option key={s} value={s}>
                {STATUS_LABELS[s]}
                {data ? ` (${data.counts[s]})` : ''}
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label htmlFor="coletas-busca">Buscar</label>
          <input
            id="coletas-busca"
            type="search"
            value={search}
            maxLength={100}
            placeholder="métrica, tabela, query_id…"
            onChange={(e) => setSearch(e.target.value)}
          />
        </div>
      </div>

      {data === null ? (
        <p className="loading">Carregando…</p>
      ) : (
        <>
          <TargetSummary data={data} />
          <CollectorsTable data={data} />
          {selected && instanceId && (
            <HistoryPanel
              base={base}
              item={selected}
              instanceId={instanceId}
              range={filters.range}
              onRange={(range) => setFilters({ range })}
              onClose={() => setFilters({ series: null })}
            />
          )}
          <section className="panel panel-flush" aria-label="Métricas coletadas">
            {data.items.length === 0 ? (
              <p className="empty">Nenhuma métrica com estes filtros.</p>
            ) : (
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th scope="col">Métrica</th>
                      <th scope="col">Detalhe (rótulos)</th>
                      <th scope="col">Último valor</th>
                      <th scope="col">Horário</th>
                      <th scope="col">Coletor</th>
                      <th scope="col">Situação</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.items.map((item) => (
                      <ItemRow
                        key={item.key}
                        item={item}
                        now={data.generatedAt}
                        open={item.key === filters.series}
                        onOpen={() =>
                          setFilters({ series: item.key === filters.series ? null : item.key })
                        }
                      />
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
          {pages > 1 && (
            <div className="actions-row" aria-label="Paginação">
              <button
                type="button"
                className="secondary"
                disabled={filters.page <= 1}
                onClick={() => setFilters({ page: filters.page - 1 })}
              >
                Anterior
              </button>
              <span className="muted">
                Página {filters.page} de {pages} · {data.total} métricas
              </span>
              <button
                type="button"
                className="secondary"
                disabled={filters.page >= pages}
                onClick={() => setFilters({ page: filters.page + 1 })}
              >
                Próxima
              </button>
            </div>
          )}
        </>
      )}
    </>
  );
}

export function TargetSummary({ data }: { data: LatestDataResponse }) {
  const { target, counts } = data;
  const now = new Date(data.generatedAt);
  return (
    <section className="panel panel-pad" aria-label="Banco e agente">
      <dl className="facts">
        <div>
          <dt>Banco</dt>
          <dd>
            {target.name} <span className="muted">({target.engine})</span>
          </dd>
        </div>
        <div>
          <dt>Agente</dt>
          <dd>
            <span
              className={`agent-status agent-status-${target.agent.status === 'online' ? 'online' : target.agent.status === 'revoked' ? 'revoked' : 'offline'}`}
            >
              {target.agent.name}
            </span>{' '}
            <span className="muted">último sinal {timeAgo(target.agent.lastHeartbeatAt, now)}</span>
          </dd>
        </div>
        <div>
          <dt>Situação</dt>
          <dd>
            <span className="tone-ok">{counts.fresh} em dia</span> ·{' '}
            <span className="tone-warn">{counts.late} atrasadas</span> ·{' '}
            <span className="tone-bad">{counts.missing} sem dado</span>
          </dd>
        </div>
        <div>
          <dt>Último valor procurado</dt>
          <dd>nos últimos {formatInterval(data.windowMs)}</dd>
        </div>
      </dl>
    </section>
  );
}

export function CollectorsTable({ data }: { data: LatestDataResponse }) {
  const now = new Date(data.generatedAt);
  return (
    <section className="panel panel-flush" aria-label="Situação dos coletores">
      <div className="section-head panel-pad">
        <h2>Coletores</h2>
        <p className="muted">
          Situação no último sinal do agente e execuções vistas nos últimos{' '}
          {formatInterval(data.windowMs)}.
        </p>
      </div>
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th scope="col">Coletor</th>
              <th scope="col">Situação</th>
              <th scope="col">Última execução</th>
              <th scope="col">Último sucesso</th>
              <th scope="col">Execuções (falhas)</th>
              <th scope="col">Intervalo</th>
              <th scope="col">Último erro</th>
            </tr>
          </thead>
          <tbody>
            {data.collectors.map((c) => (
              <tr key={c.id}>
                <td>{collectorLabel(c.id)}</td>
                <td data-label="Situação">
                  <span
                    className={
                      c.state === 'ok' ? 'tone-ok' : c.state === 'error' ? 'tone-bad' : 'tone-warn'
                    }
                  >
                    {COLLECTOR_STATE_LABELS[c.state]}
                  </span>
                </td>
                <td data-label="Última execução" title={c.lastRunAt ?? undefined}>
                  {timeAgo(c.lastRunAt, now)}
                </td>
                <td data-label="Último sucesso" title={c.lastSuccessAt ?? undefined}>
                  {timeAgo(c.lastSuccessAt, now)}
                </td>
                <td data-label="Execuções (falhas)">
                  {c.runsInWindow}
                  {c.failuresInWindow > 0 && (
                    <span className="tone-bad"> ({c.failuresInWindow})</span>
                  )}
                </td>
                <td data-label="Intervalo">
                  {formatInterval(c.intervalMs)}{' '}
                  <span className="muted">
                    {c.cycle === 'slow' ? 'ciclo lento' : 'ciclo rápido'}
                  </span>
                </td>
                <td data-label="Último erro">
                  {c.lastError ? (
                    <>
                      <span className="mono">{c.lastError.code}</span> {c.lastError.message}
                    </>
                  ) : (
                    <span className="muted">—</span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

export function ItemRow(props: {
  item: LatestDataItem;
  now: string;
  open: boolean;
  onOpen: () => void;
}) {
  const { item } = props;
  const labels = Object.entries(item.labels);
  const raw = rawValue(item);
  return (
    <tr aria-selected={props.open}>
      <td>
        {item.lastSampleAt ? (
          <button
            type="button"
            className="text-link"
            aria-expanded={props.open}
            onClick={props.onOpen}
          >
            {metricLabel(item.metric)}
          </button>
        ) : (
          metricLabel(item.metric)
        )}
        <br />
        <span className="mono muted">{item.metric}</span>
      </td>
      <td data-label="Detalhe (rótulos)">
        {labels.length === 0 ? (
          <span className="muted">—</span>
        ) : (
          labels.map(([k, v]) => (
            <span key={k} className="mono">
              {k}={v}{' '}
            </span>
          ))
        )}
      </td>
      <td data-label="Último valor">
        {primaryValue(item)}
        {raw && (
          <>
            <br />
            <span className="muted">{raw}</span>
          </>
        )}
      </td>
      <td data-label="Horário" title={item.lastSampleAt ?? undefined}>
        {item.lastSampleAt ? timeAgo(item.lastSampleAt, new Date(props.now)) : '—'}
      </td>
      <td data-label="Coletor">
        {item.collector ? <span className="mono">{item.collector}</span> : '—'}
      </td>
      <td data-label="Situação">
        <span className={STATUS_TONE[item.status]}>{STATUS_LABELS[item.status]}</span>
        {item.reason && (
          <>
            <br />
            <span className="muted" title={item.reason.message}>
              {REASON_LABELS[item.reason.code]}
              {item.reason.code !== 'unknown' ? `: ${item.reason.message}` : ''}
            </span>
            {item.reason.detail && (
              <>
                <br />
                <span className="mono muted">
                  {item.reason.detail.code}: {item.reason.detail.message}
                </span>
              </>
            )}
          </>
        )}
      </td>
    </tr>
  );
}

function HistoryPanel(props: {
  base: string;
  item: LatestDataItem;
  instanceId: string;
  range: LatestDataFilters['range'];
  onRange: (r: LatestDataFilters['range']) => void;
  onClose: () => void;
}) {
  const { base, item, instanceId, range } = props;
  const [history, setHistory] = useState<LatestDataHistory | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [showRaw, setShowRaw] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setHistory(null);
    api
      .get<LatestDataHistory>(
        `${base}/latest-data/history?${historyQuery(item, instanceId, range)}`,
      )
      .then((h) => !cancelled && (setHistory(h), setError(null)))
      .catch((err: unknown) => !cancelled && setError(errorMessage(err)));
    return () => {
      cancelled = true;
    };
  }, [base, item, instanceId, range]);

  const shown = history ? (showRaw && history.raw ? history.raw : history.series) : null;
  const hasData = shown?.points.some((p) => p[1] !== null) ?? false;
  const title = `${metricLabel(item.metric)}${Object.keys(item.labels).length ? ` · ${Object.values(item.labels).join(' · ')}` : ''}`;

  return (
    <section className="panel panel-pad" aria-label={`Histórico: ${title}`}>
      <div className="section-head">
        <h2>{title}</h2>
        <button type="button" className="secondary" onClick={props.onClose}>
          Fechar histórico
        </button>
      </div>
      <div className="filter-bar" role="group" aria-label="Intervalo do histórico">
        <div className="segmented" role="group" aria-label="Intervalo">
          {RANGE_OPTIONS.filter((r) => r.key !== '7d' && r.key !== '30d').map((r) => (
            <button
              key={r.key}
              type="button"
              aria-pressed={range === r.key}
              className={range === r.key ? 'is-active' : 'secondary'}
              onClick={() => props.onRange(r.key)}
            >
              {r.label}
            </button>
          ))}
        </div>
        {item.type === 'counter' && (
          <label className="check">
            <input
              type="checkbox"
              checked={showRaw}
              onChange={(e) => setShowRaw(e.target.checked)}
            />{' '}
            Ver o acumulado bruto
          </label>
        )}
      </div>
      {error && <Notice kind="error">{error}</Notice>}
      {!history && !error && <p className="loading">Carregando…</p>}
      {shown &&
        (hasData ? (
          <EChart
            label={`Histórico de ${title}`}
            option={(theme) => timeSeriesOption([shown], theme)}
            height={260}
          />
        ) : (
          <p className="empty">Sem dados desta métrica no intervalo escolhido.</p>
        ))}
    </section>
  );
}
