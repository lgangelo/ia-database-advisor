import type pg from 'pg';

/**
 * Cobra índice em toda consulta (T-133). O teste entrega `pool` aos serviços; cada SQL distinto que
 * eles executam é guardado e, no fim, `unindexed()` pede o plano de todos com a varredura
 * sequencial desligada. Se ainda assim o PostgreSQL varre a tabela (ou percorre um índice inteiro
 * sem condição), não existe índice para aquele filtro: com poucas linhas ninguém nota, com muitas
 * a tela trava. Com a tabela quase vazia o planejador também percorre um índice parcial minúsculo,
 * mesmo havendo o índice certo; por isso esse caso só conta quando nenhum índice completo começa
 * por uma coluna comparada com `=` no filtro.
 *
 * Não enxerga o que roda dentro de função SQL: para o expurgo, vale o teste das chaves estrangeiras.
 */
export interface PlanWatcher {
  pool: pg.Pool;
  /** Quantas consultas distintas foram vistas (o teste confere que não ficou vazio). */
  seen(): number;
  unindexed(): Promise<string[]>;
}

interface PlanNode {
  'Node Type': string;
  'Relation Name'?: string;
  'Index Cond'?: string;
  Filter?: string;
  Plans?: PlanNode[];
}

/** Primeira coluna de cada índice completo (não parcial), por tabela. */
type LeadingColumns = Map<string, string[]>;

async function leadingColumns(client: pg.PoolClient): Promise<LeadingColumns> {
  const { rows } = await client.query<{ tab: string; col: string }>(
    `SELECT c.relname::text AS tab, a.attname::text AS col
       FROM pg_index i
       JOIN pg_class c ON c.oid = i.indrelid
       JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = i.indkey[0]
      WHERE i.indpred IS NULL AND c.relnamespace = 'advisor'::regnamespace`,
  );
  const out: LeadingColumns = new Map();
  for (const r of rows) out.set(r.tab, [...(out.get(r.tab) ?? []), r.col]);
  return out;
}

function fullScans(node: PlanNode, leading: LeadingColumns): string[] {
  const type = node['Node Type'];
  const table = node['Relation Name'];
  const couldSeek = () =>
    (leading.get(table!) ?? []).some((col) => new RegExp(`\\b${col} = `).test(node.Filter ?? ''));
  const full =
    table !== undefined &&
    (type === 'Seq Scan' || (type.startsWith('Index') && !node['Index Cond'] && !couldSeek()));
  return [
    ...(full ? [`${table} (${type})`] : []),
    ...(node.Plans ?? []).flatMap((p) => fullScans(p, leading)),
  ];
}

export function watchPlans(pool: pg.Pool): PlanWatcher {
  const queries = new Map<string, unknown[]>();

  const record = (args: unknown[]): void => {
    const [q, params] = args as [string | { text: string; values?: unknown[] }, unknown[]?];
    const text = typeof q === 'string' ? q : q.text;
    if (!/^\s*(SELECT|UPDATE|DELETE|WITH)\b/i.test(text)) return;
    const values = params ?? (typeof q === 'string' ? undefined : q.values) ?? [];
    if (!queries.has(text)) queries.set(text, values);
  };

  /** Repassa tudo ao objeto real; só `query` é anotada (e `connect` devolve um cliente igual). */
  const watch = <T extends object>(target: T): T =>
    new Proxy(target, {
      get(obj, prop) {
        const value: unknown = Reflect.get(obj, prop, obj);
        if (typeof value !== 'function') return value;
        if (prop === 'query') {
          return (...args: unknown[]) => {
            record(args);
            return value.apply(obj, args);
          };
        }
        if (prop === 'connect') {
          return async (...args: unknown[]) => watch((await value.apply(obj, args)) as object);
        }
        return value.bind(obj);
      },
    });

  return {
    pool: watch(pool),
    seen: () => queries.size,
    async unindexed() {
      const problems: string[] = [];
      const client = await pool.connect();
      try {
        const leading = await leadingColumns(client);
        for (const [text, values] of queries) {
          await client.query('BEGIN');
          try {
            await client.query('SET LOCAL enable_seqscan = off');
            const { rows } = await client.query<{ 'QUERY PLAN': [{ Plan: PlanNode }] }>(
              `EXPLAIN (FORMAT JSON) ${text}`,
              values,
            );
            const scans = fullScans(rows[0]!['QUERY PLAN'][0].Plan, leading);
            if (scans.length) {
              problems.push(`${scans.join(', ')}: ${text.replace(/\s+/g, ' ').trim()}`);
            }
          } finally {
            await client.query('ROLLBACK');
          }
        }
      } finally {
        client.release();
      }
      return problems;
    },
  };
}
