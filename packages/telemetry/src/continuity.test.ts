import type { MetricName } from '@advisor/contracts';
import { describe, expect, it } from 'vitest';
import {
  backupHistory,
  notApplicable,
  routineStatus,
  standbyLag,
  standbyStatus,
} from './continuity';
import { makeBuckets } from './dashboard';
import type { RawSeries } from './query.service';

const MIN = 60_000;
const HOUR = 60 * MIN;
const NOW = Date.UTC(2026, 11, 26, 12);
const AT = NOW - 2 * MIN;

const one = (metric: MetricName, labels: Record<string, string>, v: number, t = AT): RawSeries => ({
  metric,
  labels,
  samples: [{ t, v }],
});

describe('continuidade no painel do banco (T-171, T-172)', () => {
  it('sem coleta recente é null, não lista vazia', () => {
    expect(standbyStatus([], NOW)).toBeNull();
    expect(routineStatus([], NOW)).toBeNull();
    expect(standbyStatus([one('db_standby_count', {}, 0, NOW - 3 * HOUR)], NOW)).toBeNull();
    expect(backupHistory([], NOW)).toEqual([]);
  });

  it('consultado e nada encontrado é lista vazia', () => {
    expect(standbyStatus([one('db_standby_count', {}, 0)], NOW)).toEqual([]);
    expect(routineStatus([one('db_routine_count', { database: 'ERP' }, 0)], NOW)).toEqual({
      total: 0,
      items: [],
    });
  });

  it('há banco de reserva mas nenhuma medida dele: não verificado', () => {
    expect(standbyStatus([one('db_standby_count', {}, 1)], NOW)).toBeNull();
  });

  it('banco de reserva com horários a partir da coleta', () => {
    const s = { standby: 'ERP_DR' };
    expect(
      standbyStatus(
        [
          one('db_standby_count', {}, 1),
          one('db_standby_lag_ms', s, 10 * MIN),
          one('db_standby_sync_age_ms', s, 5 * MIN),
          one('db_standby_destination_ok', s, 1),
        ],
        NOW,
      ),
    ).toEqual([
      {
        name: 'ERP_DR',
        lagMs: 10 * MIN,
        appliedUntil: new Date(AT - 10 * MIN).toISOString(),
        lastSyncAt: new Date(AT - 5 * MIN).toISOString(),
        intervalMs: null,
        plannedDelayMs: null,
        destinationOk: true,
      },
    ]);
  });

  it('backup por tipo com início, fim e duração', () => {
    const full = { database: 'ERP', kind: 'full' };
    expect(
      backupHistory(
        [
          one('db_backup_kind_age_ms', full, 3 * HOUR),
          one('db_backup_kind_duration_ms', full, HOUR),
          one('db_backup_kind_age_ms', { database: 'ERP', kind: 'log' }, 20 * MIN),
          one('db_backup_failures', { database: 'ERP' }, 1),
        ],
        NOW,
      ),
    ).toEqual([
      {
        database: 'ERP',
        failures24h: 1,
        kinds: [
          {
            kind: 'full',
            startedAt: new Date(AT - 4 * HOUR).toISOString(),
            finishedAt: new Date(AT - 3 * HOUR).toISOString(),
            durationMs: HOUR,
            intervalMs: null,
          },
          {
            kind: 'log',
            startedAt: null,
            finishedAt: new Date(AT - 20 * MIN).toISOString(),
            durationMs: null,
            intervalMs: null,
          },
        ],
      },
    ]);
  });

  it('rotinas: problema primeiro; a que saiu da última coleta não aparece', () => {
    const r = (routine: string) => ({ database: 'ERP', routine });
    const got = routineStatus(
      [
        one('db_routine_count', { database: 'ERP' }, 25),
        one('db_routine_state', r('A_PARADA'), 0),
        one('db_routine_state', r('B_CERTA'), 1),
        one('db_routine_last_run_ok', r('B_CERTA'), 1),
        one('db_routine_next_run_ms', r('B_CERTA'), 10 * MIN),
        one('db_routine_state', r('C_FALHOU'), 1),
        one('db_routine_last_run_ok', r('C_FALHOU'), 0),
        one('db_routine_failures', r('C_FALHOU'), 3),
        one('db_routine_state', r('D_REMOVIDA'), 3, AT - 10 * MIN),
      ],
      NOW,
    )!;
    expect(got.total).toBe(25);
    expect(got.items.map((x) => x.name)).toEqual(['C_FALHOU', 'B_CERTA', 'A_PARADA']);
    expect(got.items[0]).toMatchObject({ lastRunOk: false, failures24h: 3, nextRunAt: null });
    expect(got.items[1]!.nextRunAt).toBe(new Date(AT + 10 * MIN).toISOString());
  });

  it('gráfico da defasagem: uma linha por banco de reserva', () => {
    const b = makeBuckets(NOW, HOUR);
    const got = standbyLag(
      [
        one('db_standby_lag_ms', { standby: 'B' }, 1),
        one('db_standby_lag_ms', { standby: 'A' }, 2),
      ],
      b,
    );
    expect(got.map((s) => s.label)).toEqual(['A', 'B']);
  });

  it('o que não existe neste banco não conta como falta de coleta', () => {
    const none = notApplicable([one('db_standby_count', {}, 0)]);
    expect(none.has('db_standby_lag_ms')).toBe(true);
    expect(none.has('db_standby_count')).toBe(false);
    expect(none.has('db_routine_state')).toBe(false);
    expect(notApplicable([]).size).toBe(0);
  });
});
