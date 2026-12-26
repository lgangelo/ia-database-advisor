'use client';

import type { MonthlySummary, MonthlySummaryList } from '@advisor/contracts';
import { monthLabel } from '@advisor/contracts/dist/month';
import { useEffect, useState } from 'react';
import { useWorkspace } from '@/components/AppShell';
import { MonthlySummaryView } from '@/components/report/MonthlySummaryView';
import { Notice } from '@/components/ui';
import { api, ApiError, errorMessage } from '@/lib/api';
import { chooseMonth, monthTitle, noSummary } from '@/lib/monthly-summary';

/** Resumo mensal para gestores (E10-33): uma folha por mês, para ler na tela ou imprimir. */
export function MonthlySummaryPage() {
  const ws = useWorkspace();
  const orgId = ws.org?.id ?? '';
  const base = `/orgs/${encodeURIComponent(orgId)}`;
  const [list, setList] = useState<MonthlySummaryList | null>(null);
  const [month, setMonth] = useState<string | null>(null);
  const [summary, setSummary] = useState<MonthlySummary | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!orgId) return;
    let alive = true;
    setError(null);
    api.get<MonthlySummaryList>(`${base}/monthly-summary`).then(
      (l) => {
        if (!alive) return;
        setList(l);
        setMonth(
          (m) => m ?? chooseMonth(l, new URLSearchParams(window.location.search).get('mes')),
        );
      },
      (err) => alive && setError(errorMessage(err)),
    );
    return () => {
      alive = false;
    };
  }, [base, orgId, attempt]);

  useEffect(() => {
    if (!month || !orgId) return;
    let alive = true;
    setSummary(null);
    setError(null);
    api.get<MonthlySummary>(`${base}/monthly-summary/${month}`).then(
      (s) => alive && setSummary(s),
      (err) =>
        alive &&
        setError(
          err instanceof ApiError && err.status === 404 ? noSummary(month) : errorMessage(err),
        ),
    );
    return () => {
      alive = false;
    };
  }, [base, orgId, month, attempt]);

  // O navegador sugere o título da página como nome do PDF.
  useEffect(() => {
    if (summary)
      document.title = `Resumo de ${monthLabel(summary.month)} - ${summary.organizationName}`;
  }, [summary]);

  if (!list) {
    return error ? (
      <>
        <h1>Resumo do mês</h1>
        <Notice kind="error">{error}</Notice>
        <button type="button" onClick={() => setAttempt((n) => n + 1)}>
          Tentar de novo
        </button>
      </>
    ) : (
      <p className="loading">Carregando…</p>
    );
  }

  const choose = (m: string) => {
    const url = new URL(window.location.href);
    url.searchParams.set('mes', m);
    window.history.replaceState(null, '', url);
    setMonth(m);
  };
  // Mês pedido no endereço e que não está na lista: o seletor mostra mesmo assim, e a tela explica.
  const options = list.months.some((m) => m.month === month)
    ? list.months
    : [{ month: month!, closed: true }, ...list.months];

  return (
    <div className="report-page">
      <div className="report-toolbar">
        <div className="field summary-month">
          <label htmlFor="mes">Mês</label>
          <select id="mes" value={month ?? ''} onChange={(e) => choose(e.target.value)}>
            {options.map((m) => (
              <option key={m.month} value={m.month}>
                {monthTitle(m.month)}
                {m.closed ? '' : ' (em andamento)'}
              </option>
            ))}
          </select>
        </div>
        <button type="button" onClick={() => window.print()} disabled={!summary}>
          Imprimir ou salvar PDF
        </button>
        <EmailPreference
          base={base}
          email={list.email}
          onChange={(email) => setList({ ...list, email })}
        />
      </div>
      {error && <Notice kind="error">{error}</Notice>}
      {!summary && !error && <p className="loading">Carregando o resumo…</p>}
      {summary && <MonthlySummaryView summary={summary} base={base} />}
    </div>
  );
}

function EmailPreference(props: {
  base: string;
  email: MonthlySummaryList['email'];
  onChange: (e: MonthlySummaryList['email']) => void;
}) {
  const { base, email, onChange } = props;
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Sem envio configurado, a tela não oferece o que não funciona.
  if (!email.available && !email.enabled) return null;

  async function save(enabled: boolean) {
    setSaving(true);
    setError(null);
    try {
      onChange(
        await api.patch<MonthlySummaryList['email']>(`${base}/monthly-summary/email`, { enabled }),
      );
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="summary-email">
      <label>
        <input
          type="checkbox"
          checked={email.enabled}
          disabled={saving}
          onChange={(e) => void save(e.target.checked)}
        />
        Quero receber um e-mail quando o resumo do mês ficar pronto
      </label>
      {error && (
        <span className="field-error" role="alert">
          {error}
        </span>
      )}
    </div>
  );
}
