import {
  isRoutineProblem,
  ROUTINE_LIMITS,
  routineCondition,
  type RoutineCondition,
  routineLateLimitMs,
  type MetricName,
} from '@advisor/contracts';
import { defineRule } from '../engine';
import { combineByTime, formatSpan, isoUtc, slowIntervalMs } from '../series';
import type { ClearedSubject, FindingDraft, Point, RuleEvaluation } from '../types';

// Prazo de carência depois da hora prevista, proporcional ao ritmo: o modelo dos monitores de cron
// (período + tolerância). As proporções são convenção nossa.
const params = {
  windowMs: {
    value: 6 * 60 * 60_000,
    unit: 'ms',
    provisional: false,
    description: 'Janela olhada para trás; contam as últimas coletas.',
  },
  lateShare: {
    value: ROUTINE_LIMITS.lateShare,
    unit: 'ratio',
    provisional: true,
    description: 'Parte do intervalo da rotina que ela pode atrasar → MEDIUM.',
  },
  minLateMs: {
    value: ROUTINE_LIMITS.minLateMs,
    unit: 'ms',
    provisional: true,
    description: 'Menor atraso que vira problema.',
  },
  maxLateMs: {
    value: ROUTINE_LIMITS.maxLateMs,
    unit: 'ms',
    provisional: true,
    description: 'Atraso que é problema qualquer que seja o ritmo.',
  },
  veryLateMs: {
    value: ROUTINE_LIMITS.veryLateMs,
    unit: 'ms',
    provisional: true,
    description: 'Atraso (ou um ciclo inteiro, se maior) → HIGH.',
  },
  frequentMs: {
    value: 60 * 60_000,
    unit: 'ms',
    provisional: true,
    description:
      'Rotina que roda com intervalo menor que este: a falha precisa aparecer em duas coletas seguidas.',
  },
  maxRecentAgeMs: {
    value: 30 * 60_000,
    unit: 'ms',
    provisional: true,
    description: 'A última coleta precisa ser deste período (ou 3 intervalos, se maior).',
  },
} as const;

const TEXT: Partial<
  Record<
    RoutineCondition,
    (r: { routine: string; delay: string; failures: number }) => {
      severity: 'HIGH' | 'MEDIUM';
      problem: string;
      action: string;
    }
  >
> = {
  broken: ({ routine }) => ({
    severity: 'HIGH',
    problem: 'foi parada pelo próprio banco depois de falhar e não vai rodar de novo sozinha',
    action: `Veja no banco o erro das últimas execuções de ${routine}, corrija a causa e só então ative a rotina de novo.`,
  }),
  very_late: ({ routine, delay }) => ({
    severity: 'HIGH',
    problem: `devia ter rodado há ${delay} e não começou`,
    action: `Confira se o agendador do banco está ligado (JOB_QUEUE_PROCESSES acima de zero) e se ${routine} não espera outra que ficou presa.`,
  }),
  failed: ({ routine, failures }) => ({
    severity: 'MEDIUM',
    problem:
      failures > 1
        ? `falhou na última execução, e ${failures} vezes nas últimas 24 h`
        : 'falhou na última execução',
    action: `Veja no banco o erro da última execução de ${routine} e confirme com quem depende dela se é preciso rodar de novo. O agente não lê a mensagem de erro.`,
  }),
  late: ({ routine, delay }) => ({
    severity: 'MEDIUM',
    problem: `devia ter rodado há ${delay} e ainda não começou`,
    action: `Confira se há muitas rotinas rodando ao mesmo tempo (JOB_QUEUE_PROCESSES) e se a execução anterior de ${routine} terminou.`,
  }),
};

const keyOf = (database: string, routine: string) => `${database}:${routine}`;

/**
 * DB-018 — Rotina agendada com falha ou atrasada. Formato comum (T-172): hoje o Scheduler e o DBMS_JOB do
 * Oracle. Um achado por rotina. Parada pelo banco ou muito atrasada → HIGH; falha na última execução ou
 * atraso além da tolerância → MEDIUM. Desativada é neutra e fecha o achado: alguém decidiu isso.
 */
export const db018 = defineRule({
  id: 'DB-018',
  version: 1,
  resolveAfter: { ms: 0, cycle: 'slow' },
  title: 'Rotina agendada com falha ou atrasada',
  dimension: 'saude_operacional',
  engines: ['oracle'],
  minEngineVersion: null,
  requiredCapabilities: [],
  metrics: [
    'db_routine_count',
    'db_routine_state',
    'db_routine_last_run_ok',
    'db_routine_delay_ms',
    'db_routine_interval_ms',
    'db_routine_failures',
    'db_routine_last_run_age_ms',
  ],
  params,
  defaultSeverity: 'MEDIUM',
  severityProvisional: true,
  findingTemplate: 'A rotina {routine}, do banco {database}, {problem}.',
  recommendationTemplate: '{action}',
  evaluate(ctx): RuleEvaluation {
    const count = combineByTime(ctx.series('db_routine_count'), (v) =>
      v.reduce((a, b) => a + b, 0),
    ).at(-1);
    const maxAgeMs = Math.max(
      ctx.params.maxRecentAgeMs,
      3 * slowIntervalMs(ctx.expectedCollectors),
    );
    if (!count || count.t < ctx.windowEnd - maxAgeMs) {
      return {
        status: 'insufficient_data',
        reason: 'nenhuma coleta recente das rotinas (agente antigo ou sem a permissão)',
      };
    }
    const index = (metric: MetricName) => {
      const out = new Map<string, readonly Point[]>();
      for (const s of ctx.series(metric)) {
        if (s.labels.routine) out.set(keyOf(s.labels.database ?? '', s.labels.routine), s.points);
      }
      return out;
    };
    const lastOk = index('db_routine_last_run_ok');
    const delays = index('db_routine_delay_ms');
    const intervals = index('db_routine_interval_ms');
    const failures = index('db_routine_failures');
    const ages = index('db_routine_last_run_age_ms');

    const findings: FindingDraft[] = [];
    const cleared: ClearedSubject[] = [];
    let pending = 0;
    const states = [...ctx.series('db_routine_state')].sort((a, b) =>
      keyOf(a.labels.database ?? '', a.labels.routine ?? '').localeCompare(
        keyOf(b.labels.database ?? '', b.labels.routine ?? ''),
      ),
    );
    for (const s of states) {
      const { database = '', routine } = s.labels;
      const last = s.points.at(-1);
      if (!routine || !last) continue;
      const subject = keyOf(database, routine);
      // Fora da última coleta: removida, ou fora das primeiras da lista (as de problema vêm antes).
      if (last.t < count.t) {
        cleared.push({
          subject,
          reason: `${routine} não está mais entre as rotinas com problema na lista do banco`,
        });
        continue;
      }
      const read = (from: Map<string, readonly Point[]>, t = last.t) =>
        from.get(subject)?.find((p) => p.t === t)?.v ?? null;
      const ok = read(lastOk);
      const delayMs = read(delays);
      const intervalMs = read(intervals);
      const condition = routineCondition(
        { state: last.v, lastRunOk: ok === null ? null : ok === 1, delayMs, intervalMs },
        ctx.params,
      );
      if (!isRoutineProblem(condition)) {
        cleared.push({
          subject,
          reason:
            condition === 'disabled'
              ? `${routine} desativada por alguém`
              : `${routine} sem falha na última execução e sem atraso`,
        });
        continue;
      }
      // Roda a toda hora: uma falha isolada costuma se resolver na execução seguinte.
      const before = s.points.at(-2);
      if (
        condition === 'failed' &&
        intervalMs !== null &&
        intervalMs < ctx.params.frequentMs &&
        !(before && read(lastOk, before.t) === 0) &&
        !ctx.isOpen(subject)
      ) {
        pending++;
        continue;
      }
      const failed = read(failures);
      const age = read(ages);
      const text = TEXT[condition]!({
        routine,
        delay: formatSpan(delayMs ?? 0),
        failures: failed ?? 0,
      });
      findings.push({
        subject,
        severity: text.severity,
        vars: { routine, database, problem: text.problem, action: text.action },
        evidence: [
          {
            kind: 'series',
            description: 'Situação da rotina na última coleta. Só o nome é lido, nunca o comando.',
            metric: 'db_routine_state',
            labels: { database, routine },
            values: {
              ...(ok === null ? {} : { lastRunOk: ok === 1 }),
              ...(age === null ? {} : { lastRunAt: isoUtc(last.t - age) }),
              ...(failed === null ? {} : { failures24h: failed }),
              ...(delayMs === null ? {} : { delayMs }),
              ...(intervalMs === null ? {} : { expectedEveryMs: intervalMs }),
              lastAt: isoUtc(last.t),
            },
          },
          {
            kind: 'threshold',
            description: 'Atraso tolerado para o ritmo desta rotina.',
            values: { lateLimitMs: routineLateLimitMs(intervalMs, ctx.params) },
          },
        ],
      });
    }
    if (findings.length) return { status: 'triggered', findings, cleared };
    if (pending > 0) {
      return {
        status: 'insufficient_data',
        reason: `${pending} rotina(s) frequente(s) com uma falha isolada`,
      };
    }
    return {
      status: 'ok',
      reason: count.v === 0 ? 'nenhuma rotina agendada' : `${count.v} rotina(s) sem problema`,
    };
  },
});
