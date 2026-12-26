import { z } from 'zod';

/** Identificador de consulta nos três bancos: `0x…`, inteiro com sinal ou `sql_id`. */
export const QUERY_ID_PATTERN = /^[A-Za-z0-9-]{1,32}$/;

/** Quantas consultas a tela pede de uma vez. */
export const MAX_QUERY_TEXT_IDS = 50;

/** `?ids=a,b,c`: só as consultas que a tela está mostrando. Vazio devolve só a situação. */
export const queryTextsQuerySchema = z.object({
  ids: z
    .string()
    .max(MAX_QUERY_TEXT_IDS * 33)
    .default('')
    .transform((s) => [...new Set(s.split(',').filter(Boolean))])
    .pipe(z.array(z.string().regex(QUERY_ID_PATTERN)).max(MAX_QUERY_TEXT_IDS)),
});
export type QueryTextsQuery = z.infer<typeof queryTextsQuerySchema>;

/**
 * `GET /api/v1/orgs/:orgId/instances/:instanceId/query-texts` (org.read, D-25). Endpoint próprio, e
 * não parte do painel: o painel alimenta laudo, aviso e IA, que nunca recebem esses textos.
 *
 * `DELETE` na mesma rota (`query_text.manage`: dono e administrador) desliga e apaga o que foi
 * guardado. Não existe rota que ligue: só o comando no servidor do agente.
 */
export const queryTextsResponseSchema = z.object({
  enabled: z.boolean(),
  enabledAt: z.string().nullable(),
  /** Quando foi desligado pela última vez; null se está ligado ou nunca foi ligado. */
  disabledAt: z.string().nullable(),
  items: z.array(
    z.object({
      database: z.string(),
      queryId: z.string(),
      /** Comando sem valores. null = o agente não garantiu a limpeza e mandou só o identificador. */
      text: z.string().nullable(),
      receivedAt: z.string(),
    }),
  ),
});
export type QueryTextsResponse = z.infer<typeof queryTextsResponseSchema>;
