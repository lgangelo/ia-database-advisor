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
import { SituationPanel } from '@/components/overview/SituationPanel';
import { Notice } from '@/components/ui';
import { EChart } from '@/components/widgets/EChart';
import { StatWidget, Widget } from '@/components/widgets/Widgets';
import { AGENT_OS_LABELS, AGENT_STATUS_LABELS, timeAgo } from '@/lib/agents';
import { api, ApiError, errorMessage } from '@/lib/api';
import { formatBytes, formatUptime, seriesSummary, timeSeriesOption } from '@/lib/dashboard';
import { useDashboardFilters } from '@/lib/filters';
import { SEVERITY_LABELS } from '@/lib/findings';
import { maintenanceText } from '@/lib/maintenance';
import {
  filesystemText,
  formatLoad,
  hostCollectorRows,
  hostStatusText,
  loadNote,
  loadSeriesOption,
  rateSeriesOption,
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

type Theme = Parameters<typeof timeSeriesOption>[1];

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
    const disk = withData(s.diskThroughput);
    const busy = withData(s.diskBusy);
    const net = withData(s.network);
    return {
      cpu: (t: Theme) => timeSeriesOption(s.cpu, t),
      load: (t: Theme) => loadSeriesOption(s.load, t),
      memory: (t: Theme) => timeSeriesOption(s.memory, t),
      disk: disk.length ? (t: Theme) => rateSeriesOption(disk, t) : null,
      busy: busy.length ? (t: Theme) => timeSeriesOption(busy, t) : null,
      network: net.length ? (t: Theme) => rateSeriesOption(net, t) : null,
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
      {banks && banks.length > 0 && (
        <section className="panel situation" aria-labelledby="bancos">
          <h2 id="bancos">Bancos neste servidor</h2>
          <ul className="plain-list">
            {banks.map((b) => (
              <li key={b.id}>
                <a href={`${base}/servidores/bancos/${encodeURIComponent(b.id)}`}>{b.name}</a>{' '}
                <span className={`tone-${b.state.level}`}>{b.state.label}</span>
              </li>
            ))}
          </ul>
        </section>
      )}
      <FilterBar filters={filters} onChange={setFilters} hideEnvironment />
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
        <div className="widget-grid">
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

          <Widget title="CPU" wide note={data.series.cpu.map(seriesSummary).join(' ')}>
            <EChart
              group="servidor"
              option={charts.cpu}
              label="Gráfico de uso de CPU e espera por disco no intervalo"
            />
          </Widget>
          <Widget title="Memória" wide note={data.series.memory.map(seriesSummary).join(' ')}>
            <EChart
              group="servidor"
              option={charts.memory}
              label="Gráfico de memória e swap em uso no intervalo"
            />
          </Widget>

          <Widget
            title="Fila por processador (carga)"
            wide
            note="Carga acima da linha de CPUs quer dizer tarefas esperando a vez."
          >
            <EChart
              group="servidor"
              option={charts.load}
              label="Gráfico da carga do servidor e do número de CPUs"
            />
          </Widget>
          <Widget
            title="Espaço em cada disco (sistemas de arquivos)"
            wide
            note="Valor mais recente de cada disco, do mais cheio para o mais vazio."
          >
            {data.filesystems.length === 0 ? (
              <p className="muted empty">Nenhum sistema de arquivos recebido no intervalo.</p>
            ) : (
              <div className="table-wrap">
                <table>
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
                          <td data-label="Em uso">{t.used}</td>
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

          <Widget title="Disco: leitura e escrita" wide>
            {charts.disk ? (
              <EChart
                group="servidor"
                option={charts.disk}
                label="Gráfico de bytes lidos e escritos por disco"
              />
            ) : (
              <p className="muted empty">Nenhum disco recebido no intervalo.</p>
            )}
          </Widget>
          <Widget
            title="Disco: tempo ocupado"
            wide
            note="Fração do tempo em que cada disco ficou ocupado em cada intervalo."
          >
            {charts.busy ? (
              <EChart
                group="servidor"
                option={charts.busy}
                label="Gráfico do tempo ocupado de cada disco"
              />
            ) : (
              <p className="muted empty">Nenhum disco recebido no intervalo.</p>
            )}
          </Widget>
          <Widget title="Rede" wide>
            {charts.network ? (
              <EChart
                group="servidor"
                option={charts.network}
                label="Gráfico de bytes recebidos e enviados por interface"
              />
            ) : (
              <p className="muted empty">Nenhuma interface de rede recebida no intervalo.</p>
            )}
          </Widget>
          <HostCollectorsWidget agent={agent} />
        </div>
      )}
    </>
  );
}
