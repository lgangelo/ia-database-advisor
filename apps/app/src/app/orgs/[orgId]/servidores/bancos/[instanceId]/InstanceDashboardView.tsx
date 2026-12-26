'use client';

import {
  type AgentSummary,
  type DashboardSeries,
  type FindingSummary,
  type InstanceDashboard,
  type MetricName,
  type OnboardingResponse,
  MAX_QUERY_TEXT_IDS,
  QUERY_ID_PATTERN,
  type QueryTextsResponse,
} from '@advisor/contracts';
import { useParams } from 'next/navigation';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useWorkspace } from '@/components/AppShell';
import { ConnectBank } from '@/components/instances/ConnectBank';
import { FilterBar } from '@/components/dashboards/FilterBar';
import { SituationPanel } from '@/components/overview/SituationPanel';
import { Notice } from '@/components/ui';
import {
  CollectorsWidget,
  CoverageWidget,
  TopWaitsWidget,
  WaitsStackWidget,
} from '@/components/widgets/InstanceWidgets';
import { BackupAndStandby, RoutinesWidget } from '@/components/widgets/ContinuityWidgets';
import { QueryTextStatus } from '@/components/widgets/QueryTexts';
import { ServerCharts } from '@/components/widgets/ServerWidgets';
import {
  BackupsWidget,
  DatabaseStatesWidget,
  FullScansWidget,
  MissingIndexesWidget,
  StatementsWidget,
  ChartStart,
  TimeChartWidget,
  UnusedIndexesWidget,
} from '@/components/widgets/UsageWidgets';
import { FindingsListWidget, StatWidget, TopNWidget } from '@/components/widgets/Widgets';
import { canManageAgents, timeAgo } from '@/lib/agents';
import { api, ApiError, errorMessage } from '@/lib/api';
import { collectorStates, isCollected, missingReason } from '@/lib/coverage';
import {
  connectionStat,
  dataStart,
  formatBytes,
  ENGINE_LABELS,
  startText,
  statTrails,
} from '@/lib/dashboard';
import { useDashboardFilters } from '@/lib/filters';
import { bankLink, ENVIRONMENT_LABELS } from '@/lib/onboarding';
import { canManageMembers } from '@/lib/roles';
import { useNewestOnly } from '@/lib/latest';
import { bankSituation } from '@/lib/situation';
import { comparisonText, growthText, markText, problemMarks } from '@/lib/usage';

/** O agente coleta a cada 15–60 s; o painel acompanha sem recarregar a página. */
const POLL_MS = 30_000;

const measured = (series: readonly DashboardSeries[]) =>
  series.filter((s) => s.points.some(([, v]) => v !== null));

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
  const [resolved, setResolved] = useState<FindingSummary[]>([]);
  const [findingsError, setFindingsError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [agents, setAgents] = useState<AgentSummary[]>([]);

  const newest = useNewestOnly();
  const load = useCallback(async () => {
    if (!orgId) return;
    const isNewest = newest(range);
    try {
      const next = await api.get<InstanceDashboard>(`${instanceUrl}/dashboard?range=${range}`);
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
    try {
      const url = (state: string, limit: number) =>
        `${base}/findings?state=${state}&instanceId=${encodeURIComponent(params.instanceId)}&limit=${limit}`;
      const [list, past] = await Promise.all([
        api.get<{ items: FindingSummary[] }>(url('open', 100)),
        api.get<{ items: FindingSummary[] }>(url('resolved', 50)),
      ]);
      if (!isNewest()) return;
      setFindings(list.items);
      setResolved(past.items);
      setFindingsError(null);
    } catch (err) {
      // Papel sem leitura de achados (ex.: billing) ou falha: o resto do painel continua.
      if (isNewest()) setFindingsError(errorMessage(err));
    }
  }, [base, instanceUrl, newest, orgId, params.instanceId, range]);

  // Só explica a cobertura: sem o relato do agente, a tela diz que não sabe o motivo.
  useEffect(() => {
    if (!orgId) return;
    api.get<{ items: AgentSummary[] }>(`${base}/agents`).then(
      (r) => setAgents(r.items),
      () => undefined,
    );
  }, [base, orgId]);

  // Só para o banco sem nenhum dado: descobre se ele já foi ligado algum dia.
  const [live, setLive] = useState<OnboardingResponse['instances'][number] | null>(null);
  const silent = data !== null && !data.hasData && data.availability.lastSampleAt === null;
  const checkedAt = silent ? data.generatedAt : null;
  useEffect(() => {
    if (!checkedAt || !base) return;
    api.get<OnboardingResponse>(`${base}/onboarding`).then(
      (r) => setLive(r.instances.find((i) => i.instance.id === params.instanceId) ?? null),
      () => undefined, // Sem o relato, fica a mensagem geral.
    );
  }, [base, checkedAt, params.instanceId]);
  const link = silent && live ? bankLink(live) : null;

  useEffect(() => {
    void load();
    const t = window.setInterval(() => void load(), POLL_MS);
    return () => window.clearInterval(t);
  }, [load]);

  // Texto das consultas (D-25): pedido à parte, só das que estão na tela, a cada atualização.
  const [texts, setTexts] = useState<QueryTextsResponse | null>(null);
  const [textsError, setTextsError] = useState<string | null>(null);
  const queryIds = data?.statements.items
    .map((q) => q.queryId)
    .filter((id) => QUERY_ID_PATTERN.test(id))
    .slice(0, MAX_QUERY_TEXT_IDS)
    .join(',');
  const updatedAt = data?.generatedAt;
  const loadTexts = useCallback(async () => {
    if (!orgId || queryIds === undefined) return;
    const query = queryIds ? `?ids=${encodeURIComponent(queryIds)}` : '';
    setTexts(await api.get<QueryTextsResponse>(`${instanceUrl}/query-texts${query}`));
  }, [instanceUrl, orgId, queryIds]);
  useEffect(() => {
    if (updatedAt) loadTexts().catch(() => undefined); // Sem resposta, a tabela segue como antes.
  }, [loadTexts, updatedAt]);
  const disableTexts = async () => {
    setTextsError(null);
    try {
      await api.delete(`${instanceUrl}/query-texts`);
      await loadTexts();
    } catch (err) {
      setTextsError(errorMessage(err));
    }
  };

  // Estável entre renderizações: o gráfico só é refeito quando os dados mudam.
  const charts = useMemo(() => {
    if (!data) return null;
    const known = [...(findings ?? []), ...resolved];
    const marks = problemMarks(known, data.range, Date.parse(data.generatedAt));
    const shaded = marks.filter((m) => !m.whole);
    return {
      marks,
      start: dataStart(data.range, [
        ...Object.values(data.series),
        ...Object.values(data.previous),
      ]),
      marked: { marks: shaded },
      connections: { marks: shaded, previous: data.previous.connections },
      transactions: { marks: shaded, previous: data.previous.transactions, perSecond: true },
      io: { marks: shaded, perSecond: true },
      zoom: { marks: shaded, zoom: true },
      bars: { marks: shaded, bars: true },
      stack: { marks: shaded, stack: true },
    };
  }, [data, findings, resolved]);

  const tab = data?.instance.name;
  useEffect(() => {
    if (tab) document.title = `${tab} · banco`;
  }, [tab]);

  if (error && !data) return <Notice kind="error">{error}</Notice>;
  if (!data || !charts) return <p className="loading">Carregando…</p>;
  const { instance, stats } = data;
  const trails = statTrails(data);
  const states = collectorStates(agents, instance);
  const why = (metric: MetricName) => missingReason(data, states, metric);
  const none = (metric: MetricName) =>
    why(metric) ??
    (metric.endsWith('_total')
      ? 'Este gráfico compara duas coletas. Aparece quando houver a segunda, com movimento entre elas.'
      : 'Nenhum dado neste período.');
  const has = (metric: MetricName) => isCollected(instance.engine, metric);
  const long = filters.range === '7d' || filters.range === '30d';

  return (
    <>
      <div className="page-head">
        <div>
          <p className="eyebrow">
            <a href={`${base}/servidores`}>Servidores e agentes</a> ·{' '}
            {ENGINE_LABELS[instance.engine]} · {ENVIRONMENT_LABELS[instance.environment]} ·{' '}
            <a href={`${base}/servidores/agentes/${encodeURIComponent(instance.agentId)}`}>
              Servidor
            </a>
          </p>
          <h1>{instance.name}</h1>
          <p className="muted">
            {data.availability.up === null
              ? 'Ainda não sabemos se o banco está no ar.'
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
        <a
          className="button-link secondary"
          href={`${base}/servidores/bancos/${encodeURIComponent(instance.id)}/laudo`}
        >
          Laudo técnico
        </a>
      </div>
      {link && live && (
        <ConnectBank
          link={link}
          live={live}
          agent={agents.find((a) => a.id === instance.agentId)}
          manage={ws.org ? canManageAgents(ws.org.role) : false}
          base={base}
        />
      )}
      {!link && (findings || findingsError) && (
        <SituationPanel
          situation={bankSituation(data, findingsError ? null : findings)}
          base={base}
        />
      )}
      {!link && <FilterBar filters={filters} onChange={setFilters} hideEnvironment />}
      {error && <Notice kind="error">{error}</Notice>}

      {!data.hasData && !link ? (
        <section className="panel" aria-labelledby="sem-dados">
          <h2 id="sem-dados">Nenhum dado deste banco neste período</h2>
          <p className="muted">
            Escolha um período maior para ver dados antigos. Se o banco deveria estar mandando dados
            agora, confira se o agente do servidor está no ar.
          </p>
          <p>
            <a href={`${base}/servidores`}>Ver servidores e agentes →</a>
          </p>
        </section>
      ) : null}
      {link ? null : !data.hasData ? (
        <div className="widget-grid">
          <FindingsListWidget items={findings} base={base} error={findingsError} />
        </div>
      ) : (
        <div className="widget-grid">
          <StatWidget
            title="Sessões ativas"
            stat={stats.activeSessions}
            trail={trails.active}
            detail="Operações em andamento no banco"
          />
          <StatWidget
            title="Sessões bloqueadas"
            stat={stats.blockedSessions}
            trail={trails.blocked}
            detail={
              stats.deadlocks.total === null
                ? 'Conflitos (deadlocks): sem dado'
                : `Conflitos (deadlocks) no intervalo: ${stats.deadlocks.total}`
            }
          />
          <StatWidget {...connectionStat(data)} />
          {has('db_cache_hit_ratio') && (
            <StatWidget
              title="Leituras pela memória (cache)"
              stat={stats.cacheHitRatio}
              trail={data.series.cache[0]}
              higherIsBetter
            />
          )}
          <DatabaseStatesWidget d={data} />
        </div>
      )}
      {data.hasData && (
        <ChartStart value={charts.start?.from ?? null}>
          <h2 className="section-title">Uso e movimento</h2>
          <p className="muted section-lead">
            {long
              ? filters.range === '30d'
                ? 'Um ponto por dia; sessões e conexões mostram o maior valor do dia. Picos curtos podem não aparecer na linha, mas os problemas encontrados continuam marcados.'
                : 'Um ponto a cada 3 horas, mais ou menos; sessões e conexões mostram o maior valor de cada ponto. Picos curtos podem não aparecer na linha, mas os problemas encontrados continuam marcados.'
              : charts.marks.length > 0
                ? 'As faixas coloridas mostram quando houve problema. Um problema que dura o período inteiro aparece só na lista.'
                : findings?.length
                  ? 'Os problemas abertos não têm relação com um horário: veja a lista no começo da página.'
                  : 'Nenhum problema encontrado neste período.'}
            {charts.start && ` ${startText(charts.start.firstMs)}`}
          </p>
          {charts.marks.length > 0 && (
            <ul className="problem-marks" aria-label="Problemas marcados nos gráficos">
              {charts.marks.map((m) => (
                <li key={m.id} className={m.serious ? 'mark-serious' : undefined}>
                  <a href={`${base}/diagnosticos/${m.id}`}>{markText(m)}</a>
                </li>
              ))}
            </ul>
          )}
          <div className="widget-grid widget-grid-pairs">
            {has('db_transactions_total') && (
              <TimeChartWidget
                group="banco"
                title="Quanto movimento o banco teve?"
                label="Gráfico de transações por segundo, com o período anterior"
                series={data.series.transactions}
                options={charts.transactions}
                empty={none('db_transactions_total')}
                note={
                  <>
                    Transações por segundo.{' '}
                    {comparisonText(data.series.transactions, data.previous.transactions)}
                  </>
                }
              />
            )}
            <TimeChartWidget
              group="banco"
              title="Quantas operações rodam ao mesmo tempo?"
              label="Gráfico de sessões ativas e bloqueadas"
              series={measured(data.series.sessions)}
              options={charts.marked}
              empty={none('db_active_sessions')}
            />
            <TimeChartWidget
              group="banco"
              title="Ainda cabem novas conexões?"
              label="Gráfico de conexões abertas e limite utilizável"
              series={measured(data.series.connections)}
              options={charts.connections}
              empty={none('db_connections_total')}
              note={comparisonText(data.series.connections.slice(0, 1), data.previous.connections)}
            />
            {has('db_cpu_usage_ratio') && (
              <TimeChartWidget
                group="banco"
                title="Quanto processador o banco usa?"
                label="Gráfico do uso de CPU do banco"
                series={data.series.cpu}
                options={charts.marked}
                empty={none('db_cpu_usage_ratio')}
              />
            )}
            {has('db_cache_hit_ratio') && (
              <TimeChartWidget
                group="banco"
                title="A memória está dando conta?"
                label="Gráfico das leituras atendidas pela memória"
                series={data.series.cache}
                options={charts.zoom}
                empty={none('db_cache_hit_ratio')}
                note="Parte das leituras atendida pela memória, sem ir ao disco. Quedas longas pedem atenção."
              />
            )}
            {has('db_io_read_bytes_total') && (
              <TimeChartWidget
                group="banco"
                title="Quanto o banco usa o disco?"
                label="Gráfico de bytes lidos e escritos por segundo"
                series={data.series.io}
                options={charts.io}
                empty={none('db_io_read_bytes_total')}
              />
            )}
            {has('db_deadlocks_total') && (
              <TimeChartWidget
                group="banco"
                title="Houve operações canceladas por conflito?"
                label="Gráfico de conflitos (deadlocks) por intervalo"
                series={(stats.deadlocks.total ?? 0) > 0 ? data.series.deadlocks : []}
                options={charts.bars}
                empty={
                  stats.deadlocks.total === 0
                    ? 'Nenhum conflito (deadlock) no período.'
                    : none('db_deadlocks_total')
                }
                note="Deadlock: duas operações se travam e o banco cancela uma delas."
              />
            )}
            <ServerCharts d={data} marks={charts.marked.marks} has={has} none={none} />
          </div>

          <h2 className="section-title">Consultas e esperas</h2>
          <div className="widget-grid widget-grid-pairs">
            <StatementsWidget d={data} empty={none('db_statement_duration_ms')} texts={texts}>
              {textsError && <Notice kind="error">{textsError}</Notice>}
              {texts && (
                <QueryTextStatus
                  texts={texts}
                  instanceId={instance.id}
                  instanceName={instance.name}
                  agent={agents.find((a) => a.id === instance.agentId)}
                  manage={ws.org ? canManageMembers(ws.org.role) : false}
                  onDisable={disableTexts}
                />
              )}
            </StatementsWidget>
            <WaitsStackWidget waits={data.waits} marks={charts.marked.marks} />
          </div>

          {has('db_standby_count') && (
            <>
              <h2 className="section-title">Backup e DR</h2>
              <BackupAndStandby d={data} why={why} />
            </>
          )}
          {has('db_routine_count') && (
            <>
              <h2 className="section-title">Rotinas</h2>
              <div className="widget-grid">
                <RoutinesWidget d={data} why={why} />
              </div>
            </>
          )}

          {has('db_backup_age_ms') && !has('db_standby_count') && (
            <>
              <h2 className="section-title">Backup</h2>
              <div className="widget-grid">
                <BackupsWidget
                  d={data}
                  empty={
                    states?.some((c) => c.id.endsWith('.backups') && c.state === 'ok')
                      ? null
                      : why('db_backup_age_ms')
                  }
                />
              </div>
            </>
          )}

          <h2 className="section-title">Tabelas e espaço</h2>
          <div className="widget-grid widget-grid-pairs">
            <TimeChartWidget
              group="banco"
              title="Os bancos estão crescendo?"
              label="Gráfico do tamanho dos bancos"
              series={data.series.size}
              options={charts.stack}
              empty={none('db_database_size_bytes')}
              note={growthText(data.growth)}
            />
            {has('db_table_seq_scans_total') && (
              <FullScansWidget d={data} empty={why('db_table_seq_scans_total')} />
            )}
            {has('db_table_missing_index_uses_total') && (
              <MissingIndexesWidget d={data} empty={why('db_table_missing_index_uses_total')} />
            )}
            {has('db_table_unused_indexes') && (
              <UnusedIndexesWidget d={data} empty={why('db_table_unused_indexes')} />
            )}
          </div>

          <h2 className="section-title">Problemas e coleta</h2>
          <div className="widget-grid">
            <TopWaitsWidget title="Maiores esperas (waits)" waits={data.waits} />
            <TopNWidget
              title="Maiores bancos"
              items={data.topDatabasesBySize}
              format={formatBytes}
              empty="Tamanho dos bancos ainda não recebido."
            />
            <CollectorsWidget
              title={long ? 'Coletores do agente (últimas 24 h)' : 'Coletores do agente'}
              d={data}
            />
            <CoverageWidget title="Métricas que chegam (cobertura)" d={data} states={states} />
            <FindingsListWidget items={findings} base={base} error={findingsError} />
          </div>
        </ChartStart>
      )}
    </>
  );
}
