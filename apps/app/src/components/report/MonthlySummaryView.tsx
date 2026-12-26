'use client';

import type { MonthlySummary } from '@advisor/contracts';
import { useState } from 'react';
import { ENGINE_LABELS } from '@/lib/dashboard';
import {
  backupCell,
  comparisonNote,
  gaps,
  headline,
  monthTitle,
  numbers,
  sizeCell,
  uptimeCell,
} from '@/lib/monthly-summary';

const FIRST_BANKS = 12;

/** A folha do resumo mensal: cabe na leitura de dois minutos e só formata o que a API devolve. */
export function MonthlySummaryView({
  summary: s,
  base,
}: {
  summary: MonthlySummary;
  base: string;
}) {
  const [all, setAll] = useState(false);
  const date = (ms: number, withTime = false) =>
    new Intl.DateTimeFormat('pt-BR', {
      timeZone: s.timeZone,
      dateStyle: 'short',
      ...(withTime ? { timeStyle: 'short' } : {}),
    }).format(new Date(ms));
  const compare = comparisonNote(s);
  const missing = gaps(s);
  const banks = all ? s.banks : s.banks.slice(0, FIRST_BANKS);
  const measured = s.measuredUntilMs > s.startMs;
  return (
    <article className="report-sheet" aria-labelledby="titulo-resumo">
      <header className="report-header">
        <p className="report-kicker">Resumo do mês · {s.organizationName}</p>
        <h1 id="titulo-resumo">{monthTitle(s.month)}</h1>
        {!s.closed && (
          <p className="report-warning">
            Mês em andamento, com números parciais.{' '}
            {measured
              ? `As medidas dos bancos vão até ${date(s.measuredUntilMs - 1)}.`
              : 'As primeiras medidas dos bancos aparecem no dia 3.'}{' '}
            O resumo definitivo sai no dia 2 do mês que vem.
          </p>
        )}
        <p className="report-headline">{headline(s)}</p>
      </header>

      <section className="report-section" aria-labelledby="titulo-numeros">
        <h2 id="titulo-numeros">O mês em números</h2>
        <dl className="summary-numbers">
          {numbers(s).map((n) => (
            <div key={n.label}>
              <dt>{n.label}</dt>
              <dd>
                <span className="summary-value">{n.value}</span>
                <span className="report-meta">{n.note}</span>
                {n.before && <span className="report-meta">{n.before}</span>}
              </dd>
            </div>
          ))}
        </dl>
        {compare && <p className="report-meta">{compare}</p>}
      </section>

      <section className="report-section" aria-labelledby="titulo-atencao">
        <h2 id="titulo-atencao">O que mais pede atenção</h2>
        {s.attention.length === 0 ? (
          <p>
            {s.banks.some((b) => b.coverage.level === 'none' || b.coverage.level === 'low')
              ? 'Nenhum problema conhecido em aberto, mas faltaram dados: veja abaixo o que não foi acompanhado.'
              : 'Nenhum problema de gravidade média ou maior em aberto.'}
          </p>
        ) : (
          <ol className="summary-attention">
            {s.attention.map((a) => (
              <li key={a.findingId} className={`report-finding sev-${a.severity.toLowerCase()}`}>
                <h3>
                  <a href={`${base}/diagnosticos/${a.findingId}`}>{a.title}</a>
                </h3>
                <p className="report-meta">
                  {a.where.join(', ')}
                  {a.more > 0 && ` e mais ${a.more}`} · desde {date(Date.parse(a.since))}
                  {a.acknowledged && ' · a equipe já está cuidando'}
                </p>
                <p>{a.meaning}</p>
                <p>
                  <span className="report-label">O que fazer:</span> {a.action}
                </p>
              </li>
            ))}
          </ol>
        )}
      </section>

      {s.banks.length > 0 && (
        <section className="report-section" aria-labelledby="titulo-bancos">
          <h2 id="titulo-bancos">Cada banco</h2>
          <table className="report-table summary-banks">
            <thead>
              <tr>
                <th scope="col">Banco</th>
                <th scope="col">Tempo no ar</th>
                <th scope="col">Backup</th>
                <th scope="col">Espaço</th>
              </tr>
            </thead>
            <tbody>
              {banks.map((b) => {
                const [up, backup, size] = [uptimeCell(b), backupCell(b), sizeCell(b)];
                return (
                  <tr key={b.id}>
                    <th scope="row">
                      {b.name} <span className="report-meta">{ENGINE_LABELS[b.engine]}</span>
                    </th>
                    <td data-label="Tempo no ar">
                      <span>{up.value}</span>
                      {up.note && <span className="report-meta">{up.note}</span>}
                    </td>
                    <td data-label="Backup">
                      <span className={backup.bad ? 'is-bad' : undefined}>{backup.value}</span>
                      {backup.note && <span className="report-meta">{backup.note}</span>}
                    </td>
                    <td data-label="Espaço">
                      <span>{size.value}</span>
                      {size.note && <span className="report-meta">{size.note}</span>}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          {banks.length < s.banks.length && (
            <>
              <p className="report-meta">
                Mostrando os {banks.length} que mais ficaram fora do ar ou sem dados, de{' '}
                {s.banks.length}.
              </p>
              <button type="button" className="summary-all" onClick={() => setAll(true)}>
                Mostrar todos
              </button>
            </>
          )}
        </section>
      )}

      {missing.length > 0 && (
        <section className="report-section" aria-labelledby="titulo-faltou">
          <h2 id="titulo-faltou">O que este resumo não sabe</h2>
          <ul className="report-limitations">
            {missing.map((m) => (
              <li key={m}>{m}</li>
            ))}
          </ul>
        </section>
      )}

      <footer className="report-footer">
        <p>
          Tempo no ar: só o período com coleta entra na conta. Problemas: gravidade média ou maior.
          Backup: datas e resultados informados ao agente; a restauração não é testada. Os textos
          vêm das regras de diagnóstico, sem inteligência artificial.
        </p>
        <p>
          {s.closed ? 'Fechado' : 'Calculado'} em {date(Date.parse(s.generatedAt), true)}, horário
          de Brasília.
        </p>
      </footer>
    </article>
  );
}
