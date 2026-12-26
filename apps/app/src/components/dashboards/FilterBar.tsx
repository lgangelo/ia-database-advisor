'use client';

import type { DashboardFilterOption, DashboardRange } from '@advisor/contracts';
import { useState } from 'react';
import { RANGE_OPTIONS } from '@/lib/dashboard';
import type { DashboardFilters } from '@/lib/filters';
import { ENVIRONMENT_LABELS } from '@/lib/onboarding';

/**
 * Barra de filtros globais (E10-09). Cada mudança vai para a URL; "Copiar link" copia a URL
 * atual, que só abre para membros da organização.
 */
export function FilterBar(props: {
  filters: DashboardFilters;
  onChange: (f: Partial<DashboardFilters>) => void;
  /** Bancos para o seletor; omitido = sem filtro de banco (ex.: página de um banco). */
  instances?: readonly DashboardFilterOption[] | undefined;
  /** Sem filtro de ambiente (ex.: página de um banco). */
  hideEnvironment?: boolean;
  /** Painel de um banco só: lista todos os bancos, sem "Todos" e sem filtro de ambiente. */
  singleBank?: boolean;
  /** Banco em uso quando ninguém escolheu (só com `singleBank`). */
  bankId?: string | null;
  /** Intervalos que fazem sentido neste painel; omitido = todos. */
  ranges?: readonly DashboardRange[] | undefined;
}) {
  const { filters, onChange, instances } = props;
  const [copied, setCopied] = useState(false);
  const visible = instances?.filter(
    (i) => props.singleBank || !filters.environment || i.environment === filters.environment,
  );
  const selected = (props.singleBank ? props.bankId : null) ?? filters.instanceId;
  return (
    <div className="filter-bar" role="group" aria-label="Filtros do painel">
      {visible && (
        <div className="field">
          <label htmlFor="filtro-banco">Banco</label>
          <select
            id="filtro-banco"
            value={selected ?? ''}
            onChange={(e) => onChange({ instanceId: e.target.value || null })}
          >
            {!props.singleBank && <option value="">Todos</option>}
            {props.singleBank && !selected && <option value="">Nenhum banco</option>}
            {selected && !visible.some((i) => i.id === selected) && (
              <option value={selected}>Banco não encontrado</option>
            )}
            {visible.map((i) => (
              <option key={i.id} value={i.id}>
                {i.name} · {ENVIRONMENT_LABELS[i.environment]}
              </option>
            ))}
          </select>
        </div>
      )}
      {!props.hideEnvironment && !props.singleBank && (
        <div className="field">
          <label htmlFor="filtro-ambiente">Ambiente</label>
          <select
            id="filtro-ambiente"
            value={filters.environment ?? ''}
            onChange={(e) =>
              onChange({
                environment: (e.target.value || null) as DashboardFilters['environment'],
                // Banco escolhido de outro ambiente sairia vazio: limpa junto.
                ...(filters.instanceId &&
                e.target.value &&
                instances?.find((i) => i.id === filters.instanceId)?.environment !== e.target.value
                  ? { instanceId: null }
                  : {}),
              })
            }
          >
            <option value="">Todos</option>
            {(Object.keys(ENVIRONMENT_LABELS) as (keyof typeof ENVIRONMENT_LABELS)[]).map((k) => (
              <option key={k} value={k}>
                {ENVIRONMENT_LABELS[k]}
              </option>
            ))}
          </select>
        </div>
      )}
      <div className="field">
        <span className="field-label" id="filtro-intervalo">
          Intervalo
        </span>
        <div className="segmented" role="group" aria-labelledby="filtro-intervalo">
          {RANGE_OPTIONS.filter((r) => !props.ranges || props.ranges.includes(r.key)).map((r) => (
            <button
              key={r.key}
              type="button"
              aria-pressed={filters.range === r.key}
              className={filters.range === r.key ? 'is-active' : 'secondary'}
              onClick={() => onChange({ range: r.key })}
            >
              {r.label}
            </button>
          ))}
        </div>
      </div>
      <div className="field">
        <button
          type="button"
          className="secondary"
          onClick={() => {
            navigator.clipboard.writeText(window.location.href).then(
              () => setCopied(true),
              () => setCopied(false),
            );
          }}
        >
          {copied ? 'Link copiado' : 'Copiar link'}
        </button>
        <span className="muted" role="status">
          {copied ? 'Só abre para membros desta organização.' : ''}
        </span>
      </div>
    </div>
  );
}
