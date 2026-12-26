import { z } from 'zod';
import { AGENT_LIMITS, type DatabaseEngine, uuidSchema } from './common';

/** Tamanho máximo do comando já limpo. O agente corta entre duas peças e termina com ` …`. */
export const MAX_QUERY_TEXT_LENGTH = 4000;
const ELLIPSIS = ' …';

/** Identificador de consulta nos três bancos: `0x…`, inteiro com sinal ou `sql_id`. */
export const QUERY_ID_PATTERN = /^[A-Za-z0-9-]{1,32}$/;

/**
 * Texto das consultas de um banco (D-25, T-178). `consentId` tem de ser o consentimento em vigor.
 * `text: null` = o agente não garantiu a limpeza e mandou só o identificador. O contrato confere só
 * a forma; se sobrou valor, quem recusa é a ingestão, texto por texto (`queryTextProblem`).
 */
export const queryTextSetSchema = z.strictObject({
  instanceRef: uuidSchema,
  consentId: uuidSchema,
  texts: z
    .array(
      z.strictObject({
        database: z.string().min(1).max(256),
        queryId: z.string().regex(QUERY_ID_PATTERN),
        text: z.string().min(1).max(MAX_QUERY_TEXT_LENGTH).nullable(),
      }),
    )
    .min(1)
    .max(AGENT_LIMITS.maxQueryTextsPerInstance),
});
export type QueryTextSet = z.infer<typeof queryTextSetSchema>;

/**
 * Confere, na plataforma, se um texto de consulta chegou sem valores (D-25, T-177). Quem limpa é o
 * agente (`agent/internal/sqltext`), antes de o texto sair do servidor do cliente; aqui a regra é
 * escrita de novo, de outro jeito, para um defeito lá não passar em silêncio. Os dois lados rodam os
 * mesmos casos: `fixtures/agent/query-text/cases.json`.
 *
 * Só passa o que se encaixa inteiro em nomes, parâmetros, `?` e pontuação. Devolve o motivo da
 * recusa, sem nenhum trecho do texto (o motivo pode ir para o log), ou null.
 */
export type QueryTextProblem =
  'tamanho' | 'caractere' | 'comentario' | 'valor' | 'comando' | 'segredo';

const NAME = '[\\p{L}_#][\\p{L}0-9_$#]*';
/** As peças aceitas em cada banco, na ordem em que são tentadas. */
const PIECES: Record<DatabaseEngine, RegExp> = {
  sqlserver: new RegExp(
    `(?<space>[ \\n]+)|(?<name>\\$?${NAME}|\\[${NAME}\\])|(?<param>\\?|@@?${NAME})|(?<punct>[(),.=<>!+\\-*/%|&^~{}:])`,
    'uy',
  ),
  postgresql: new RegExp(
    `(?<space>[ \\n]+)|(?<name>[\\p{L}_][\\p{L}0-9_]*|"${NAME}")|(?<param>\\?|\\$[0-9]{1,5}(?![\\p{L}0-9_$]))|(?<punct>[(),.=<>!+\\-*/%|&^~{}:[\\]#@])`,
    'uy',
  ),
  oracle: new RegExp(
    `(?<space>[ \\n]+)|(?<name>[\\p{L}_][\\p{L}0-9_$#]*|"${NAME}")|(?<param>\\?|:(?:${NAME}|[0-9]{1,5}(?![\\p{L}0-9_$#])))|(?<punct>[(),.=<>!+\\-*/%|&^~{}:@])`,
    'uy',
  ),
};

const FIRST = new Set(['SELECT', 'WITH', 'INSERT', 'UPDATE', 'DELETE', 'MERGE']);
const WRITES = new Set(['INSERT', 'UPDATE', 'MERGE']);
const REFUSED = new Set(
  (
    'EXEC EXECUTE BEGIN DECLARE PIVOT UNPIVOT IDENTIFIED OPENROWSET OPENDATASOURCE OPENQUERY ' +
    'CREATE ALTER DROP GRANT REVOKE DENY'
  ).split(' '),
);
const SECRET = /senha|passw|pwd|secret|segred|token|api_?key|private_?key|credenc|credential/;

export function queryTextProblem(engine: DatabaseEngine, text: string): QueryTextProblem | null {
  if (!text || text.length > MAX_QUERY_TEXT_LENGTH) return 'tamanho';
  const body = text.endsWith(ELLIPSIS) ? text.slice(0, -ELLIPSIS.length) : text;
  if (body.includes('--') || body.includes('/*')) return 'comentario';

  const re = PIECES[engine];
  let first: string | null = null;
  let writes = false;
  let secret = false;
  let glued = false; // a peça anterior era nome ou parâmetro, sem espaço depois
  re.lastIndex = 0;
  while (re.lastIndex < body.length) {
    const digit = /[0-9]/.test(body[re.lastIndex]!);
    const m = re.exec(body);
    if (!m) return digit ? 'valor' : 'caractere';
    const { space, name, param, punct } = m.groups!;
    if (name === undefined && param === undefined) {
      if (punct !== undefined && punct !== '(' && first === null) return 'comando';
      if (space !== undefined || punct !== undefined) glued = false;
      continue;
    }
    if (glued) return 'valor'; // `nome?` ou `??`: não é assim que o agente escreve
    glued = true;
    const piece = (name ?? param)!;
    const quoted = /^["[]/.test(piece);
    const bare = piece.replace(/^[@:$"[]+|["\]]+$/g, '');
    const isNumbered = param !== undefined && /^[0-9]+$/.test(bare);
    if (!isNumbered && looksLikeValue(bare)) return 'valor';
    const upper = quoted || param !== undefined ? '' : piece.toUpperCase();
    if (upper === 'TRUE' || upper === 'FALSE') return 'valor';
    if (first === null) {
      first = upper;
      if (!FIRST.has(upper)) return 'comando';
    }
    if (REFUSED.has(upper)) return 'comando';
    writes ||= WRITES.has(upper);
    secret ||= SECRET.test(bare.toLowerCase());
  }
  if (first === null) return 'comando';
  return writes && secret ? 'segredo' : null;
}

/** Nome que pode carregar um dado (CPF, protocolo, data): 5 algarismos seguidos ou 8 no total. */
const looksLikeValue = (name: string) =>
  name.length > 128 || /[0-9]{5}/.test(name) || (name.match(/[0-9]/g)?.length ?? 0) >= 8;
