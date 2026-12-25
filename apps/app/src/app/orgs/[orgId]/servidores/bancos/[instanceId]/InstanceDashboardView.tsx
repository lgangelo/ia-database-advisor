'use client';

import type { AgentSummary, FindingSummary, InstanceDashboard } from '@advisor/contracts';
import { useParams } from 'next/navigation';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useWorkspace } from '@/components/AppShell';
import { FilterBar } from '@/components/dashboards/FilterBar';
import { Notice } from '@/components/ui';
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
import { collectorStates } from '@/lib/coverage';
import {
  connectionCapacityText,
  formatBytes,
  ENGINE_LABELS,
  seriesSummary,
  timeSeriesOption,
} from '@/lib/dashboard';
import { useDashboardFilters } from '@/lib/filters';
import { ENVIRONMENT_LABELS } from '@/lib/onboarding';

/** O agente coleta a cada 15–60 s; o painel acompanha sem recarregar a página. */
const POLL_MS = 30_000;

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
  // E10-09: o intervalo vem da URL (?intervalo=), para o link do banco abrir na mesma janela.
  const [filters, setFilters] = useDashboardFilters('1h');
  const range = filters.range;
  const [data, setData] = useState<InstanceDashboard | null>(null);
  const [findings, setFindings] = useState<FindingSummary[] | null>(null);
  const [findingsError, setFindingsError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [agents, setAgents] = useState<AgentSummary[]>([]);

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

  // Só explica a cobertura: sem o relato do agente, a tela diz que não sabe o motivo.
  useEffect(() => {
    if (!orgId) return;
    api.get<{ items: AgentSummary[] }>(`${base}/agents`).then(
      (r) => setAgents(r.items),
      () => undefined,
    );
  }, [base, orgId]);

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

  if (error && !data) return <Notice kind="error">{error}</Notice>;
  if (!data) return <p className="loading">Carregando…</p>;
  const { instance, stats } = data;
  const states = collectorStates(agents, instance);

  return (
    <>
      <div className="page-head">
        <div>
          <p className="eyebrow">
            <a href={`${base}/servidores`}>Servidores e agentes</a> ·{' '}
            {ENGINE_LABELS[instance.engine]} · {ENVIRONMENT_LABELS[instance.environment]} ·{' '}
            <a href={`${base}/servidores/bancos/${encodeURIComponent(instance.id)}/laudo`}>
              Laudo técnico
            </a>{' '}
            ·{' '}
            <a href={`${base}/servidores/agentes/${encodeURIComponent(instance.agentId)}`}>
              Servidor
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
      </div>
      <FilterBar filters={filters} onChange={setFilters} hideEnvironment />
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
            note={`Limite utilizável: quantas conexões um login comum consegue abrir. ${data.series.connections.map(seriesSummary).join(' ')}`}
          >
            {connectionsOption && (
              <EChart
                option={connectionsOption}
                label="Gráfico de conexões abertas e limite utilizável"
              />
            )}
          </Widget>

          <WaitsHeatmapWidget title="Waits por classe" waits={data.waits} wide />
          <TopWaitsWidget title="Top waits no intervalo" waits={data.waits} />
          <TopNWidget
            title="Maiores bancos"
            items={data.topDatabasesBySize}
            format={formatBytes}
            empty="Tamanho dos bancos ainda não recebido."
          />

          <CollectorsWidget title="Coletores" d={data} />
          <CoverageWidget title="Cobertura" d={data} states={states} />

          <FindingsListWidget items={findings} base={base} error={findingsError} />
        </div>
      )}
    </>
  );
}
