'use client';

import type {
  AgentSummary,
  FindingSummary,
  GlobalDashboard,
  HostDashboard,
} from '@advisor/contracts';
import { useParams } from 'next/navigation';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useWorkspace } from '@/components/AppShell';
import { FilterBar } from '@/components/dashboards/FilterBar';
import { ServerBanks } from '@/components/instances/ServerBanks';
import { SituationPanel } from '@/components/overview/SituationPanel';
import { Notice } from '@/components/ui';
import { ChartStart, TimeChartWidget } from '@/components/widgets/UsageWidgets';
import { StatWidget, Widget } from '@/components/widgets/Widgets';
import { AGENT_OS_LABELS, AGENT_STATUS_LABELS, canManageAgents, timeAgo } from '@/lib/agents';
import { api, ApiError, errorMessage } from '@/lib/api';
import { dataStart, formatBytes, formatUptime, startText } from '@/lib/dashboard';
import { useDashboardFilters } from '@/lib/filters';
import { SEVERITY_LABELS } from '@/lib/findings';
import { maintenanceText } from '@/lib/maintenance';
import {
  filesystemText,
  formatLoad,
  hostCollectorRows,
  hostStatusText,
  loadNote,
  usedShare,
  withData,
} from '@/lib/host';
import { readableText } from '@/lib/finding-text';
import { useNewestOnly } from '@/lib/latest';
import { type ServerBank, serverBanks, serverSituation } from '@/lib/situation';
import { type FindingsList, plainFinding } from '@/lib/summary';

const POLL_MS = 30_000;

const DOT: Record<string, string> = {
  ok: 'dot dot-ok',
  fail: 'dot dot-fail',
  partial: 'dot',
  off: 'dot',
};

/**
 * Estado de cada coletor do servidor no último heartbeat (T-121): diz por que uma métrica falta
 * (lida em parte, falha de leitura, nada a medir), com o detalhe que o agente mandou.
 */
function HostCollectorsWidget(props: { agent: AgentSummary }) {
  const rows = hostCollectorRows(props.agent);
  return (
    <Widget title="Coleta do servidor" wide note="Situação informada pelo agente no último sinal.">
      {rows.length === 0 ? (
        <p className="muted empty">
          O agente ainda não informou a coleta do servidor: a versão instalada não tem essa coleta
          ou ela ainda não foi ligada.
        </p>
      ) : (
        <ul className="collector-list collector-list-wide">
          {rows.map((r) => (
            <li key={r.id}>
              <span className={DOT[r.tone]} aria-hidden="true" />
              <span>
                {r.label}: {r.text}
                {(r.detail || r.lastSuccessAt) && (
                  <>
                    <br />
                    <span className="muted">
                      {r.detail}
                      {r.detail && r.lastSuccessAt && ' · '}
                      {r.lastSuccessAt && <>última leitura {timeAgo(r.lastSuccessAt)}</>}
                    </span>
                  </>
                )}
              </span>
            </li>
          ))}
        </ul>
      )}
    </Widget>
  );
}

/** Problemas abertos do servidor (DB-014, DB-015, T-148). `null` = não carregou: a tela diz isso. */
export function HostFindings(props: { items: FindingSummary[] | null; base: string }) {
  if (props.items === null) {
    return <Notice kind="error">Não deu para carregar os problemas deste servidor.</Notice>;
  }
  if (props.items.length === 0) return null;
  return (
    <section className="panel" aria-labelledby="problemas-servidor">
      <h2 id="problemas-servidor">Problemas deste servidor</h2>
      <ul className="plain-list">
        {props.items.map((f) => (
          <li key={f.id}>
            <span className={`severity severity-${f.severity.toLowerCase()}`}>
              {SEVERITY_LABELS[f.severity]}
            </span>{' '}
            <a href={`${props.base}/diagnosticos/${f.id}`}>
              <strong>{plainFinding(f).title}</strong>
            </a>
            <br />
            <span className="muted">{readableText(f.summary)}</span>
            {f.maintenanceUntil && (
              <>
                <br />
                <span className="in-maintenance">{maintenanceText(f)}</span>
              </>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}

/**
 * Página do servidor (E09-25, T-121): CPU, memória, sistemas de arquivos, disco e rede da máquina
 * do agente, com os widgets dos painéis. Tudo vem da API (MetricsQueryService, escopo do agente).
 * Sem dado, a tela diz o motivo; nenhum número é inventado.
 */
export function HostDashboardView() {
  const ws = useWorkspace();
  const params = useParams<{ agentId: string }>();
  const orgId = ws.org?.id ?? '';
  const base = `/orgs/${encodeURIComponent(orgId)}`;
  const [filters, setFilters] = useDashboardFilters('1h');
  const range = filters.range;
  const [data, setData] = useState<HostDashboard | null>(null);
  const [banks, setBanks] = useState<ServerBank[] | null>(null);
  const [findings, setFindings] = useState<FindingSummary[] | null>([]);
  /** Antes da primeira leitura completa não se diz nada sobre a situação. */
  const [checked, setChecked] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const newest = useNewestOnly();
  const load = useCallback(async () => {
    if (!orgId) return;
    const isNewest = newest(range);
    try {
      const next = await api.get<HostDashboard>(
        `${base}/agents/${encodeURIComponent(params.agentId)}/host-dashboard?range=${range}`,
      );
      if (!isNewest()) return;
      setData(next);
      setError(null);
    } catch (err) {
      if (!isNewest()) return;
      setError(
        err instanceof ApiError && err.status === 404
          ? 'Servidor não encontrado nesta organização.'
          : errorMessage(err),
      );
    }
    // Complemento: se falhar, a página diz que não dá para confirmar a situação.
    const [all, open, own] = await Promise.all([
      api.get<GlobalDashboard>(`${base}/dashboard?range=15m`).catch(() => null),
      api.get<FindingsList>(`${base}/findings?state=open&limit=100`).catch(() => null),
      api
        .get<{ items: FindingSummary[] }>(
          `${base}/findings?state=open&agentId=${encodeURIComponent(params.agentId)}`,
        )
        .catch(() => null),
    ]);
    if (!isNewest()) return;
    setBanks(all && serverBanks(params.agentId, all, open));
    setFindings(own && own.items.filter((f) => f.status !== 'SUPPRESSED'));
    setChecked(true);
  }, [base, newest, orgId, params.agentId, range]);

  useEffect(() => {
    void load();
    const t = window.setInterval(() => void load(), POLL_MS);
    return () => window.clearInterval(t);
  }, [load]);

  const charts = useMemo(() => {
    if (!data) return null;
    const s = data.series;
    const total = data.stats.memoryTotal.current;
    return {
      start: dataStart(data.range, Object.values(s)),
      rate: { perSecond: true },
      fraction: { format: formatLoad },
      memoryLimit: total ? { limits: [{ value: total, label: 'Total' }] } : {},
      memoryTrail: total ? usedShare(s.memory[0], total) : undefined,
      cpu: withData(s.cpu),
      memory: withData(s.memory),
      load: withData(s.load),
      disk: withData(s.diskThroughput),
      busy: withData(s.diskBusy),
      network: withData(s.network),
    };
  }, [data]);

  const tab = data?.agent.name;
  useEffect(() => {
    if (tab) document.title = `${tab} · servidor`;
  }, [tab]);

  if (error && !data) return <Notice kind="error">{error}</Notice>;
  if (!data || !charts) return <p className="loading">Carregando…</p>;
  const { agent, stats } = data;
  const why = hostStatusText(data.status);

  return (
    <>
      <div className="page-head">
        <div>
          <p className="eyebrow">
            <a href={`${base}/servidores`}>Servidores e agentes</a> · {AGENT_OS_LABELS[agent.os]} ·{' '}
            {AGENT_STATUS_LABELS[agent.status]}
          </p>
          <h1>{agent.name}</h1>
          <p className="muted">
            {agent.hostname ?? 'Máquina ainda não informada pelo agente'}
            {agent.agentVersion && <> · agente {agent.agentVersion}</>}
            {data.lastSampleAt && (
              <>
                {' '}
                · última métrica{' '}
                <time dateTime={data.lastSampleAt}>{timeAgo(data.lastSampleAt)}</time>
              </>
            )}
          </p>
        </div>
      </div>
      {checked && (
        <SituationPanel situation={serverSituation(agent, banks, findings)} base={base} />
      )}
      <HostFindings items={findings} base={base} />
      {checked && (
        <ServerBanks
          agent={agent}
          banks={banks}
          base={base}
          manage={ws.org ? canManageAgents(ws.org.role) : false}
          onChanged={() => void load()}
        />
      )}
      {/* Sem métricas da máquina neste sistema, não há intervalo a escolher. */}
      {data.status !== 'os_not_supported' && (
        <FilterBar filters={filters} onChange={setFilters} hideEnvironment />
      )}
      {error && <Notice kind="error">{error}</Notice>}

      {why ? (
        <section className="panel" aria-labelledby="sem-dados">
          <h2 id="sem-dados">{why.title}</h2>
          <p className="muted">{why.body}</p>
          <p>
            <a href={`${base}/servidores`}>Ver servidores e agentes →</a>
          </p>
        </section>
      ) : null}
      {why ? (
        data.status === 'no_data' && (
          <div className="widget-grid">
            <HostCollectorsWidget agent={agent} />
          </div>
        )
      ) : (
        <>
          <div className="widget-grid widget-grid-stats">
            <StatWidget
              title="Uso de CPU"
              stat={stats.cpuUsage}
              trail={data.series.cpu[0]}
              detail={
                stats.cpuCount.current === null
                  ? undefined
                  : `${stats.cpuCount.current} ${stats.cpuCount.current === 1 ? 'CPU' : 'CPUs'}`
              }
            />
            <StatWidget
              title="Espera por disco (iowait)"
              stat={stats.cpuIowait}
              trail={data.series.cpu[1]}
            />
            <Widget
              title="Carga (1 min)"
              note={loadNote(stats.load1.current, stats.cpuCount.current)}
            >
              <p className={`stat-value${stats.load1.current === null ? ' is-empty' : ''}`}>
                {formatLoad(stats.load1.current)}
              </p>
            </Widget>
            <StatWidget
              title="Memória em uso"
              stat={stats.memoryUsage}
              trail={charts.memoryTrail}
              detail={
                stats.memoryAvailable.current === null || stats.memoryTotal.current === null
                  ? undefined
                  : `${formatBytes(stats.memoryAvailable.current)} livres de ${formatBytes(stats.memoryTotal.current)}`
              }
            />
            <StatWidget
              title="Memória em disco (swap)"
              stat={stats.swapUsed}
              detail={
                stats.swapTotal.current === null
                  ? undefined
                  : stats.swapTotal.current === 0
                    ? 'Servidor sem swap'
                    : `de ${formatBytes(stats.swapTotal.current)}`
              }
            />
            <Widget title="Ligado há">
              <p className={`stat-value${stats.uptime.current === null ? ' is-empty' : ''}`}>
                {stats.uptime.current === null ? 'sem dado' : formatUptime(stats.uptime.current)}
              </p>
            </Widget>
          </div>
          {charts.start && <p className="muted section-lead">{startText(charts.start.firstMs)}</p>}
          <ChartStart value={charts.start?.from ?? null}>
            <div className="widget-grid widget-grid-pairs">
              <TimeChartWidget
                group="servidor"
                title="O processador dá conta?"
                label="Gráfico de uso de CPU e espera por disco no intervalo"
                series={charts.cpu}
                empty="Nenhuma medida de CPU no intervalo."
                note="Espera por disco (iowait) é o processador parado aguardando o disco responder."
              />
              <TimeChartWidget
                group="servidor"
                title="Sobra memória?"
                label="Gráfico de memória e swap em uso no intervalo"
                series={charts.memory}
                options={charts.memoryLimit}
                empty="Nenhuma medida de memória no intervalo."
              />
              <TimeChartWidget
                group="servidor"
                title="Há fila por processador (carga)?"
                label="Gráfico da carga do servidor e do número de CPUs"
                series={charts.load}
                options={charts.fraction}
                empty="Nenhuma medida de carga no intervalo."
                note="Carga acima da linha de CPUs quer dizer tarefas esperando a vez."
              />
              <Widget
                title="Espaço em cada disco (sistemas de arquivos)"
                wide
                note="Valor mais recente de cada disco, do mais cheio para o mais vazio."
              >
                {data.filesystems.length === 0 ? (
                  <p className="muted empty">Nenhum sistema de arquivos recebido no intervalo.</p>
                ) : (
                  <div className="table-wrap">
                    <table className="usage-table">
                      <thead>
                        <tr>
                          <th scope="col">Disco (montagem)</th>
                          <th scope="col">Em uso</th>
                          <th scope="col">Livre</th>
                          <th scope="col">Tamanho</th>
                        </tr>
                      </thead>
                      <tbody>
                        {data.filesystems.map((f) => {
                          const t = filesystemText(f);
                          return (
                            <tr key={f.mount}>
                              <td>
                                <code>{f.mount}</code>
                              </td>
                              <td data-label="Em uso">
                                {t.used}
                                {f.usedRatio !== null && (
                                  <span className="topn-bar" aria-hidden="true">
                                    <span
                                      style={{
                                        width: `${Math.max(2, Math.round(f.usedRatio * 100))}%`,
                                      }}
                                    />
                                  </span>
                                )}
                              </td>
                              <td data-label="Livre">{t.free}</td>
                              <td data-label="Tamanho">{t.size}</td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </Widget>

              <TimeChartWidget
                group="servidor"
                title="Quanto os discos leem e gravam?"
                label="Gráfico de bytes lidos e escritos por disco"
                series={charts.disk}
                options={charts.rate}
                empty="Nenhum disco recebido no intervalo."
              />
              <TimeChartWidget
                group="servidor"
                title="Os discos estão no limite?"
                label="Gráfico do tempo ocupado de cada disco"
                series={charts.busy}
                empty="Nenhum disco recebido no intervalo."
                note="Fração do tempo em que cada disco ficou ocupado em cada intervalo."
              />
              <TimeChartWidget
                group="servidor"
                title="Quanto passa pela rede?"
                label="Gráfico de bytes recebidos e enviados por interface"
                series={charts.network}
                options={charts.rate}
                empty="Nenhuma interface de rede recebida no intervalo."
              />
              <HostCollectorsWidget agent={agent} />
            </div>
          </ChartStart>
        </>
      )}
    </>
  );
}
