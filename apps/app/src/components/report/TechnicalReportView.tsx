import type {
  CoverageLevel,
  ReportCollector,
  ReportFinding,
  ReportRange,
  TechnicalReport,
} from '@advisor/contracts';
import { collectorLabel, ENGINE_LABELS, formatBytes, formatDurationMs } from '@/lib/dashboard';
import { ENVIRONMENT_LABELS } from '@/lib/onboarding';
import {
  DIMENSION_LABELS,
  EVIDENCE_ROLE_LABELS,
  SEVERITY_LABELS,
  STATUS_LABELS,
} from '@/lib/findings';
import { readableText, readableValue, valueLabel } from '@/lib/finding-text';

/**
 * Apresentação do laudo técnico (T-114): só formata o objeto montado pela API. Feita para
 * impressão em A4 (report.css); o navegador salva como PDF. Sem estado e sem busca de dados,
 * para ser testada com renderToStaticMarkup e reaproveitada.
 */

export const REPORT_RANGE_LABELS: Record<ReportRange, string> = {
  '24h': 'Últimas 24 horas',
  '7d': 'Últimos 7 dias',
  '30d': 'Últimos 30 dias',
};

const COVERAGE_LABELS: Record<CoverageLevel, string> = {
  none: 'Sem coleta',
  low: 'Baixa: insuficiente para concluir',
  partial: 'Parcial: conclusões com ressalva',
  good: 'Boa',
};

const STATE_LABELS: Record<NonNullable<ReportCollector['state']>, string> = {
  starting: 'iniciando',
  ok: 'ok',
  error: 'com erro',
  disabled: 'desligado',
};

export interface ReportFormat {
  /** Fuso para datas (padrão: o do navegador). Os testes fixam UTC. */
  timeZone?: string;
}

function dateFmt(f: ReportFormat) {
  const fmt = new Intl.DateTimeFormat('pt-BR', {
    dateStyle: 'short',
    timeStyle: 'short',
    timeZone: f.timeZone,
  });
  return (v: string | number | null) => (v === null ? '—' : fmt.format(new Date(v)));
}

const pct = (r: number | null) =>
  r === null ? '—' : `${(r * 100).toLocaleString('pt-BR', { maximumFractionDigits: 1 })}%`;

function FindingItem({ f, date }: { f: ReportFinding; date: ReturnType<typeof dateFmt> }) {
  return (
    <li className={`report-finding sev-${f.severity.toLowerCase()}`}>
      <div className="report-finding-head">
        <span className="report-sev">{SEVERITY_LABELS[f.severity]}</span>
        <strong>{f.title}</strong>
        <span className="report-meta">
          {STATUS_LABELS[f.status]} · {DIMENSION_LABELS[f.dimension]} · regra {f.ruleId} v
          {f.ruleVersion} (conjunto v{f.ruleSetVersion})
        </span>
      </div>
      <p className="report-meta">
        Assunto: {f.subject} · primeira detecção {date(f.firstSeenAt)} · última {date(f.lastSeenAt)}
        {' · '}
        {f.occurrences} {f.occurrences === 1 ? 'ocorrência' : 'ocorrências'}
        {f.resolvedAt && <> · resolvido em {date(f.resolvedAt)}</>}
      </p>
      <p>{readableText(f.summary, date)}</p>
      <p>
        <span className="report-label">Recomendação:</span> {f.recommendation}
      </p>
      {f.evidence.length > 0 && (
        <div className="report-evidence">
          <span className="report-label">
            Evidências{f.evidenceTruncated ? ' (só as mais recentes)' : ''}:
          </span>
          <ul>
            {f.evidence.map((e) => (
              <li key={`${e.ref}-${e.windowEnd}`}>
                <span className="report-meta">
                  {e.ref} · {EVIDENCE_ROLE_LABELS[e.role]} · {date(e.windowStart)} –{' '}
                  {date(e.windowEnd)}
                </span>{' '}
                {readableText(e.description, date)}
                {e.values && Object.keys(e.values).length > 0 && (
                  <span className="report-values">
                    {' '}
                    (
                    {Object.entries(e.values)
                      .map(([k, v]) => `${valueLabel(k)}: ${readableValue(k, v, date)}`)
                      .join('; ')}
                    )
                  </span>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
    </li>
  );
}

function FindingGroup({
  title,
  items,
  total,
  empty,
  date,
}: {
  title: string;
  items: ReportFinding[];
  total: number;
  empty: string;
  date: ReturnType<typeof dateFmt>;
}) {
  return (
    <section className="report-group">
      <h3>
        {title} ({total})
      </h3>
      {items.length === 0 ? (
        <p className="report-meta">{empty}</p>
      ) : (
        <ol className="report-findings">
          {items.map((f) => (
            <FindingItem key={f.id} f={f} date={date} />
          ))}
        </ol>
      )}
      {items.length < total && (
        <p className="report-meta">
          Listados {items.length} de {total}; os demais estão na tela de diagnósticos.
        </p>
      )}
    </section>
  );
}

export function TechnicalReportView({
  report: r,
  format = {},
}: {
  report: TechnicalReport;
  format?: ReportFormat;
}) {
  const date = dateFmt(format);
  const f = r.findings;
  const lateStart = r.period.observedFromMs > r.period.startMs;
  return (
    <article className="report-sheet" aria-label="Laudo técnico">
      <header className="report-header">
        <p className="report-kicker">Laudo técnico · {REPORT_RANGE_LABELS[r.period.range]}</p>
        <h1>{r.instance.name}</h1>
        <dl className="report-id">
          <div>
            <dt>Organização</dt>
            <dd>{r.organizationName}</dd>
          </div>
          <div>
            <dt>Banco</dt>
            <dd>
              {ENGINE_LABELS[r.instance.engine]} · {ENVIRONMENT_LABELS[r.instance.environment]}
            </dd>
          </div>
          <div>
            <dt>Período</dt>
            <dd>
              {date(r.period.startMs)} – {date(r.period.endMs)}
              {lateStart && <> (monitorado desde {date(r.period.observedFromMs)})</>}
            </dd>
          </div>
          <div>
            <dt>Gerado em</dt>
            <dd>
              {date(r.generatedAt)} · laudo v{r.reportVersion} · regras v{r.ruleSetVersion}
            </dd>
          </div>
        </dl>
      </header>

      <section className="report-section">
        <h2>1. Resumo</h2>
        <p className={r.summary.conclusive ? 'report-headline' : 'report-headline is-inconclusive'}>
          {readableText(r.summary.headline, date)}
        </p>
        {!r.summary.conclusive && (
          <p className="report-warning">
            Laudo não conclusivo: a coleta do período não sustenta uma avaliação da saúde do banco.
          </p>
        )}
        {r.summary.points.length > 0 && (
          <ul className="report-points">
            {r.summary.points.map((p) => (
              <li key={p}>{readableText(p, date)}</li>
            ))}
          </ul>
        )}
      </section>

      <section className="report-section">
        <h2>2. Cobertura da coleta</h2>
        <p>
          <span className="report-label">Cobertura:</span> {COVERAGE_LABELS[r.coverage.level]}
          {r.coverage.ratio !== null && <> · {pct(r.coverage.ratio)} do período</>}
          {r.coverage.firstSampleAt && (
            <>
              {' '}
              · primeiro dado {date(r.coverage.firstSampleAt)}, último{' '}
              {date(r.coverage.lastSampleAt)}
            </>
          )}
        </p>
        {r.coverage.collectors.length > 0 ? (
          <table className="report-table">
            <thead>
              <tr>
                <th>Coletor</th>
                <th>Ciclo</th>
                <th className="num">Coletas</th>
                <th className="num">Cobertura</th>
                <th className="num">Lacunas</th>
                <th>Maior lacuna</th>
                <th>Situação</th>
              </tr>
            </thead>
            <tbody>
              {r.coverage.collectors.map((c) => (
                <tr key={c.collector}>
                  <td>{collectorLabel(c.collector)}</td>
                  <td data-label="Ciclo">
                    {c.cycle === 'fast' ? 'rápido' : 'lento'} ({formatDurationMs(c.intervalMs)})
                  </td>
                  <td data-label="Coletas" className="num">
                    {c.samples.toLocaleString('pt-BR')}
                  </td>
                  <td data-label="Cobertura" className="num">
                    {pct(c.coveredRatio)}
                  </td>
                  <td data-label="Lacunas" className="num">
                    {c.gapCount}
                  </td>
                  <td data-label="Maior lacuna">
                    {c.longestGapMs ? formatDurationMs(c.longestGapMs) : '—'}
                  </td>
                  <td data-label="Situação">{c.state ? STATE_LABELS[c.state] : 'não informado'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <p className="report-meta">
            Nenhum coletor informado pelo agente nem com dados no período.
          </p>
        )}
        {r.coverage.gaps.length > 0 && (
          <>
            <h3>
              Lacunas do banco ({r.coverage.gapCount}
              {r.coverage.gapCount > r.coverage.gaps.length
                ? `; as ${r.coverage.gaps.length} maiores`
                : ''}
              )
            </h3>
            <ul className="report-gaps">
              {r.coverage.gaps.map((g) => (
                <li key={g.startMs}>
                  {date(g.startMs)} – {date(g.endMs)} ({formatDurationMs(g.endMs - g.startMs)})
                </li>
              ))}
            </ul>
          </>
        )}
      </section>

      <section className="report-section">
        <h2>3. Disponibilidade</h2>
        {r.availability.upRatio === null ? (
          <p className="report-meta">Nenhuma verificação de disponibilidade no período.</p>
        ) : (
          <p>
            No ar em {pct(r.availability.upRatio)} das{' '}
            {r.availability.samples.toLocaleString('pt-BR')} verificações
            {r.availability.downtimeMs
              ? ` · fora do ar por cerca de ${formatDurationMs(r.availability.downtimeMs)} (última queda em ${date(r.availability.lastDownAt)})`
              : ' · nenhuma queda vista'}
            .
          </p>
        )}
      </section>

      <section className="report-section">
        <h2>4. Problemas</h2>
        <FindingGroup
          title="Em aberto, ainda não reconhecidos"
          items={f.open}
          total={f.totals.open}
          empty="Nenhum problema em aberto."
          date={date}
        />
        <FindingGroup
          title="Em aberto, já reconhecidos"
          items={f.acknowledged}
          total={f.totals.acknowledged}
          empty="Nenhum problema reconhecido."
          date={date}
        />
        {f.totals.suppressed > 0 && (
          <FindingGroup
            title="Silenciados"
            items={f.suppressed}
            total={f.totals.suppressed}
            empty=""
            date={date}
          />
        )}
        <FindingGroup
          title="Resolvidos no período"
          items={f.resolved}
          total={f.totals.resolved}
          empty="Nenhum problema resolvido no período."
          date={date}
        />
      </section>

      <section className="report-section">
        <h2>5. Capacidade e tendência</h2>
        {r.capacity.databases.length > 0 ? (
          <table className="report-table">
            <thead>
              <tr>
                <th>Banco</th>
                <th className="num">Tamanho no fim</th>
                <th className="num">Variação no período</th>
                <th className="num">Por dia</th>
              </tr>
            </thead>
            <tbody>
              {r.capacity.databases.map((d) => (
                <tr key={d.database}>
                  <td>{d.database}</td>
                  <td data-label="Tamanho no fim" className="num">
                    {formatBytes(d.lastBytes)}
                  </td>
                  <td data-label="Variação no período" className="num">
                    {d.growthBytes < 0 ? '−' : '+'}
                    {formatBytes(Math.abs(d.growthBytes))}
                  </td>
                  <td data-label="Por dia" className="num">
                    {d.growthPerDayBytes === null
                      ? 'dados insuficientes'
                      : `${d.growthPerDayBytes < 0 ? '−' : '+'}${formatBytes(Math.abs(d.growthPerDayBytes))}`}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <p className="report-meta">Nenhum dado de tamanho dos bancos no período.</p>
        )}
        {r.capacity.databasesTruncated && (
          <p className="report-meta">Listados os {r.capacity.databases.length} maiores.</p>
        )}
        <p>
          <span className="report-label">Conexões:</span>{' '}
          {r.capacity.connections.peak === null
            ? 'sem dados no período.'
            : `pico de ${r.capacity.connections.peak.toLocaleString('pt-BR')} em ${date(r.capacity.connections.peakAt)}` +
              (r.capacity.connections.usableMax
                ? ` de ${r.capacity.connections.usableMax.toLocaleString('pt-BR')} utilizáveis (${pct(r.capacity.connections.peakUsageRatio)}).`
                : '; limite utilizável não informado.')}
        </p>
        {r.capacity.tablespaces.length > 0 && (
          <table className="report-table">
            <thead>
              <tr>
                <th>Tablespace (contêiner:nome)</th>
                <th className="num">Uso do máximo</th>
                <th>Medido em</th>
              </tr>
            </thead>
            <tbody>
              {r.capacity.tablespaces.map((t) => (
                <tr key={t.subject}>
                  <td>{t.subject}</td>
                  <td data-label="Uso do máximo" className="num">
                    {pct(t.usedRatio)}
                  </td>
                  <td data-label="Medido em">{date(t.at)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>

      <section className="report-section">
        <h2>6. Regras aplicadas</h2>
        <table className="report-table">
          <thead>
            <tr>
              <th>Regra</th>
              <th>Avaliável</th>
              <th>Métricas sem dados recentes</th>
            </tr>
          </thead>
          <tbody>
            {r.rules.map((x) => (
              <tr key={x.id}>
                <td>
                  {x.id} v{x.version} · {x.title}
                </td>
                <td data-label="Avaliável">{x.evaluable ? 'sim' : 'não'}</td>
                <td data-label="Métricas sem dados recentes" className="report-break">
                  {x.missingMetrics.join(', ') || '—'}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>

      <section className="report-section">
        <h2>7. Limitações</h2>
        <ul className="report-limitations">
          {r.limitations.map((l, i) => (
            <li key={`${l.kind}-${l.subject}-${i}`}>{readableText(l.text, date)}</li>
          ))}
        </ul>
      </section>

      <footer className="report-footer">
        Montado automaticamente, por regras fixas e sem IA, a partir dos dados coletados pelo agente
        e dos problemas que as regras encontraram. Esta versão não tem nota de saúde (Health Score).
      </footer>
    </article>
  );
}
