'use client';

import { type FleetList, type ListSpec } from '@/lib/fleet';

/** Busca, situação e ordem de uma lista, com quantos itens sobraram (T-153). */
export function FleetTools<T>(props: {
  list: FleetList<T>;
  spec: ListSpec<T>;
  items: readonly T[];
  /** "bancos", "servidores". */
  noun: string;
  placeholder: string;
}) {
  const { list, spec, noun } = props;
  if (!list.tools) return null;
  const id = (k: string) => `${spec.prefix || 'lista-'}${k}`;
  return (
    <div className="filter-bar fleet-tools" role="search" aria-label={`Procurar ${noun}`}>
      <div className="field fleet-search">
        <label htmlFor={id('busca')}>Buscar</label>
        <input
          id={id('busca')}
          type="search"
          autoComplete="off"
          maxLength={100}
          placeholder={props.placeholder}
          value={list.choice.query}
          onChange={(e) => list.set({ query: e.target.value })}
        />
      </div>
      <div className="field">
        <label htmlFor={id('situacao')}>Situação</label>
        <select
          id={id('situacao')}
          value={spec.states.some((s) => s.key === list.choice.state) ? list.choice.state : ''}
          onChange={(e) => list.set({ state: e.target.value })}
        >
          <option value="">Todas ({props.items.length})</option>
          {spec.states.map((s) => (
            <option key={s.key} value={s.key}>
              {s.label} ({props.items.filter(s.test).length})
            </option>
          ))}
        </select>
      </div>
      <div className="field">
        <label htmlFor={id('ordem')}>Ordenar por</label>
        <select
          id={id('ordem')}
          value={list.choice.sort || spec.sorts[0]!.key}
          onChange={(e) => list.set({ sort: e.target.value })}
        >
          {spec.sorts.map((s) => (
            <option key={s.key} value={s.key}>
              {s.label}
            </option>
          ))}
        </select>
      </div>
      <p className="muted fleet-count" role="status">
        {list.filtered ? `${list.found} de ${list.total} ${noun}` : `${list.total} ${noun}`}
      </p>
    </div>
  );
}

/** Nenhum item no filtro: diz isso e oferece a saída. */
export function FleetEmpty(props: { noun: string; clear: () => void }) {
  return (
    <p className="muted empty">
      Nada encontrado em {props.noun} com essa busca.{' '}
      <button type="button" className="text-link" onClick={props.clear}>
        Limpar busca e filtros
      </button>
    </p>
  );
}

/** Páginas. O botão sem destino continua focável, para o teclado não se perder. */
export function Pager(props: {
  page: number;
  pages: number;
  goTo: (p: number) => void;
  label: string;
}) {
  const { page, pages, goTo } = props;
  if (pages <= 1) return null;
  const step = (to: number, text: string) => {
    const off = to < 1 || to > pages;
    return (
      <button
        type="button"
        className="secondary"
        aria-disabled={off || undefined}
        onClick={() => !off && goTo(to)}
      >
        {text}
      </button>
    );
  };
  return (
    <nav className="pager" aria-label={props.label}>
      {step(page - 1, 'Anterior')}
      <span className="muted" role="status">
        Página {page} de {pages}
      </span>
      {step(page + 1, 'Próxima')}
    </nav>
  );
}
