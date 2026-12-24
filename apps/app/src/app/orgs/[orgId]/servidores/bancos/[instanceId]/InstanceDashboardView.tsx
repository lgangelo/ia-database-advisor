'use client';

import type { DashboardRange, FindingSummary, InstanceDashboard } from '@advisor/contracts';
import { useParams } from 'next/navigation';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useWorkspace } from '@/components/AppShell';
import { Notice } from '@/components/ui';
import { EChart } from '@/components/widgets/EChart';
import { FindingsListWidget, StatWidget, TopNWidget, Widget } from '@/components/widgets/Widgets';
import { timeAgo } from '@/lib/agents';
import { api, ApiError, errorMessage } from '@/lib/api';
import {
  collectorLabel,
  connectionCapacityText,
  coverageText,
  formatBytes,
  formatDurationMs,
  METRIC_LABELS,
  RANGE_OPTIONS,
  seriesSummary,
  timeSeriesOption,
  waitHeatmapOption,
} from '@/lib/dashboard';

/** O agente coleta a cada 15–60 s; o painel acompanha sem recarregar a página. */
const POLL_MS = 30_000;

const ENGINE_LABELS: Record<InstanceDashboard['instance']['engine'], string> = {
  sqlserver: 'SQL Server',
  postgresql: 'PostgreSQL',
  oracle: 'Oracle',
};

/**
 * Painel por banco (E10-03) com os widgets padronizados (E10-06). Tudo vem da API, que lê o
 * VictoriaMetrics só pelo MetricsQueryService com escopo de tenant. Sem telemetria, a tela diz
 * isso; nenhum número é inventado.
 */
export function InstanceDashboardView() {
  const ws = useWorkspace();
  const params = useParams<{ instanceId: string }>();
  const orgId = ws.org?.id ?? '';
  const base = `/orgs/${encodeURIComponent(orgId)}`;
  const instanceUrl = `${base}/instances/${encodeURIComponent(params.instanceId)}`;
  const [range, setRange] = useState<DashboardRange>('1h');
  const [data, setData] = useState<InstanceDashboard | null>(null);
  const [findings, setFindings] = useState<FindingSummary[] | null>(null);
  const [findingsError, setFindingsError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!orgId) return;
    try {
      setData(await api.get<InstanceDashboard>(`${instanceUrl}/dashboard?range=${range}`));
      setError(null);
    } catch (err) {
      setError(
        err instanceof ApiError && err.status === 404
          ? 'Banco não encontrado nesta organização.'
          : errorMessage(err),
      );
    }
    try {
      const list = await api.get<{ items: FindingSummary[] }>(
        `${base}/findings?state=open&instanceId=${encodeURIComponent(params.instanceId)}&limit=20`,
      );
      setFindings(list.items);
      setFindingsError(null);
    } catch (err) {
      // Papel sem leitura de achados (ex.: billing) ou falha: o resto do painel continua.
      setFindingsError(errorMessage(err));
    }
  }, [base, instanceUrl, orgId, params.instanceId, range]);

  useEffect(() => {
    void load();
    const t = window.setInterval(() => void load(), POLL_MS);
    return () => window.clearInterval(t);
  }, [load]);

  const sessionsOption = useMemo(
    () =>
      data
        ? (t: Parameters<typeof timeSeriesOption>[1]) => timeSeriesOption(data.series.sessions, t)
        : null,
    [data],
  );
  const connectionsOption = useMemo(
    () =>
      data
        ? (t: Parameters<typeof timeSeriesOption>[1]) =>
            timeSeriesOption(data.series.connections, t)
        : null,
    [data],
  );
  const waitsOption = useMemo(
    () =>
      data
        ? (t: Parameters<typeof waitHeatmapOption>[1]) => waitHeatmapOption(data.waits, t)
        : null,
    [data],
  );

  if (error && !data) return <Notice kind="error">{error}</Notice>;
  if (!data) return <p className="loading">Carregando…</p>;
  const { instance, stats } = data;

  return (
    <>
      <div className="page-head">
        <div>
          <p className="eyebrow">
            <a href={`${base}/servidores`}>Servidores e agentes</a> ·{' '}
            {ENGINE_LABELS[instance.engine]} · {instance.environment} ·{' '}
            <a href={`${base}/servidores/bancos/${encodeURIComponent(instance.id)}/laudo`}>
              Laudo técnico
            </a>
          </p>
          <h1>{instance.name}</h1>
          <p className="muted">
            {data.availability.up === null
              ? 'O agente ainda não informou se o banco está no ar.'
              : data.availability.up
                ? 'No ar'
                : 'Fora do ar'}
            {data.availability.lastSampleAt && (
              <>
                {' '}
                · última verificação{' '}
                <time dateTime={data.availability.lastSampleAt}>
                  {timeAgo(data.availability.lastSampleAt)}
                </time>
              </>
            )}
          </p>
        </div>
        <div className="segmented" role="group" aria-label="Intervalo do painel">
          {RANGE_OPTIONS.map((r) => (
            <button
              key={r.key}
              type="button"
              aria-pressed={range === r.key}
              className={range === r.key ? 'is-active' : 'secondary'}
              onClick={() => setRange(r.key)}
            >
              {r.label}
            </button>
          ))}
        </div>
      </div>
      {error && <Notice kind="error">{error}</Notice>}

      {!data.hasData ? (
        <section className="panel" aria-labelledby="sem-dados">
          <h2 id="sem-dados">Ainda não há telemetria deste banco no intervalo</h2>
          <p className="muted">
            O painel mostra só o que o agente enviou. Confira se o agente do servidor está online e
            se o banco foi adicionado a ele; a primeira coleta aparece aqui em até um minuto.
          </p>
          <p>
            <a href={`${base}/servidores`}>Ver servidores e agentes →</a>
          </p>
        </section>
      ) : null}
      {!data.hasData ? (
        <div className="widget-grid">
          <FindingsListWidget items={findings} base={base} error={findingsError} />
        </div>
      ) : (
        <div className="widget-grid">
          <StatWidget title="Sessões ativas" stat={stats.activeSessions} />
          <StatWidget
            title="Sessões bloqueadas"
            stat={stats.blockedSessions}
            detail={
              stats.deadlocks.total === null
                ? 'Deadlocks: sem dado'
                : `Deadlocks no intervalo: ${stats.deadlocks.total}`
            }
          />
          <StatWidget
            title="Uso de conexões"
            stat={stats.connectionUsage}
            detail={connectionCapacityText(data)}
          />
          <StatWidget title="Acerto de cache" stat={stats.cacheHitRatio} />

          <Widget title="Sessões" wide note={data.series.sessions.map(seriesSummary).join(' ')}>
            {sessionsOption && (
              <EChart
                option={sessionsOption}
                label="Gráfico de sessões ativas e bloqueadas no intervalo"
              />
            )}
          </Widget>
          <Widget
            title="Capacidade: conexões"
            wide
            note={`Limite utilizável = conexões que um login comum consegue abrir (db_connections_usable_max). ${data.series.connections.map(seriesSummary).join(' ')}`}
          >
            {connectionsOption && (
              <EChart
                option={connectionsOption}
                label="Gráfico de conexões abertas e limite utilizável"
              />
            )}
          </Widget>

          <Widget
            title="Waits por classe"
            wide
            note="Tempo de espera por segundo em cada intervalo; quanto mais claro, mais espera."
          >
            {data.waits.classes.length === 0 ? (
              <p className="muted empty">
                Nenhum wait recebido no intervalo (o coletor de waits existe só onde a engine o
                expõe).
              </p>
            ) : (
              waitsOption && (
                <EChart
                  option={waitsOption}
                  height={Math.max(160, 28 * data.waits.classes.length + 72)}
                  label={`Mapa de calor de waits: ${data.waits.classes.join(', ')}`}
                />
              )
            )}
          </Widget>
          <TopNWidget
            title="Top waits no intervalo"
            items={data.waits.top}
            format={formatDurationMs}
            empty="Nenhum wait recebido no intervalo."
          />
          <TopNWidget
            title="Maiores bancos"
            items={data.topDatabasesBySize}
            format={formatBytes}
            empty="Tamanho dos bancos ainda não recebido."
          />

          <Widget title="Coletores" note={coverageText(data.coverage)}>
            {data.collectors.length === 0 ? (
              <p className="muted empty">Nenhum coletor informou estado no intervalo.</p>
            ) : (
              <ul className="collector-list">
                {data.collectors.map((c) => (
                  <li key={c.collector}>
                    <span className={`dot ${c.up ? 'dot-ok' : 'dot-fail'}`} aria-hidden="true" />
                    <span>
                      {collectorLabel(c.collector)}
                      <br />
                      <span className="muted">
                        {c.up ? 'ok' : 'falhou'} ·{' '}
                        {c.failures > 0
                          ? `${c.failures} de ${c.samples} coletas com falha`
                          : `${c.samples} coletas`}{' '}
                        · {c.lastSampleAt ? timeAgo(c.lastSampleAt) : 'nunca'}
                      </span>
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </Widget>
          <Widget title="Cobertura" note="Métricas sem dado não contam como saudáveis.">
            <p>{coverageText(data.coverage)}</p>
            {data.coverage.missing.length > 0 && (
              <p className="muted">
                Sem dado: {data.coverage.missing.map((m) => METRIC_LABELS[m]).join(', ')}.
              </p>
            )}
          </Widget>

          <FindingsListWidget items={findings} base={base} error={findingsError} />
        </div>
      )}
    </>
  );
}
