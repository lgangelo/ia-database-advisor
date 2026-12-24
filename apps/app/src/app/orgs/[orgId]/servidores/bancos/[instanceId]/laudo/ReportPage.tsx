'use client';

import { type ReportRange, type TechnicalReport, reportRangeSchema } from '@advisor/contracts';
import { useParams } from 'next/navigation';
import { useEffect, useState } from 'react';
import { useWorkspace } from '@/components/AppShell';
import { REPORT_RANGE_LABELS, TechnicalReportView } from '@/components/report/TechnicalReportView';
import { Notice } from '@/components/ui';
import { api, ApiError, errorMessage } from '@/lib/api';

const RANGES = reportRangeSchema.options;

function rangeFromUrl(): ReportRange {
  if (typeof window === 'undefined') return '7d';
  const p = new URLSearchParams(window.location.search).get('periodo');
  const parsed = reportRangeSchema.safeParse(p);
  return parsed.success ? parsed.data : '7d';
}

/**
 * Laudo técnico do banco (D-06, T-114): página para imprimir ou salvar como PDF pelo navegador.
 * Cada geração é auditada na API, por isso o laudo só é pedido ao abrir e ao trocar o período
 * (nada de atualização automática).
 */
export function ReportPage() {
  const ws = useWorkspace();
  const params = useParams<{ instanceId: string }>();
  const orgId = ws.org?.id ?? '';
  const base = `/orgs/${encodeURIComponent(orgId)}`;
  const [range, setRange] = useState<ReportRange | null>(null);
  const [report, setReport] = useState<TechnicalReport | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  useEffect(() => setRange(rangeFromUrl()), []);

  useEffect(() => {
    if (!orgId || !range) return;
    let alive = true;
    setLoading(true);
    setError(null);
    api
      .get<TechnicalReport>(
        `${base}/instances/${encodeURIComponent(params.instanceId)}/report?range=${range}`,
      )
      .then((r) => alive && setReport(r))
      .catch((err) => {
        if (!alive) return;
        setReport(null);
        setError(
          err instanceof ApiError && err.status === 404
            ? 'Banco não encontrado nesta organização.'
            : err instanceof ApiError && err.status === 403
              ? 'Seu papel nesta organização não permite gerar o laudo.'
              : errorMessage(err),
        );
      })
      .finally(() => alive && setLoading(false));
    return () => {
      alive = false;
    };
  }, [base, orgId, params.instanceId, range]);

  const choose = (r: ReportRange) => {
    const url = new URL(window.location.href);
    url.searchParams.set('periodo', r);
    window.history.replaceState(null, '', url);
    setRange(r);
  };

  return (
    <div className="report-page">
      <div className="report-toolbar">
        <a href={`${base}/servidores/bancos/${encodeURIComponent(params.instanceId)}`}>
          ← Painel do banco
        </a>
        <div className="segmented" role="group" aria-label="Período do laudo">
          {RANGES.map((r) => (
            <button
              key={r}
              type="button"
              aria-pressed={range === r}
              className={range === r ? 'is-active' : 'secondary'}
              onClick={() => choose(r)}
              disabled={loading}
            >
              {REPORT_RANGE_LABELS[r]}
            </button>
          ))}
        </div>
        <button type="button" onClick={() => window.print()} disabled={!report || loading}>
          Imprimir ou salvar PDF
        </button>
        <p className="muted report-toolbar-hint">
          Para gerar o PDF, escolha “Salvar como PDF” como destino na janela de impressão.
        </p>
      </div>
      {error && <Notice kind="error">{error}</Notice>}
      {loading && <p className="loading">Gerando o laudo…</p>}
      {report && !loading && <TechnicalReportView report={report} />}
    </div>
  );
}
