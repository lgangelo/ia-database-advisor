import { useCallback, useMemo, useSyncExternalStore } from 'react';

/**
 * Listas com muitos bancos e servidores (T-153): busca, filtro, ordem e páginas. O que a pessoa
 * escolheu fica na URL, para o link e o botão voltar trazerem a mesma lista.
 */

/** Sem acento e em minúsculas: "producao" encontra "Produção". */
export const plainText = (s: string): string =>
  s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().trim();

/** Todas as palavras digitadas precisam aparecer, em qualquer campo e em qualquer ordem. */
export function matches(query: string, fields: readonly (string | null | undefined)[]): boolean {
  const text = plainText(fields.filter(Boolean).join(' '));
  return plainText(query)
    .split(/\s+/)
    .every((w) => text.includes(w));
}

export interface PageOf<T> {
  items: T[];
  page: number;
  pages: number;
}

/** Página fora do intervalo (link antigo, filtro que encolheu a lista) cai na mais próxima. */
export function pageOf<T>(items: readonly T[], page: number, size: number): PageOf<T> {
  const pages = Math.max(1, Math.ceil(items.length / size));
  const p = Math.min(Math.max(1, Math.trunc(page) || 1), pages);
  return { items: items.slice((p - 1) * size, p * size), page: p, pages };
}

export const byName = (a: string, b: string): number =>
  a.localeCompare(b, 'pt-BR', { numeric: true, sensitivity: 'base' });

export interface ListOption<T> {
  key: string;
  label: string;
  test: (item: T) => boolean;
}

export interface ListSpec<T> {
  /** Começo dos parâmetros na URL, para duas listas na mesma tela não se misturarem. */
  prefix: string;
  size: number;
  id: (item: T) => string;
  name: (item: T) => string;
  /** Textos em que a busca procura. */
  fields: (item: T) => readonly (string | null | undefined)[];
  /** Situações do filtro; a primeira opção, "Todos", é da tela. */
  states: readonly ListOption<T>[];
  /** Ordens; a primeira é o padrão. Empate sai pelo nome. */
  sorts: readonly { key: string; label: string; compare: (a: T, b: T) => number }[];
}

export interface ListChoice {
  query: string;
  state: string;
  sort: string;
  page: number;
}

export function arrange<T>(
  items: readonly T[],
  spec: ListSpec<T>,
  choice: ListChoice,
  /** Item recém-criado: fica no topo, mesmo fora do filtro. */
  pinned: string | null = null,
): PageOf<T> & { found: number } {
  const state = spec.states.find((s) => s.key === choice.state);
  const sort = spec.sorts.find((s) => s.key === choice.sort) ?? spec.sorts[0]!;
  const isPinned = (i: T) => pinned !== null && spec.id(i) === pinned;
  const found = items.filter(
    (i) => isPinned(i) || ((!state || state.test(i)) && matches(choice.query, spec.fields(i))),
  );
  found.sort(
    (a, b) =>
      Number(isPinned(b)) - Number(isPinned(a)) ||
      sort.compare(a, b) ||
      byName(spec.name(a), spec.name(b)) ||
      spec.id(a).localeCompare(spec.id(b)),
  );
  return { ...pageOf(found, choice.page, spec.size), found: found.length };
}

const EVENT = 'advisor:filters';
function subscribe(cb: () => void) {
  window.addEventListener('popstate', cb);
  window.addEventListener(EVENT, cb);
  return () => {
    window.removeEventListener('popstate', cb);
    window.removeEventListener(EVENT, cb);
  };
}

/** Parâmetros da URL atual; gravar não recarrega nem cria passo no botão voltar. */
export function useUrlParams(): [
  URLSearchParams,
  (changes: Record<string, string | null>) => void,
] {
  const search = useSyncExternalStore(
    subscribe,
    () => window.location.search,
    () => '',
  );
  const params = useMemo(() => new URLSearchParams(search), [search]);
  const update = useCallback((changes: Record<string, string | null>) => {
    const q = new URLSearchParams(window.location.search);
    for (const [k, v] of Object.entries(changes)) {
      if (v) q.set(k, v);
      else q.delete(k);
    }
    const s = q.toString();
    window.history.replaceState(
      window.history.state,
      '',
      `${window.location.pathname}${s ? `?${s}` : ''}${window.location.hash}`,
    );
    window.dispatchEvent(new Event(EVENT));
  }, []);
  return [params, update];
}

/** Lista curta não precisa de controles. */
export const TOOLS_FROM = 9;

export function useFleetList<T>(
  items: readonly T[],
  spec: ListSpec<T>,
  pinned: string | null = null,
) {
  const [params, update] = useUrlParams();
  const key = (k: string) => `${spec.prefix}${k}`;
  const choice: ListChoice = {
    query: params.get(key('busca')) ?? '',
    state: params.get(key('situacao')) ?? '',
    sort: params.get(key('ordem')) ?? '',
    page: Number(params.get(key('pagina')) ?? 1),
  };
  const filtered = choice.query.trim() !== '' || choice.state !== '';
  const view = arrange(items, spec, choice, pinned);
  return {
    ...view,
    total: items.length,
    choice,
    filtered,
    tools: items.length >= TOOLS_FROM || filtered,
    /** Mudar o que se vê volta à primeira página. */
    set: (c: { query?: string; state?: string; sort?: string }) =>
      update({
        ...(c.query !== undefined && { [key('busca')]: c.query }),
        ...(c.state !== undefined && { [key('situacao')]: c.state }),
        ...(c.sort !== undefined && {
          [key('ordem')]: c.sort === spec.sorts[0]!.key ? null : c.sort,
        }),
        [key('pagina')]: null,
      }),
    clear: () => update({ [key('busca')]: null, [key('situacao')]: null, [key('pagina')]: null }),
    goTo: (p: number) => update({ [key('pagina')]: p > 1 ? String(p) : null }),
  };
}
export type FleetList<T> = ReturnType<typeof useFleetList<T>>;
