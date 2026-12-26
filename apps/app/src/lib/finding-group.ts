import type { FindingSummary } from '@advisor/contracts';
import { plainFinding } from '@advisor/contracts/dist/plain-findings';

/**
 * O mesmo problema em vários bancos de uma instância (backup atrasado em 13, por exemplo) vira uma
 * linha só, com os nomes. Cada caso continua sendo um problema próprio, com página e situação.
 */

/** Regras em que o assunto do problema é um nome que a pessoa reconhece (banco, rotina, disco). */
const NAMED = new Set([
  'DB-005',
  'DB-008',
  'DB-009',
  'DB-012',
  'DB-013',
  'DB-014',
  'DB-016',
  'DB-017',
  'DB-018',
]);
const UNUSED_INDEXES = ':indices-sem-uso';
const NAMES_SHOWN = 3;

/** Nome de quem tem o problema; null quando é a instância toda ou um nome interno. */
export function caseName(f: Pick<FindingSummary, 'ruleId' | 'subject'>): string | null {
  if (!NAMED.has(f.ruleId) || !f.subject) return null;
  return f.subject.endsWith(UNUSED_INDEXES)
    ? f.subject.slice(0, -UNUSED_INDEXES.length)
    : f.subject;
}

export interface FindingGroup {
  key: string;
  /** Na ordem recebida: o primeiro é o mais grave quando a lista vem da API. */
  items: FindingSummary[];
  first: FindingSummary;
  /** "Backup atrasado ou ausente: vendas" ou "Backup atrasado ou ausente (13 casos)". */
  title: string;
  /** "vendas, estoque, rh e mais 10"; null com um caso só ou sem nomes. */
  names: string | null;
  /** Caminho a partir da organização. */
  href: string;
}

export function groupFindings(findings: readonly FindingSummary[]): FindingGroup[] {
  const groups = new Map<string, FindingSummary[]>();
  for (const f of findings) {
    const key = [f.server?.agentId ?? f.instanceId, f.ruleId, plainFinding(f).title].join('|');
    const list = groups.get(key);
    if (list) list.push(f);
    else groups.set(key, [f]);
  }
  return [...groups.values()].map((items) => {
    const first = items[0]!;
    const { title } = plainFinding(first);
    const name = caseName(first);
    if (items.length === 1) {
      return {
        key: first.id,
        items,
        first,
        title: name ? `${title}: ${name}` : title,
        names: null,
        href: `/diagnosticos/${first.id}`,
      };
    }
    const names = items.flatMap((f) => caseName(f) ?? []);
    const rest = names.length - NAMES_SHOWN;
    return {
      key: first.id,
      items,
      first,
      title: `${title} (${items.length} casos)`,
      names: !names.length
        ? null
        : rest > 0
          ? `${names.slice(0, NAMES_SHOWN).join(', ')} e mais ${rest}`
          : names.join(', '),
      href: `/diagnosticos?banco=${encodeURIComponent(first.instanceId)}`,
    };
  });
}
