import { z } from 'zod';
import { blockingSessionSchema } from '../agent/blocking';

/**
 * `GET /api/v1/orgs/:orgId/instances/:instanceId/blocking` (org.read, T-123): a última foto de
 * quem segurava outras sessões neste banco. Só existe a mais recente; sem histórico.
 * `user` e `program` vêm do servidor do cliente: exibir só como texto.
 */
export const blockingResponseSchema = z.object({
  /** null = nenhuma foto: não houve bloqueio com um agente que já envia essa informação. */
  snapshot: z
    .object({
      collectedAt: z.string(),
      sessions: z.array(blockingSessionSchema),
    })
    .nullable(),
});
export type BlockingResponse = z.infer<typeof blockingResponseSchema>;
