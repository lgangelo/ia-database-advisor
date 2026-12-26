'use client';

import type {
  AgentSummary,
  DatabaseInstance,
  FindingsCounts,
  FindingSeverity,
} from '@advisor/contracts';
import { useCallback, useEffect, useState } from 'react';
import { useWorkspace } from '@/components/AppShell';
import { BankPicker } from '@/components/BankPicker';
import { Pager } from '@/components/FleetTools';
import { Notice } from '@/components/ui';
import { timeAgo } from '@/lib/agents';
import { api, ApiError, errorMessage } from '@/lib/api';
import { useNewestOnly } from '@/lib/latest';
import { useUrlParams } from '@/lib/fleet';
import {
  DIMENSION_LABELS,
  FINDINGS_PAGE,
  findingsFilter,
  findingsQuery,
  type FindingsState as State,
  SEVERITY_LABELS,
  SEVERITY_ORDER,
  STATUS_LABELS,
} from '@/lib/findings';
import { maintenanceText } from '@/lib/maintenance';
import { caseName } from '@/lib/finding-group';
import { type FindingsList, plainFinding, whereOf } from '@/lib/summary';

const STATES: { key: State; label: string; param: string | null }[] = [
  { key: 'open', label: 'Abertos', param: null },
  { key: 'resolved', label: 'Resolvidos', param: 'resolvidos' },
  { key: 'all', label: 'Todos', param: 'todos' },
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
  // O filtro fica na URL: voltar de um problema traz a mesma lista (T-153).
  const [params, setParams] = useUrlParams();
  const filter = findingsFilter(params);
  const { state } = filter;
  const query = findingsQuery(filter);
  /** Lista e o filtro que a trouxe: resultado de outro filtro não aparece como se fosse deste. */
  const [loaded, setLoaded] = useState<{ query: string; list: FindingsList } | null>(null);
  const [banks, setBanks] = useState<DatabaseInstance[]>([]);
  const [counts, setCounts] = useState<FindingsCounts | null>(null);
  const [agents, setAgents] = useState<AgentSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  const newest = useNewestOnly();
  const load = useCallback(async () => {
    if (!orgId) return;
    const isNewest = newest(query);
    try {
      const [list, c, a] = await Promise.all([
        api.get<FindingsList>(`${base}/findings?${query}`),
        api.get<FindingsCounts>(`${base}/findings/counts`),
        api.get<{ items: AgentSummary[] }>(`${base}/agents`),
      ]);
      if (!isNewest()) return;
      setLoaded({ query, list });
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
  }, [base, newest, orgId, query]);

  useEffect(() => {
    void load();
    const t = window.setInterval(() => void load(), POLL_MS);
    return () => window.clearInterval(t);
  }, [load]);

  // Só alimenta o filtro: se falhar, a lista de problemas continua.
  useEffect(() => {
    if (!orgId) return;
    api.get<{ items: DatabaseInstance[] }>(`${base}/instances`).then(
      (r) => setBanks(r.items),
      () => undefined,
    );
  }, [base, orgId]);

  if (error && loaded === null) return <Notice kind="error">{error}</Notice>;
  if (loaded === null || agents === null) return <p className="loading">Carregando…</p>;
  const list = loaded.query === query ? loaded.list : null;
  const pages = list ? Math.max(1, Math.ceil(list.total / FINDINGS_PAGE)) : 1;
  const filtered = filter.severity !== null || filter.instanceId !== null;
  const clear = () => setParams({ gravidade: null, banco: null, pagina: null });
  const connected = agents.some((a) => a.lastHeartbeatAt !== null);

  return (
    <>
      <div className="page-head">
        <div>
          <p className="eyebrow">{ws.org?.name}</p>
          <h1>Diagnósticos</h1>
          <p className="muted">
            Problemas encontrados nos seus bancos a partir das métricas que os agentes enviam. Cada
            um traz as medidas que o comprovam (evidências) e só é resolvido quando uma nova
            verificação mostra que passou.
          </p>
        </div>
      </div>
      {error && <Notice kind="error">{error}</Notice>}

      {counts && counts.open > 0 && (
        <ul className="severity-summary" aria-label="Problemas abertos por gravidade">
          {SEVERITY_ORDER.filter((s) => counts.bySeverity[s] > 0).map((s) => (
            <li key={s}>
              <span className={`severity severity-${s.toLowerCase()}`}>{SEVERITY_LABELS[s]}</span>{' '}
              {counts.bySeverity[s]}
            </li>
          ))}
        </ul>
      )}

      <div className="segmented" role="tablist" aria-label="Filtrar problemas">
        {STATES.map((s) => (
          <button
            key={s.key}
            type="button"
            role="tab"
            aria-selected={state === s.key}
            className={state === s.key ? 'is-active' : 'secondary'}
            onClick={() => setParams({ situacao: s.param, pagina: null })}
          >
            {s.label}
          </button>
        ))}
      </div>

      <div className="filter-bar" role="group" aria-label="Filtros dos problemas">
        <div className="field">
          <label htmlFor="filtro-gravidade">Gravidade</label>
          <select
            id="filtro-gravidade"
            value={filter.severity ?? ''}
            onChange={(e) =>
              setParams({
                gravidade: (e.target.value as FindingSeverity).toLowerCase() || null,
                pagina: null,
              })
            }
          >
            <option value="">Todas</option>
            {SEVERITY_ORDER.map((s) => (
              <option key={s} value={s}>
                {SEVERITY_LABELS[s]}
              </option>
            ))}
          </select>
        </div>
        {(banks.length > 1 || filter.instanceId) && (
          <div className="field">
            <label htmlFor="filtro-banco">Banco</label>
            <BankPicker
              id="filtro-banco"
              options={banks}
              value={filter.instanceId}
              none="Todos"
              onChange={(id) => setParams({ banco: id, pagina: null })}
            />
          </div>
        )}
        {list && (
          <p className="muted fleet-count" role="status">
            {list.total === 1 ? '1 problema' : `${list.total} problemas`}
          </p>
        )}
      </div>

      <section className="panel panel-flush" aria-label="Lista de problemas">
        {!list ? (
          <p className="loading">Carregando…</p>
        ) : list.items.length === 0 && (filtered || filter.page > 1) ? (
          <p className="muted empty">
            Nenhum problema com esses filtros.{' '}
            <button type="button" className="text-link" onClick={clear}>
              Limpar filtros
            </button>
          </p>
        ) : list.items.length === 0 ? (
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
                  <th scope="col">Gravidade</th>
                  <th scope="col">Problema</th>
                  <th scope="col">Situação</th>
                  <th scope="col">Última detecção</th>
                </tr>
              </thead>
              <tbody>
                {list.items.map((f) => (
                  <tr key={f.id}>
                    <td>
                      <span className={`severity severity-${f.severity.toLowerCase()}`}>
                        {SEVERITY_LABELS[f.severity]}
                      </span>
                    </td>
                    <td data-label="Problema">
                      <a href={`${base}/diagnosticos/${f.id}`}>
                        <strong>
                          {plainFinding(f).title}
                          {caseName(f) && `: ${caseName(f)}`}
                        </strong>
                      </a>
                      <br />
                      <span className="muted">
                        {whereOf(f)} · {DIMENSION_LABELS[f.dimension]} · {f.ruleId} {f.title}
                      </span>
                    </td>
                    <td data-label="Situação">
                      {STATUS_LABELS[f.status]}
                      {f.maintenanceUntil && (
                        <>
                          <br />
                          <span className="in-maintenance">{maintenanceText(f)}</span>
                        </>
                      )}
                      {f.occurrences > 1 && (
                        <>
                          <br />
                          <span className="muted">{f.occurrences} verificações seguidas</span>
                        </>
                      )}
                    </td>
                    <td data-label="Última detecção">
                      <time dateTime={f.resolvedAt ?? f.lastSeenAt}>
                        {timeAgo(f.resolvedAt ?? f.lastSeenAt)}
                      </time>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
      <Pager
        page={filter.page}
        pages={pages}
        goTo={(p) => setParams({ pagina: p > 1 ? String(p) : null })}
        label="Páginas de problemas"
      />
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
    return <p className="muted empty">Nenhum problema resolvido até agora.</p>;
  }
  return (
    <p className="muted empty">
      Nenhum problema detectado pelas regras atuais nos bancos monitorados. As regras verificam os
      dados a cada minuto; os limites ainda são provisórios e podem mudar.
    </p>
  );
}
