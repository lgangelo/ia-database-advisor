import { recordAudit } from '@advisor/audit';
import type { Logger } from '@advisor/core';
import type pg from 'pg';

/** Porta do expurgo de séries (produção: VictoriaMetricsAdmin). */
export interface OrganizationSeriesDeleter {
  deleteOrganizationSeries(orgId: string): Promise<void>;
}

/** O que o expurgo usa do ioredis: SCAN incremental e UNLINK (remoção sem bloquear o Redis). */
export interface OrganizationKeyStore {
  scan(cursor: string, ...args: ['MATCH', string, 'COUNT', number]): Promise<[string, string[]]>;
  unlink(...keys: string[]): Promise<number>;
}

/** Remove todas as chaves `adv:{orgId}:*` (nonces, limites e recibos de telemetria). */
export async function purgeOrganizationKeys(redis: OrganizationKeyStore, orgId: string) {
  const pattern = `adv:${orgId}:*`;
  let cursor = '0';
  let removed = 0;
  do {
    const [next, keys] = await redis.scan(cursor, 'MATCH', pattern, 'COUNT', 500);
    cursor = next;
    if (keys.length) removed += await redis.unlink(...keys);
  } while (cursor !== '0');
  return removed;
}

export interface OrganizationDataPurgeDeps {
  pool: Pick<pg.Pool, 'query'>;
  series?: OrganizationSeriesDeleter;
  redis?: OrganizationKeyStore;
  logger: Logger;
}

/**
 * Depois que a função SQL apagou a organização (D-12): séries no VictoriaMetrics e chaves no
 * Redis. Cada parte falha sem derrubar a outra; o resultado vai para a auditoria global
 * (`organization.external_data_purged`, organization_id NULL, como `organization.purged`).
 */
export async function purgeOrganizationExternalData(
  deps: OrganizationDataPurgeDeps,
  orgId: string,
): Promise<{ series: string; redisKeys: number | null }> {
  let series = 'skipped';
  if (deps.series) {
    try {
      await deps.series.deleteOrganizationSeries(orgId);
      series = 'deleted';
    } catch (err) {
      series = 'failed';
      deps.logger.error(
        { orgId, err: err instanceof Error ? err.message : String(err) },
        'falha ao apagar as séries da organização no VictoriaMetrics',
      );
    }
  }
  let redisKeys: number | null = null;
  let redisStatus = 'skipped';
  if (deps.redis) {
    try {
      redisKeys = await purgeOrganizationKeys(deps.redis, orgId);
      redisStatus = 'deleted';
    } catch (err) {
      redisStatus = 'failed';
      deps.logger.error(
        { orgId, err: err instanceof Error ? err.message : String(err) },
        'falha ao apagar as chaves da organização no Redis',
      );
    }
  }
  await recordAudit(deps.pool, {
    organizationId: null,
    actorType: 'system',
    actorId: null,
    action: 'organization.external_data_purged',
    targetType: 'organization',
    targetId: orgId,
    metadata: { series, redis: redisStatus, redisKeys },
  });
  deps.logger.info(
    { orgId, series, redis: redisStatus, redisKeys },
    'dados externos da organização apagados',
  );
  return { series, redisKeys };
}
