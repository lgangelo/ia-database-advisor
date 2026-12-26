import { type BackupState, backupState, type MetricName } from '@advisor/contracts';
import { BACKUP_METRICS, backupStatus, type RawSeries } from '@advisor/telemetry';
import { MetricsDigest } from '../report/digest';
import { REPORT_CHUNK_MS } from '../report/service';

/**
 * Leitura de um dia de um banco, guardada no PostgreSQL antes de as séries vencerem (T-167). Usa o
 * mesmo resumo do laudo técnico (`MetricsDigest`): os dois nunca discordam sobre queda ou lacuna.
 */
export interface DayReading {
  /** Tempo do dia com coleta. */
  observedMs: number;
  /** Verificações de "no ar"; 0 = nada a dizer sobre disponibilidade. */
  upSamples: number;
  downMs: number;
  lastSampleMs: number | null;
  /** Por banco de dados: primeira e última medida do dia, em bytes. */
  sizes: Record<string, [number, number]>;
  /** Situação no fim do dia; null = sem verificação de backup. */
  backups: { name: string; state: BackupState }[] | null;
}

const DAY_METRICS: readonly MetricName[] = ['db_up', 'db_collector_up', 'db_database_size_bytes'];
/** O mesmo recorte do painel Gestão. */
const BACKUP_WINDOW_MS = 2 * 60 * 60_000;

export type DayReader = (
  metrics: readonly MetricName[],
  startMs: number,
  endMs: number,
) => Promise<RawSeries[]>;

/** `endMs` é exclusivo: a amostra da meia-noite é do dia seguinte. */
export async function readDay(
  read: DayReader,
  opts: { fromMs: number; endMs: number; intervalSeconds: number },
): Promise<DayReading> {
  const { fromMs, endMs } = opts;
  const digest = new MetricsDigest({ ...opts, expectedCollectors: [] });
  for (let s = fromMs; s < endMs; s += REPORT_CHUNK_MS) {
    digest.add(await read(DAY_METRICS, s, Math.min(s + REPORT_CHUNK_MS, endMs) - 1));
  }
  digest.finishAvailability();
  const coverage = digest.instance.finish(endMs);
  const backups = backupStatus(
    await read(BACKUP_METRICS, Math.max(fromMs, endMs - BACKUP_WINDOW_MS), endMs - 1),
    endMs,
  );
  return {
    observedMs: digest.instance.samples
      ? Math.round((coverage.coveredRatio ?? 0) * (endMs - fromMs))
      : 0,
    upSamples: digest.upSamples,
    downMs: digest.downMs,
    lastSampleMs: digest.instance.lastSampleMs,
    sizes: Object.fromEntries(
      [...digest.sizes].map(([db, { first, last }]) => [db, [first.v, last.v]]),
    ),
    backups: backups.length
      ? backups.map((b) => ({ name: b.database, state: backupState(b) }))
      : null,
  };
}
