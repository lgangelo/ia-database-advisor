'use client';

import type {
  BlockingResponse,
  FindingDetail,
  FindingEvidence,
  FindingSummary,
} from '@advisor/contracts';
import { useParams } from 'next/navigation';
import { type ReactNode, useCallback, useEffect, useMemo, useState } from 'react';
import { useWorkspace } from '@/components/AppShell';
import { Notice } from '@/components/ui';
import { api, ApiError, errorMessage } from '@/lib/api';
import {
  canUpdateFindings,
  DIMENSION_LABELS,
  EVIDENCE_ROLE_LABELS,
  formatEvidenceValue,
  SEVERITY_LABELS,
  STATUS_LABELS,
  type StatusAction,
  statusActions,
} from '@/lib/findings';
import { blockingCause, readableText, readableValue, valueLabel } from '@/lib/finding-text';
import { type EvidenceChart, evidenceChart } from '@/lib/evidence-chart';
import { closingProof, liveText } from '@/lib/finding-time';
import { rangeShowing, shareText } from '@/lib/finding-share';
import { maintenanceText } from '@/lib/maintenance';
import { nextSteps } from '@/lib/next-steps';
import { TimeChartWidget } from '@/components/widgets/UsageWidgets';
import { plainFinding, whereOf } from '@/lib/summary';
import { WhoIsBlocking } from './WhoIsBlocking';

/** A tela acompanha o problema sozinha, até ele se resolver. */
const POLL_MS = 30_000;
const dateTime = (iso: string) => new Date(iso).toLocaleString('pt-BR');

const NOTICES: Record<StatusAction['to'], string> = {
  ACKNOWLEDGED: 'Pronto: quem abrir este problema vê que você está cuidando.',
  SUPPRESSED: 'Silenciado: saiu da lista de atenção.',
  OPEN: 'O problema voltou para a lista, sem ninguém cuidando.',
};

/** Detalhe de um achado: o que foi visto, a recomendação e as evidências que o sustentam. */
export function FindingView() {
  const ws = useWorkspace();
  const params = useParams<{ findingId: string }>();
  const orgId = ws.org?.id ?? '';
  const base = `/orgs/${encodeURIComponent(orgId)}`;
  const url = `${base}/findings/${encodeURIComponent(params.findingId)}`;
  const [finding, setFinding] = useState<FindingDetail | null>(null);
  const [cause, setCause] = useState<FindingSummary | null>(null);
  const [blocking, setBlocking] = useState<BlockingResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    if (!orgId) return;
    try {
      const detail = await api.get<FindingDetail>(url);
      setFinding(detail);
      setError(null);
      if (detail.ruleId === 'DB-002') {
        // Complemento: se falhar, o achado continua na tela sem o bloco.
        setBlocking(
          await api
            .get<BlockingResponse>(
              `${base}/instances/${encodeURIComponent(detail.instanceId)}/blocking`,
            )
            .catch(() => null),
        );
      }
      if (detail.ruleId !== 'DB-006') return;
      // Complemento: se a lista falhar, o achado continua na tela sem a ligação.
      const open = await api
        .get<{ items: FindingSummary[] }>(
          `${base}/findings?state=open&limit=100&instanceId=${encodeURIComponent(detail.instanceId)}`,
        )
        .catch(() => null);
      setCause(blockingCause(detail, open?.items ?? []));
    } catch (err) {
      setError(
        err instanceof ApiError && err.status === 404
          ? 'Achado não encontrado.'
          : errorMessage(err),
      );
    }
  }, [orgId, url, base]);

  const resolved = finding?.status === 'RESOLVED';
  useEffect(() => {
    void load();
  }, [load]);
  useEffect(() => {
    if (resolved) return;
    const t = window.setInterval(() => void load(), POLL_MS);
    return () => window.clearInterval(t);
  }, [load, resolved]);

  async function changeStatus(to: StatusAction['to']) {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await api.post(`${url}/status`, { status: to });
      setNotice(NOTICES[to]);
      await load();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function copy(f: FindingDetail) {
    setError(null);
    try {
      await navigator.clipboard.writeText(
        shareText(f, window.location.origin + window.location.pathname),
      );
      setNotice('Resumo copiado, com o link. Só membros da organização conseguem abrir.');
    } catch {
      setNotice(null);
      setError('O navegador não deixou copiar. Copie o endereço da página.');
    }
  }

  // Aba do navegador com o nome do problema, para achar entre várias abertas.
  const tab = finding ? `${plainFinding(finding).title} · ${whereOf(finding)}` : null;
  useEffect(() => {
    if (tab) document.title = tab;
  }, [tab]);

  if (error && !finding) return <Notice kind="error">{error}</Notice>;
  if (!finding || !ws.org) return <p className="loading">Carregando…</p>;
  const actions = canUpdateFindings(ws.org.role) ? statusActions(finding.status) : [];

  return (
    <FindingContent finding={finding} cause={cause} blocking={blocking} base={base}>
      <div className="row">
        {actions.length > 0 &&
          actions.map((a) => (
            <button
              key={a.to}
              type="button"
              className="secondary"
              disabled={busy}
              onClick={() => void changeStatus(a.to)}
            >
              {a.label}
            </button>
          ))}
        <button type="button" className="secondary" onClick={() => void copy(finding)}>
          Copiar resumo
        </button>
      </div>
      {notice && <Notice>{notice}</Notice>}
      {error && <Notice kind="error">{error}</Notice>}
    </FindingContent>
  );
}

/** Primeiro o que significa e o que fazer, em linguagem comum; a parte técnica fica recolhida. */
export function FindingContent(props: {
  finding: FindingDetail;
  cause: FindingSummary | null;
  /** Só na DB-002; null = ainda não lido ou falhou. */
  blocking?: BlockingResponse | null;
  base: string;
  children?: ReactNode;
}) {
  const { finding, cause, base } = props;
  const plain = plainFinding(finding);
  const proof = closingProof(finding);
  const range = rangeShowing(finding);
  // Problema da máquina abre a página do servidor, não a do banco que o guarda.
  const place = finding.server
    ? `/servidores/agentes/${encodeURIComponent(finding.server.agentId)}`
    : `/servidores/bancos/${encodeURIComponent(finding.instanceId)}`;
  const resolved = finding.status === 'RESOLVED';
  const steps = resolved ? null : nextSteps(finding, props.blocking ?? null);
  const chart = useMemo(() => evidenceChart(finding), [finding]);
  const provisional = Object.values(finding.params).some((p) => p.provisional);
  return (
    <>
      <p>
        <a href={`${base}/diagnosticos`}>← Diagnósticos</a>
      </p>
      <div className="page-head">
        <div>
          <p className="eyebrow">
            {whereOf(finding)} · {DIMENSION_LABELS[finding.dimension]} · {finding.ruleId}{' '}
            {finding.title}
          </p>
          <h1>{plain.title}</h1>
          <p className="muted">
            <span className={`severity severity-${finding.severity.toLowerCase()}`}>
              {SEVERITY_LABELS[finding.severity]}
            </span>{' '}
            · {STATUS_LABELS[finding.status]}
            {finding.status === 'ACKNOWLEDGED' && finding.statusChangedBy && (
              <>
                {' '}
                por <bdi>{finding.statusChangedBy}</bdi>
              </>
            )}{' '}
            ·{' '}
            {finding.resolvedAt
              ? `resolvido em ${dateTime(finding.resolvedAt)}`
              : liveText(finding)}
          </p>
        </div>
      </div>
      {finding.maintenanceUntil && (
        <Notice>
          {maintenanceText(finding)}. O aviso só sai se o problema continuar depois disso.{' '}
          <a href={`${base}/avisos#manutencao`}>Ver janelas</a>
        </Notice>
      )}
      {props.children}

      {proof && (
        <section className="panel" aria-labelledby="prova">
          <h2 id="prova">O problema passou</h2>
          <p>
            {proof.measured ? 'Do início ao encerramento' : 'Da detecção ao encerramento'}:{' '}
            <strong>{proof.lasted}</strong>.
          </p>
          {proof.reason && (
            <p className="muted">
              O que a verificação viu para encerrar: {proof.reason.replace(/[.\s]+$/, '')}.
            </p>
          )}
        </section>
      )}

      <section className="panel" aria-labelledby="o-que">
        <h2 id="o-que">{resolved ? 'O que aconteceu' : 'O que está acontecendo'}</h2>
        {plain.meaning !== finding.summary && <p>{plain.meaning}</p>}
        <p className="muted">{readableText(finding.summary)}</p>
        {cause && (
          <p>
            <strong>Comece por outro achado:</strong> a maior parte dessa espera vem de bloqueio.
            Resolvendo <a href={`${base}/diagnosticos/${cause.id}`}>{plainFinding(cause).title}</a>,
            este deve passar também.
          </p>
        )}
        {finding.ruleId === 'DB-002' && props.blocking && (
          <WhoIsBlocking finding={finding} blocking={props.blocking} />
        )}
        <h2>{resolved ? 'Se acontecer de novo' : 'O que fazer'}</h2>
        {steps ? (
          <ol className="steps-list">
            {steps.map((s) => (
              <li key={s}>{s}</li>
            ))}
          </ol>
        ) : (
          <p>{finding.recommendation}</p>
        )}
        <p>
          <a href={`${base}${place}${range ? `?intervalo=${range}` : ''}`}>
            {range
              ? `Ver ${whereOf(finding)} desde o começo do problema →`
              : `Ver o painel de ${whereOf(finding)} →`}
          </a>
        </p>
        {!resolved && (
          <p className="muted">
            Quando o problema passar, este achado se resolve sozinho. &quot;Estou cuidando&quot;
            mostra seu nome aqui para a equipe, sem enviar aviso; silenciar tira da lista de
            atenção.
          </p>
        )}
      </section>

      {chart && <EvidenceChartPanel chart={chart} />}

      <details className="panel technical">
        <summary>Detalhes técnicos: evidências e limites usados</summary>
        <p className="muted">
          Detectado em {dateTime(finding.firstSeenAt)} · visto por último em{' '}
          {dateTime(finding.lastSeenAt)}
        </p>
        {steps && (
          <>
            <h2>Orientação geral da regra</h2>
            <p>{finding.recommendation}</p>
          </>
        )}

        <h2>Evidências</h2>
        <p className="muted">
          Medidas de quando o problema foi detectado ou mudou de gravidade. O texto acima é da
          avaliação mais recente.
        </p>
        <ol className="evidence-list">
          {finding.evidence.map((e) => (
            <EvidenceItem key={`${e.role}-${e.windowEnd}-${e.ref}`} e={e} />
          ))}
        </ol>
        {Object.keys(finding.params).length > 0 && (
          <>
            <h2>Limites da regra</h2>
            {provisional && (
              <p className="muted">
                Os limites marcados como provisórios ainda não foram calibrados e podem mudar.
              </p>
            )}
            <dl className="params">
              {Object.entries(finding.params).map(([name, p]) => (
                <div key={name}>
                  <dt title={name}>{valueLabel(name)}</dt>
                  <dd>
                    {readableValue(name, p.value)}
                    {p.provisional && <span className="muted"> (provisório)</span>}
                  </dd>
                </div>
              ))}
            </dl>
            <p className="muted">
              Regra {finding.ruleId} v{finding.ruleVersion} · conjunto de regras v
              {finding.ruleSetVersion} · {finding.occurrences}{' '}
              {finding.occurrences === 1 ? 'avaliação' : 'avaliações'} com o problema
            </p>
          </>
        )}
      </details>
    </>
  );
}

/** O problema em imagem: as medidas gravadas na detecção e o limite que elas passaram. */
function EvidenceChartPanel({ chart }: { chart: EvidenceChart }) {
  const limits = chart.options.limits ?? [];
  return (
    <TimeChartWidget
      title={chart.title}
      label={`Gráfico: ${chart.title}, de ${dateTime(chart.windowStart)} a ${dateTime(chart.windowEnd)}`}
      series={chart.series}
      options={chart.options}
      empty=""
      note={`Medidas de quando o problema foi detectado ou mudou de gravidade.${limits.length ? ' A linha tracejada é a referência que a regra usou.' : ''}`}
    />
  );
}

function EvidenceItem({ e }: { e: FindingEvidence }) {
  const values = e.values ? Object.entries(e.values) : [];
  const pts = e.points ?? [];
  return (
    <li>
      <p>
        <strong>
          {e.ref} · {EVIDENCE_ROLE_LABELS[e.role]}
        </strong>{' '}
        <span className="muted">
          janela {dateTime(e.windowStart)} – {dateTime(e.windowEnd)}
        </span>
      </p>
      <p>{readableText(e.description)}</p>
      {e.metric && (
        <p className="muted">
          Métrica <code>{e.metric}</code>
          {e.labels && Object.keys(e.labels).length > 0 && (
            <>
              {' '}
              ·{' '}
              {Object.entries(e.labels)
                .map(([k, v]) => `${k}=${v}`)
                .join(', ')}
            </>
          )}
          {pts.length > 0 && (
            <>
              {' '}
              · {pts.length} amostras (mín. {formatEvidenceValue(Math.min(...pts.map((p) => p.v)))},
              máx. {formatEvidenceValue(Math.max(...pts.map((p) => p.v)))})
              {e.truncated ? ', lista truncada' : ''}
            </>
          )}
        </p>
      )}
      {values.length > 0 && (
        <dl className="params">
          {values.map(([k, v]) => (
            <div key={k}>
              <dt title={k}>{valueLabel(k)}</dt>
              <dd>{readableValue(k, v)}</dd>
            </div>
          ))}
        </dl>
      )}
    </li>
  );
}
