'use client';

import type { AgentSummary, FindingSummary, FindingsCounts } from '@advisor/contracts';
import { useCallback, useEffect, useState } from 'react';
import { useWorkspace } from '@/components/AppShell';
import { Notice } from '@/components/ui';
import { timeAgo } from '@/lib/agents';
import { api, ApiError, errorMessage } from '@/lib/api';
import { useNewestOnly } from '@/lib/latest';
import { DIMENSION_LABELS, SEVERITY_LABELS, SEVERITY_ORDER, STATUS_LABELS } from '@/lib/findings';
import { plainFinding, whereOf } from '@/lib/summary';

type State = 'open' | 'resolved' | 'all';
const STATES: { key: State; label: string }[] = [
  { key: 'open', label: 'Abertos' },
  { key: 'resolved', label: 'Resolvidos' },
  { key: 'all', label: 'Todos' },
];
/** A avaliação roda a cada minuto no servidor; a lista acompanha sem recarregar a página. */
const POLL_MS = 30_000;

/**
 * Diagnósticos (Sprint 6): achados que o rule engine gravou a partir da telemetria real dos
 * agentes. Sem agente ou sem achado, a tela diz exatamente isso, sem números inventados.
 */
export function Diagnostics() {
  const ws = useWorkspace();
  const orgId = ws.org?.id ?? '';
  const base = `/orgs/${encodeURIComponent(orgId)}`;
  const [state, setState] = useState<State>('open');
  const [items, setItems] = useState<FindingSummary[] | null>(null);
  const [total, setTotal] = useState(0);
  const [counts, setCounts] = useState<FindingsCounts | null>(null);
  const [agents, setAgents] = useState<AgentSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  const newest = useNewestOnly();
  const load = useCallback(async () => {
    if (!orgId) return;
    const isNewest = newest(state);
    try {
      const [list, c, a] = await Promise.all([
        api.get<{ items: FindingSummary[]; total: number }>(
          `${base}/findings?state=${state}&limit=100`,
        ),
        api.get<FindingsCounts>(`${base}/findings/counts`),
        api.get<{ items: AgentSummary[] }>(`${base}/agents`),
      ]);
      if (!isNewest()) return;
      setItems(list.items);
      setTotal(list.total);
      setCounts(c);
      setAgents(a.items.filter((x) => x.status !== 'revoked'));
      setError(null);
    } catch (err) {
      if (!isNewest()) return;
      setError(
        err instanceof ApiError && err.status === 404
          ? 'Organização não encontrada.'
          : errorMessage(err),
      );
    }
  }, [base, newest, orgId, state]);

  useEffect(() => {
    void load();
    const t = window.setInterval(() => void load(), POLL_MS);
    return () => window.clearInterval(t);
  }, [load]);

  if (error && items === null) return <Notice kind="error">{error}</Notice>;
  if (items === null || agents === null) return <p className="loading">Carregando…</p>;
  const connected = agents.some((a) => a.lastHeartbeatAt !== null);

  return (
    <>
      <div className="page-head">
        <div>
          <p className="eyebrow">{ws.org?.name}</p>
          <h1>Diagnósticos</h1>
          <p className="muted">
            Problemas detectados nos seus bancos a partir das métricas que os agentes enviam. Cada
            achado traz as evidências que o geraram e só é resolvido quando uma nova avaliação
            mostra que o problema passou.
          </p>
        </div>
      </div>
      {error && <Notice kind="error">{error}</Notice>}

      {counts && counts.open > 0 && (
        <ul className="severity-summary" aria-label="Achados abertos por severidade">
          {SEVERITY_ORDER.filter((s) => counts.bySeverity[s] > 0).map((s) => (
            <li key={s}>
              <span className={`severity severity-${s.toLowerCase()}`}>{SEVERITY_LABELS[s]}</span>{' '}
              {counts.bySeverity[s]}
            </li>
          ))}
        </ul>
      )}

      <div className="segmented" role="tablist" aria-label="Filtrar achados">
        {STATES.map((s) => (
          <button
            key={s.key}
            type="button"
            role="tab"
            aria-selected={state === s.key}
            className={state === s.key ? 'is-active' : 'secondary'}
            onClick={() => {
              setItems(null);
              setState(s.key);
            }}
          >
            {s.label}
          </button>
        ))}
      </div>

      <section className="panel panel-flush" aria-label="Lista de achados">
        {items.length === 0 ? (
          <EmptyState
            state={state}
            hasAgents={agents.length > 0}
            connected={connected}
            base={base}
          />
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th scope="col">Severidade</th>
                  <th scope="col">Achado</th>
                  <th scope="col">Situação</th>
                  <th scope="col">Última detecção</th>
                </tr>
              </thead>
              <tbody>
                {items.map((f) => (
                  <tr key={f.id}>
                    <td>
                      <span className={`severity severity-${f.severity.toLowerCase()}`}>
                        {SEVERITY_LABELS[f.severity]}
                      </span>
                    </td>
                    <td>
                      <a href={`${base}/diagnosticos/${f.id}`}>
                        <strong>{plainFinding(f).title}</strong>
                      </a>
                      <br />
                      <span className="muted">
                        {whereOf(f)} · {DIMENSION_LABELS[f.dimension]} · {f.ruleId} {f.title}
                      </span>
                    </td>
                    <td>
                      {STATUS_LABELS[f.status]}
                      {f.occurrences > 1 && (
                        <>
                          <br />
                          <span className="muted">{f.occurrences} avaliações seguidas</span>
                        </>
                      )}
                    </td>
                    <td>
                      <time dateTime={f.resolvedAt ?? f.lastSeenAt}>
                        {timeAgo(f.resolvedAt ?? f.lastSeenAt)}
                      </time>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            {total > items.length && (
              <p className="muted empty">
                Mostrando {items.length} de {total} achados.
              </p>
            )}
          </div>
        )}
      </section>
    </>
  );
}

function EmptyState(props: { state: State; hasAgents: boolean; connected: boolean; base: string }) {
  if (!props.hasAgents) {
    return (
      <p className="muted empty">
        Nenhum servidor cadastrado ainda. Os diagnósticos começam quando um agente estiver instalado
        e enviando métricas. <a href={`${props.base}/servidores`}>Cadastrar servidor →</a>
      </p>
    );
  }
  if (!props.connected) {
    return (
      <p className="muted empty">
        Nenhum agente se conectou ainda, então ainda não há dados para avaliar.{' '}
        <a href={`${props.base}/servidores`}>Ver servidores →</a>
      </p>
    );
  }
  if (props.state === 'resolved') {
    return <p className="muted empty">Nenhum achado resolvido até agora.</p>;
  }
  return (
    <p className="muted empty">
      Nenhum problema detectado pelas regras atuais nos bancos monitorados. As regras avaliam a
      telemetria a cada minuto; os limites ainda são provisórios e podem mudar.
    </p>
  );
}
