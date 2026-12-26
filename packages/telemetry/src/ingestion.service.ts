import {
  type DatabaseEngine,
  type DatabaseInstance,
  ErrorCodes,
  type TelemetryAcceptedResponse,
  type TelemetryBatch,
  countSamples,
  telemetryBatchSchema,
  validateMetricCardinality,
  validateMetricSample,
} from '@advisor/contracts';
import { AppError, type Clock, type Logger } from '@advisor/core';
import { withTenant } from '@advisor/database';
import type { EntitlementService } from '@advisor/entitlements';
import { listInstancesOfAgent, storeQueryTexts, touchQueryTexts } from '@advisor/instances';
import type pg from 'pg';
import { storeBlockingSnapshots } from './blocking.service';
import {
  type CounterStore,
  type SeriesLimiter,
  hostSeriesScopeKey,
  seriesScopeKey,
} from './limits';
import type { MetricsWriter, VmSeries } from './victoriametrics';

/** Agente já autenticado pela assinatura: organização e agente vêm do servidor, nunca do corpo. */
export interface IngestingAgent {
  agentId: string;
  orgId: string;
}

export interface IngestionServiceDeps {
  pool: pg.Pool;
  clock: Clock;
  logger: Logger;
  entitlements: EntitlementService;
  writer: MetricsWriter;
  counters: CounterStore;
  series: SeriesLimiter;
}

/** Amostras aceitas: até 5 min no futuro (relógio) e até 7 dias no passado (buffer do agente). */
export const MAX_FUTURE_SKEW_MS = 5 * 60 * 1000;
export const MAX_SAMPLE_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_REPORTED_ERRORS = 20;

interface FieldError {
  path: string;
  message: string;
}

const invalid = (code: string, message: string, errors: FieldError[]) =>
  new AppError('unprocessable', code, message, { errors: errors.slice(0, MAX_REPORTED_ERRORS) });

/**
 * Ponto único de validação contra o catálogo de métricas (E10-01). Devolve os problemas de todas
 * as amostras do lote; lista vazia = lote aderente.
 */
export function validateBatchAgainstCatalog(
  batch: TelemetryBatch,
  engineOf: (instanceRef: string) => DatabaseEngine,
): FieldError[] {
  const errors: FieldError[] = [];
  batch.items.forEach((item, i) => {
    const engine = engineOf(item.instanceRef);
    item.metrics.forEach((sample, j) => {
      for (const issue of validateMetricSample(sample, engine)) {
        errors.push({
          path: `items.${i}.metrics.${j}`,
          message: `${issue.code}: ${issue.message}`,
        });
      }
    });
    for (const issue of validateMetricCardinality(item.metrics)) {
      errors.push({ path: `items.${i}.metrics`, message: `${issue.code}: ${issue.message}` });
    }
  });
  (batch.host ?? []).forEach((item, i) => {
    item.metrics.forEach((sample, j) => {
      for (const issue of validateMetricSample(sample, 'host')) {
        errors.push({ path: `host.${i}.metrics.${j}`, message: `${issue.code}: ${issue.message}` });
      }
    });
    for (const issue of validateMetricCardinality(item.metrics)) {
      errors.push({ path: `host.${i}.metrics`, message: `${issue.code}: ${issue.message}` });
    }
  });
  return errors;
}

/** Consultas que apareceram nas estatísticas deste lote, por banco monitorado. */
function queriesSeen(items: TelemetryBatch['items']) {
  const out = new Map<string, { database: string; queryId: string }[]>();
  for (const item of items) {
    for (const { name, labels } of item.metrics) {
      if (name !== 'db_statement_executions' || !labels.query_id || !labels.database) continue;
      const seen = out.get(item.instanceRef) ?? [];
      seen.push({ database: labels.database, queryId: labels.query_id });
      out.set(item.instanceRef, seen);
    }
  }
  return out;
}

/** Chave da série sem os rótulos injetados (o escopo por banco já está na chave do limitador). */
export function seriesKey(name: string, labels: Record<string, string>): string {
  const sorted = Object.keys(labels)
    .sort()
    .map((k) => [k, labels[k]]);
  return JSON.stringify([name, sorted]);
}

/**
 * Ingestão de telemetria (E09-06). Ordem: contrato → recurso habilitado → taxa por agente →
 * tamanho do lote → janela de tempo → bancos do agente → catálogo → recibo (idempotência) →
 * cardinalidade → escrita no VictoriaMetrics com rótulos injetados → recibo marcado como gravado.
 *
 * Idempotência: o recibo `(agent_id, batch_id)` é gravado antes da escrita. Reenvio de lote já
 * gravado → `duplicate: true`, nada é escrito. Se a escrita falhar, o recibo fica `received` e o
 * reenvio (mesmo `batchId`) tenta de novo; amostras repetidas são descartadas pela deduplicação
 * do VictoriaMetrics (`-dedup.minScrapeInterval`).
 */
export class IngestionService {
  constructor(private readonly deps: IngestionServiceDeps) {}

  async ingest(agent: IngestingAgent, payload: unknown): Promise<TelemetryAcceptedResponse> {
    const parsed = telemetryBatchSchema.safeParse(payload);
    if (!parsed.success) {
      throw invalid(
        ErrorCodes.TELEMETRY_INVALID,
        'Lote fora do contrato de telemetria.',
        parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      );
    }
    const batch = parsed.data;
    // Uma leitura da política por lote.
    const entitlements = await this.deps.entitlements.pinned(agent.orgId);
    await entitlements.assertFeature(agent.orgId, 'telemetry.ingest');
    // Métricas do servidor (T-121): só com o recurso liberado (a config só liga a coleta assim).
    const hostItems = batch.host ?? [];
    if (hostItems.length) await entitlements.assertFeature(agent.orgId, 'host_metrics.collect');

    const perMinute = await entitlements.limit(agent.orgId, 'telemetry.max_batches_per_minute');
    if (perMinute !== null) {
      const { count, ttlSec } = await this.deps.counters.hit(
        `adv:${agent.orgId}:telemetry-batches:${agent.agentId}`,
        60,
      );
      if (count > perMinute) {
        throw new AppError('rate_limited', ErrorCodes.RATE_LIMITED, 'Lotes demais por minuto.', {
          retryAfterSec: ttlSec,
        });
      }
    }

    const samples = countSamples(batch);
    const maxSamples = await entitlements.limit(agent.orgId, 'telemetry.max_samples_per_batch');
    if (maxSamples !== null && samples > maxSamples) {
      throw new AppError(
        'too_large',
        ErrorCodes.PAYLOAD_TOO_LARGE,
        `Lote com ${samples} amostras; o máximo é ${maxSamples}. Divida o lote.`,
      );
    }

    const now = this.deps.clock.now().getTime();
    const timeErrors: FieldError[] = [];
    const checkTime = (list: string) => (item: { collectedAt: string }, i: number) => {
      const t = Date.parse(item.collectedAt);
      const path = `${list}.${i}.collectedAt`;
      if (t > now + MAX_FUTURE_SKEW_MS) {
        timeErrors.push({ path, message: 'no futuro (relógio do agente)' });
      } else if (t < now - MAX_SAMPLE_AGE_MS) {
        timeErrors.push({ path, message: 'mais antiga que 7 dias' });
      }
    };
    batch.items.forEach(checkTime('items'));
    const blocking = batch.blocking ?? [];
    const queryTexts = batch.queryTexts ?? []; // D-25: conferidos e gravados no fim
    blocking.forEach(checkTime('blocking'));
    hostItems.forEach(checkTime('host'));
    if (timeErrors.length) {
      throw invalid(
        ErrorCodes.TELEMETRY_INVALID,
        'Amostras fora da janela de tempo aceita.',
        timeErrors,
      );
    }

    // Bancos do agente + recibo, na organização do agente (RLS).
    const prepared = await withTenant(
      this.deps.pool,
      { orgId: agent.orgId },
      async ({ client }) => {
        const instances = new Map<string, DatabaseInstance>(
          (await listInstancesOfAgent(client, agent.agentId)).map((i) => [i.id, i]),
        );
        const missing = [
          ...new Set([...batch.items, ...blocking, ...queryTexts].map((i) => i.instanceRef)),
        ].filter((ref) => !instances.has(ref));
        // Banco removido no app (deleted_at) deste mesmo agente: a telemetria dele é descartada
        // sem derrubar o resto do lote (o agente só para de enviar depois de buscar a config).
        const { rows: removedRows } = missing.length
          ? await client.query<{ id: string }>(
              `SELECT id FROM database_instances
                WHERE agent_id = $1 AND deleted_at IS NOT NULL AND id = ANY($2::uuid[])`,
              [agent.agentId, missing],
            )
          : { rows: [] };
        const removed = new Set(removedRows.map((r) => r.id));
        const unknown = missing.filter((ref) => !removed.has(ref));
        if (unknown.length) {
          throw invalid(
            ErrorCodes.TELEMETRY_UNKNOWN_INSTANCE,
            'O lote cita banco que não pertence a este agente.',
            unknown.map((ref) => ({ path: 'instanceRef', message: `banco desconhecido: ${ref}` })),
          );
        }
        const kept = { ...batch, items: batch.items.filter((i) => !removed.has(i.instanceRef)) };
        const catalogErrors = validateBatchAgainstCatalog(
          kept,
          (ref) => instances.get(ref)!.engine,
        );
        if (catalogErrors.length) {
          throw invalid(
            ErrorCodes.TELEMETRY_INVALID,
            'Amostras fora do catálogo de métricas.',
            catalogErrors,
          );
        }
        const { rows: inserted } = await client.query(
          `INSERT INTO ingestion_batches (agent_id, batch_id, organization_id, samples, status, received_at)
         VALUES ($1, $2, $3, $4, 'received', $5)
         ON CONFLICT (agent_id, batch_id) DO NOTHING RETURNING batch_id`,
          [agent.agentId, batch.batchId, agent.orgId, samples, new Date(now)],
        );
        if (!inserted.length) {
          const { rows } = await client.query<{ status: string }>(
            'SELECT status FROM ingestion_batches WHERE agent_id = $1 AND batch_id = $2',
            [agent.agentId, batch.batchId],
          );
          if (rows[0]?.status === 'stored') return { duplicate: true as const };
        }
        return { duplicate: false as const, instances, removed };
      },
    );
    if (prepared.duplicate) {
      return {
        schemaVersion: 1,
        batchId: batch.batchId,
        duplicate: true,
        samples: 0,
        droppedSamples: 0,
      };
    }

    // Itens de banco removido saem aqui e contam como descartados.
    const liveItems = batch.items.filter((i) => !prepared.removed.has(i.instanceRef));
    const removedSamples = batch.items
      .filter((i) => prepared.removed.has(i.instanceRef))
      .reduce((n, i) => n + i.metrics.length, 0);
    if (removedSamples) {
      this.deps.logger.info(
        { orgId: agent.orgId, agentId: agent.agentId, removedSamples },
        'telemetria de banco removido descartada',
      );
    }

    // Cardinalidade por banco (24 h) e montagem das séries com rótulos injetados.
    const day = new Date(now).toISOString().slice(0, 10);
    const maxSeries = await entitlements.limit(agent.orgId, 'telemetry.max_series_per_instance');
    const keysByInstance = new Map<string, string[]>();
    for (const item of liveItems) {
      const keys = keysByInstance.get(item.instanceRef) ?? [];
      for (const m of item.metrics) keys.push(seriesKey(m.name, m.labels));
      keysByInstance.set(item.instanceRef, keys);
    }
    const admitted = new Map<string, Set<string> | null>();
    for (const [instanceId, keys] of keysByInstance) {
      admitted.set(
        instanceId,
        maxSeries === null
          ? null
          : await this.deps.series.admit(
              seriesScopeKey(agent.orgId, instanceId, day),
              [...new Set(keys)],
              maxSeries,
            ),
      );
    }

    const series: VmSeries[] = [];
    let dropped = removedSamples;
    let hostDropped = 0;
    // Coleta válida (E08-01): db_up = 1 gravado. Menor e maior instante por banco neste lote.
    const valid = new Map<string, { first: number; last: number }>();
    for (const item of liveItems) {
      const instance = prepared.instances.get(item.instanceRef)!;
      const allowed = admitted.get(item.instanceRef);
      const ts = Date.parse(item.collectedAt);
      for (const m of item.metrics) {
        if (allowed && !allowed.has(seriesKey(m.name, m.labels))) {
          dropped += 1;
          continue;
        }
        series.push({
          // Rótulos do agente primeiro; os injetados por último sobrescrevem (defesa extra: o
          // contrato e o catálogo já recusam rótulo reservado).
          metric: {
            ...m.labels,
            __name__: m.name,
            organization_id: agent.orgId,
            agent_id: agent.agentId,
            instance_id: instance.id,
            engine: instance.engine,
            environment: instance.environment,
            collector: item.collector,
          },
          values: [m.value],
          timestamps: [ts],
        });
        if (m.name === 'db_up' && m.value === 1) {
          const v = valid.get(instance.id);
          valid.set(instance.id, {
            first: Math.min(v?.first ?? ts, ts),
            last: Math.max(v?.last ?? ts, ts),
          });
        }
      }
    }
    // Métricas do servidor (T-121): cardinalidade por agente (24 h); séries só com organização,
    // agente e coletor, sem instance_id (são do servidor, não de um banco).
    if (hostItems.length) {
      const maxHost = await entitlements.limit(agent.orgId, 'telemetry.max_host_series_per_agent');
      const keys = [
        ...new Set(hostItems.flatMap((i) => i.metrics.map((m) => seriesKey(m.name, m.labels)))),
      ];
      const allowedHost =
        maxHost === null
          ? null
          : await this.deps.series.admit(
              hostSeriesScopeKey(agent.orgId, agent.agentId, day),
              keys,
              maxHost,
            );
      for (const item of hostItems) {
        const ts = Date.parse(item.collectedAt);
        for (const m of item.metrics) {
          if (allowedHost && !allowedHost.has(seriesKey(m.name, m.labels))) {
            dropped += 1;
            hostDropped += 1;
            continue;
          }
          series.push({
            metric: {
              ...m.labels,
              __name__: m.name,
              organization_id: agent.orgId,
              agent_id: agent.agentId,
              collector: item.collector,
            },
            values: [m.value],
            timestamps: [ts],
          });
        }
      }
    }
    if (hostDropped) {
      this.deps.logger.warn(
        { orgId: agent.orgId, agentId: agent.agentId, dropped: hostDropped },
        'amostras do servidor descartadas por limite de séries por agente',
      );
    }
    if (dropped - hostDropped > removedSamples) {
      this.deps.logger.warn(
        {
          orgId: agent.orgId,
          agentId: agent.agentId,
          dropped: dropped - removedSamples - hostDropped,
        },
        'amostras descartadas por limite de séries por banco',
      );
    }

    try {
      if (series.length) await this.deps.writer.write(series);
    } catch (err) {
      this.deps.logger.error(
        {
          orgId: agent.orgId,
          agentId: agent.agentId,
          err: err instanceof Error ? err.message : String(err),
        },
        'falha ao gravar telemetria no VictoriaMetrics',
      );
      throw new AppError(
        'unavailable',
        ErrorCodes.TELEMETRY_STORAGE_UNAVAILABLE,
        'Armazenamento de métricas indisponível. Reenvie o lote mais tarde.',
      );
    }

    await withTenant(this.deps.pool, { orgId: agent.orgId }, async ({ client }) => {
      await client.query(
        `UPDATE ingestion_batches SET status = 'stored', stored_at = $3
          WHERE agent_id = $1 AND batch_id = $2`,
        [agent.agentId, batch.batchId, this.deps.clock.now()],
      );
      for (const [instanceId, v] of valid) {
        await client.query(
          `UPDATE database_instances
              SET first_collection_at = LEAST(COALESCE(first_collection_at, $3), $3),
                  last_collection_at = GREATEST(COALESCE(last_collection_at, $4), $4)
            WHERE id = $1 AND agent_id = $2 AND deleted_at IS NULL`,
          [instanceId, agent.agentId, new Date(v.first), new Date(v.last)],
        );
      }
      await storeBlockingSnapshots(client, agent, blocking); // T-123
      // Texto das consultas (T-179). O log leva só contagens e motivos, nunca o texto.
      for (const set of queryTexts) {
        const engine = prepared.instances.get(set.instanceRef)?.engine;
        if (!engine) continue; // banco removido no app
        const result = await storeQueryTexts(client, agent, engine, set, new Date(now));
        const context = { orgId: agent.orgId, agentId: agent.agentId, instanceId: set.instanceRef };
        if (!result) {
          this.deps.logger.info(context, 'texto das consultas ignorado: sem autorização em vigor');
        } else if (Object.keys(result.refused).length) {
          this.deps.logger.warn(
            { ...context, refused: result.refused },
            'texto das consultas recusado na conferência; ficou só o identificador',
          );
        }
      }
      for (const [instanceId, seen] of queriesSeen(liveItems)) {
        await touchQueryTexts(client, agent.orgId, instanceId, seen, new Date(now));
      }
    });
    return {
      schemaVersion: 1,
      batchId: batch.batchId,
      duplicate: false,
      samples: series.length,
      droppedSamples: dropped,
    };
  }
}
