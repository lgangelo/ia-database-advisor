import type { Page } from '@advisor/contracts';
import { api } from './api';

/** Teto de segurança: 5 mil itens. Mais que isso pede busca no servidor, não lista inteira. */
const MAX_PAGES = 50;

/** Lista inteira de uma rota paginada por cursor (membros), sem parar na primeira página. */
export async function allPages<T>(
  path: string,
  get: (p: string) => Promise<Page<T>> = (p) => api.get<Page<T>>(p),
): Promise<T[]> {
  const items: T[] = [];
  let cursor: string | null = null;
  for (let i = 0; i < MAX_PAGES; i++) {
    const q: string = cursor ? `&cursor=${encodeURIComponent(cursor)}` : '';
    const page: Page<T> = await get(`${path}?limit=100${q}`);
    items.push(...page.items);
    cursor = page.nextCursor;
    if (!cursor) return items;
  }
  return items;
}
