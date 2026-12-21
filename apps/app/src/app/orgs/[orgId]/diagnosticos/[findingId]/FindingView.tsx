'use client';

import type { FindingDetail, FindingEvidence } from '@advisor/contracts';
import { useParams } from 'next/navigation';
import { useCallback, useEffect, useState } from 'react';
import { useWorkspace } from '@/components/AppShell';
import { Notice } from '@/components/ui';
import { api, ApiError, errorMessage } from '@/lib/api';
import {
  canUpdateFindings,
  DIMENSION_LABELS,
  EVIDENCE_ROLE_LABELS,
  formatEvidenceValue,
  formatParam,
  SEVERITY_LABELS,
  STATUS_LABELS,
  statusActions,
} from '@/lib/findings';

const dateTime = (iso: string) => new Date(iso).toLocaleString('pt-BR');

/** Detalhe de um achado: o que foi visto, a recomendação e as evidências que o sustentam. */
export function FindingView() {
  const ws = useWorkspace();
  const params = useParams<{ findingId: string }>();
  const orgId = ws.org?.id ?? '';
  const base = `/orgs/${encodeURIComponent(orgId)}`;
  const url = `${base}/findings/${encodeURIComponent(params.findingId)}`;
  const [finding, setFinding] = useState<FindingDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    if (!orgId) return;
    try {
      setFinding(await api.get<FindingDetail>(url));
    } catch (err) {
      setError(
        err instanceof ApiError && err.status === 404
          ? 'Achado não encontrado.'
          : errorMessage(err),
      );
    }
  }, [orgId, url]);

  useEffect(() => {
    void load();
  }, [load]);

  async function changeStatus(to: string, label: string) {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await api.post(`${url}/status`, { status: to });
      setNotice(`Achado marcado como "${label.toLowerCase()}".`);
      await load();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  if (error && !finding) return <Notice kind="error">{error}</Notice>;
  if (!finding || !ws.org) return <p className="loading">Carregando…</p>;
  const actions = canUpdateFindings(ws.org.role) ? statusActions(finding.status) : [];
  const provisional = Object.values(finding.params).some((p) => p.provisional);

  return (
    <>
      <p>
        <a href={`${base}/diagnosticos`}>← Diagnósticos</a>
      </p>
      <div className="page-head">
        <div>
          <p className="eyebrow">
            {finding.instanceName} · {DIMENSION_LABELS[finding.dimension]} · {finding.ruleId}
          </p>
          <h1>{finding.title}</h1>
          <p className="muted">
            <span className={`severity severity-${finding.severity.toLowerCase()}`}>
              {SEVERITY_LABELS[finding.severity]}
            </span>{' '}
            · {STATUS_LABELS[finding.status]} · detectado em {dateTime(finding.firstSeenAt)}
            {finding.resolvedAt
              ? ` · resolvido em ${dateTime(finding.resolvedAt)}`
              : ` · visto por último em ${dateTime(finding.lastSeenAt)}`}
          </p>
        </div>
        {actions.length > 0 && (
          <div className="row">
            {actions.map((a) => (
              <button
                key={a.to}
                type="button"
                className="secondary"
                disabled={busy}
                onClick={() => void changeStatus(a.to, a.label)}
              >
                {a.label}
              </button>
            ))}
          </div>
        )}
      </div>
      {notice && <Notice>{notice}</Notice>}
      {error && <Notice kind="error">{error}</Notice>}

      <section className="panel" aria-labelledby="o-que">
        <h2 id="o-que">O que foi visto</h2>
        <p>{finding.summary}</p>
        <h2>Recomendação</h2>
        <p>{finding.recommendation}</p>
        {finding.status !== 'RESOLVED' && (
          <p className="muted">
            Este achado é resolvido sozinho quando uma avaliação mostrar que o problema passou.
            Reconhecer ou silenciar não o resolve.
          </p>
        )}
      </section>

      <section className="panel" aria-labelledby="evidencias">
        <h2 id="evidencias">Evidências</h2>
        <ol className="evidence-list">
          {finding.evidence.map((e) => (
            <EvidenceItem key={`${e.role}-${e.windowEnd}-${e.ref}`} e={e} />
          ))}
        </ol>
      </section>

      {Object.keys(finding.params).length > 0 && (
        <section className="panel" aria-labelledby="parametros">
          <h2 id="parametros">Parâmetros da regra</h2>
          {provisional && (
            <p className="muted">
              Os limites marcados como provisórios ainda não foram calibrados e podem mudar.
            </p>
          )}
          <dl className="params">
            {Object.entries(finding.params).map(([name, p]) => (
              <div key={name}>
                <dt>{name}</dt>
                <dd>
                  {formatParam(name, p.value)}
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
        </section>
      )}
    </>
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
      <p>{e.description}</p>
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
              <dt>{k}</dt>
              <dd>{formatEvidenceValue(v)}</dd>
            </div>
          ))}
        </dl>
      )}
    </li>
  );
}
