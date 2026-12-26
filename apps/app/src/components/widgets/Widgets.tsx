import {
  type DashboardSeries,
  type DashboardStat,
  type FindingSummary,
  plainFinding,
} from '@advisor/contracts';
import { type ReactNode, useId } from 'react';
import { caseName, groupFindings } from '@/lib/finding-group';
import { timeAgo } from '@/lib/agents';
import {
  formatValue,
  NO_DATA,
  sparklineArea,
  sparklinePaths,
  topNRows,
  trendOf,
} from '@/lib/dashboard';
import { SEVERITY_LABELS } from '@/lib/findings';

/** Moldura comum dos widgets (E10-06): título, conteúdo e nota de rodapé opcional. */
export function Widget(props: {
  title: string;
  children: ReactNode;
  note?: ReactNode;
  wide?: boolean;
  /** Valor de agora, em destaque ao lado do título. */
  value?: string | undefined;
  id?: string;
}) {
  const auto = useId();
  const titleId = props.id ? `${props.id}-titulo` : auto;
  return (
    <section
      className={`panel widget${props.wide ? ' widget-wide' : ''}`}
      aria-labelledby={titleId}
      id={props.id}
    >
      <h2 className="widget-title" id={titleId}>
        {props.title}
      </h2>
      {props.value && <p className="widget-value">{props.value}</p>}
      {props.children}
      {props.note && <p className="muted widget-note">{props.note}</p>}
    </section>
  );
}

const isOld = (iso: string) => Date.now() - Date.parse(iso) > 5 * 60_000;

/** Anel de 0 a 100%: decorativo, o número está ao lado. */
function Ring({ value }: { value: number }) {
  const part = Math.min(1, Math.max(0, value)) * 100;
  return (
    <svg className="ring" viewBox="0 0 36 36" aria-hidden="true">
      <circle cx="18" cy="18" r="15" pathLength="100" />
      {part > 0 && (
        <circle
          className="ring-part"
          cx="18"
          cy="18"
          r="15"
          pathLength="100"
          strokeDasharray={`${part} 100`}
        />
      )}
    </svg>
  );
}

/** Número com tendência. Sem amostra: "sem dado", nunca zero. */
export function StatWidget(props: {
  title: string;
  stat: DashboardStat;
  detail?: ReactNode;
  /** Caminho do número no período: minigráfico decorativo, sem eixo. */
  trail?: DashboardSeries | undefined;
  /** Subir é melhora (acerto de cache): a cor acompanha. */
  higherIsBetter?: boolean;
}) {
  const trend = trendOf(props.stat);
  const empty = props.stat.current === null;
  const trail = !empty && props.trail ? sparklinePaths(props.trail) : [];
  return (
    <Widget title={props.title}>
      <div className="stat-line">
        <p className={`stat-value${empty ? ' is-empty' : ''}`}>
          {formatValue(props.stat.current, props.stat.unit)}
        </p>
        {props.stat.unit === 'ratio' && props.stat.current !== null && (
          <Ring value={props.stat.current} />
        )}
      </div>
      {trail.length > 0 && (
        <svg
          className="sparkline"
          viewBox="0 0 100 24"
          preserveAspectRatio="none"
          aria-hidden="true"
        >
          {trail.map((d) => (
            <g key={d}>
              <path className="sparkline-area" d={sparklineArea(d)} />
              <path d={d} />
            </g>
          ))}
        </svg>
      )}
      {trend && (
        <p
          className={`stat-trend trend-${trend.direction}${props.higherIsBetter ? ' is-inverted' : ''}`}
        >
          <span aria-hidden="true">
            {trend.direction === 'up' ? '▲' : trend.direction === 'down' ? '▼' : '■'}
          </span>{' '}
          {trend.text}
        </p>
      )}
      {props.detail && <p className="muted stat-detail">{props.detail}</p>}
      {/* A página já diz a hora da última coleta; aqui só quando este número ficou para trás. */}
      {!empty && props.stat.lastSampleAt && isOld(props.stat.lastSampleAt) && (
        <p className="muted stat-detail">
          Último dado{' '}
          <time dateTime={props.stat.lastSampleAt}>{timeAgo(props.stat.lastSampleAt)}</time>
        </p>
      )}
    </Widget>
  );
}

/** Top N em barras horizontais de HTML (legível por leitor de tela, sem canvas). */
export function TopNWidget(props: {
  title: string;
  items: readonly { label: string; value: number }[];
  format: (v: number) => string;
  empty: string;
  note?: ReactNode;
  /** Valor da barra cheia (1 para porcentagem). Sem ele, a maior linha enche a barra. */
  max?: number;
}) {
  const rows = topNRows(props.items, props.max);
  return (
    <Widget title={props.title} note={props.note}>
      {rows.length === 0 ? (
        <p className="muted empty">{props.empty}</p>
      ) : (
        <ol className="topn">
          {rows.map((r) => (
            <li key={r.label}>
              <span className="topn-label">{r.label}</span>
              <span className="topn-bar" aria-hidden="true">
                <span style={{ width: `${Math.max(2, Math.round(r.share * 100))}%` }} />
              </span>
              <span className="topn-value">{props.format(r.value)}</span>
            </li>
          ))}
        </ol>
      )}
    </Widget>
  );
}

/** Lista de achados abertos do banco, com link para o detalhe. */
export function FindingsListWidget(props: {
  items: readonly FindingSummary[] | null;
  base: string;
  error?: string | null;
}) {
  return (
    <Widget
      title="Problemas abertos"
      wide
      note={<a href={`${props.base}/diagnosticos`}>Ver todos os diagnósticos →</a>}
    >
      {props.error ? (
        <p className="muted empty">{props.error}</p>
      ) : props.items === null ? (
        <p className="loading">Carregando…</p>
      ) : props.items.length === 0 ? (
        <p className="muted empty">
          Nenhum problema aberto neste banco. As regras verificam os dados a cada minuto.
        </p>
      ) : (
        <ul className="finding-list">
          {groupFindings(props.items).map(({ first: f, ...g }) => (
            <li key={g.key}>
              <span className={`severity severity-${f.severity.toLowerCase()}`}>
                {SEVERITY_LABELS[f.severity]}
              </span>{' '}
              {g.items.length === 1 ? (
                <a href={`${props.base}${g.href}`}>{g.title}</a>
              ) : (
                <strong>{g.title}</strong>
              )}{' '}
              <span className="muted">
                · {f.ruleId} {f.title} ·{' '}
                <time dateTime={f.lastSeenAt}>{timeAgo(f.lastSeenAt)}</time>
              </span>
              {g.items.length > 1 && (
                <details>
                  <summary>{g.names ?? 'Ver cada caso'}</summary>
                  <ul className="case-list">
                    {g.items.map((c) => (
                      <li key={c.id}>
                        <a href={`${props.base}/diagnosticos/${c.id}`}>
                          {caseName(c) ?? plainFinding(c).title}
                        </a>
                      </li>
                    ))}
                  </ul>
                </details>
              )}
            </li>
          ))}
        </ul>
      )}
    </Widget>
  );
}

export { NO_DATA };
