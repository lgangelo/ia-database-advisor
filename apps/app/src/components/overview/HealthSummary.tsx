import type { GlobalDashboardInstance } from '@advisor/contracts';
import { timeAgo } from '@/lib/agents';
import { ENGINE_LABELS, formatValue, NO_DATA } from '@/lib/dashboard';
import type { BankState, OrgSummary } from '@/lib/summary';

const MAX_ITEMS = 4;
const MAX_BANKS = 6;

/** Visão geral de quem já está monitorando: situação, o que olhar primeiro e cada banco. */
export function HealthSummary({ summary: s, base }: { summary: OrgSummary; base: string }) {
  return (
    <>
      <section className={`health health-${s.level}`} aria-labelledby="situacao">
        <span className="health-mark" aria-hidden="true">
          {s.level === 'ok' ? '✓' : s.level === 'unknown' ? '?' : '!'}
        </span>
        <div>
          <h2 id="situacao">{s.headline}</h2>
          <p className="muted">{s.detail}</p>
        </div>
      </section>

      {s.items.length > 0 && (
        <section className="panel" aria-labelledby="atencao">
          <h2 id="atencao">O que olhar primeiro</h2>
          <ol className="attention">
            {s.items.slice(0, MAX_ITEMS).map((i) => (
              <li key={i.key} className={`attention-${i.level}`}>
                <div>
                  <strong>{i.title}</strong> <span className="attention-where">em {i.where}</span>
                  <p>{i.meaning}</p>
                  {i.maintenance && <p className="in-maintenance">{i.maintenance}</p>}
                  {i.also && <p className="muted">Também provocou: {i.also.toLowerCase()}.</p>}
                  {(i.technical || i.since) && (
                    <p className="muted">
                      {i.technical}
                      {i.technical && i.since && ' · '}
                      {i.since && <time dateTime={i.since}>{timeAgo(i.since)}</time>}
                    </p>
                  )}
                </div>
                <a className="button-link" href={`${base}${i.href}`}>
                  Entender
                  <span className="visually-hidden">
                    : {i.title} em {i.where}
                  </span>
                </a>
              </li>
            ))}
          </ol>
          {s.items.length > MAX_ITEMS && (
            <p className="muted">
              E mais {s.items.length - MAX_ITEMS}.{' '}
              <a href={`${base}/diagnosticos`}>Ver todos os diagnósticos →</a>
            </p>
          )}
        </section>
      )}

      <ul className="stats overview-stats" aria-label="Resumo">
        <li className="stat">
          <span className="stat-label">Bancos saudáveis</span>
          <span className="stat-value">
            {s.healthy} de {s.banks.length}
          </span>
          <a className="stat-note" href={`${base}/painel`}>
            Abrir o painel →
          </a>
        </li>
        <li className="stat">
          <span className="stat-label">Servidores com sinal</span>
          <span className={`stat-value${s.servers ? '' : ' is-empty'}`}>
            {s.servers ? `${s.servers.online} de ${s.servers.total}` : '—'}
          </span>
          <a className="stat-note" href={`${base}/servidores`}>
            Ver servidores →
          </a>
        </li>
        <li className="stat">
          <span className="stat-label">Problemas novos em 24 horas</span>
          <span className={`stat-value${s.last24h ? '' : ' is-empty'}`}>
            {s.last24h ? s.last24h.detected : '—'}
          </span>
          <a className="stat-note" href={`${base}/diagnosticos`}>
            {s.last24h
              ? `${s.last24h.resolved} ${s.last24h.resolved === 1 ? 'resolvido' : 'resolvidos'} no período →`
              : 'Ver diagnósticos →'}
          </a>
        </li>
      </ul>

      <section aria-labelledby="seus-bancos">
        <div className="overview-head">
          <h2 id="seus-bancos">Seus bancos</h2>
          {s.banks.length > MAX_BANKS && (
            <a href={`${base}/painel`}>Ver os {s.banks.length} bancos →</a>
          )}
        </div>
        <ul className="bank-grid">
          {s.banks.slice(0, MAX_BANKS).map(({ row, state }) => (
            <BankCard key={row.instance.id} row={row} state={state} base={base} />
          ))}
        </ul>
      </section>

      {s.suggestions > 0 && (
        <p className="muted">
          {s.suggestions === 1
            ? 'Há 1 sugestão de melhoria, sem urgência.'
            : `Há ${s.suggestions} sugestões de melhoria, sem urgência.`}{' '}
          <a href={`${base}/diagnosticos`}>Ver →</a>
        </p>
      )}
    </>
  );
}

function BankCard(props: { row: GlobalDashboardInstance; state: BankState; base: string }) {
  const { instance, stats, lastSampleAt } = props.row;
  const max = stats.connectionsUsableMax.current;
  const usage = stats.connectionUsage.current;
  const open = stats.connections.current;
  return (
    <li className="bank-card">
      <div className="bank-head">
        <div>
          <a href={`${props.base}/servidores/bancos/${instance.id}`}>
            <strong>{instance.name}</strong>
          </a>
          <span className="muted">{ENGINE_LABELS[instance.engine]}</span>
        </div>
        <span className={`level level-${props.state.level}`}>{props.state.label}</span>
      </div>
      <dl>
        <div>
          <dt>Em atividade agora</dt>
          <dd>{formatValue(stats.activeSessions.current, 'sessions')}</dd>
        </div>
        <div>
          <dt>Travadas, esperando outra</dt>
          <dd>{formatValue(stats.blockedSessions.current, 'sessions')}</dd>
        </div>
        <div>
          <dt>Conexões em uso</dt>
          <dd>
            {open === null
              ? NO_DATA
              : max
                ? `${formatValue(open, 'connections')} de ${formatValue(max, 'connections')}`
                : formatValue(open, 'connections')}
          </dd>
        </div>
      </dl>
      {usage !== null && (
        <span className="bank-meter" aria-hidden="true">
          <span style={{ width: `${Math.min(100, Math.max(1, Math.round(usage * 100)))}%` }} />
        </span>
      )}
      <p className="muted">
        {lastSampleAt ? (
          <>
            Último dado <time dateTime={lastSampleAt}>{timeAgo(lastSampleAt)}</time>
          </>
        ) : (
          'Nenhum dado nos últimos 15 minutos'
        )}
      </p>
    </li>
  );
}
