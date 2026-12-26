import { ENGINES, type MetricName } from '@advisor/contracts';
import { defineRule } from '../engine';
import {
  collectionIntervalMs,
  combineByTime,
  effectiveMaxGapMs,
  formatBytes,
  formatDuration,
  formatPercent,
  isoUtc,
  min,
  sustainedAtEnd,
  thin,
  valueAt,
} from '../series';
import type { ClearedSubject, FindingDraft, Point, RuleEvaluation } from '../types';

const MIN_MS = 60_000;

// Fontes em docs/pesquisas/limiares-e-ciclo-de-vida.md (adendo 3).
const params = {
  windowMs: {
    value: 60 * MIN_MS,
    unit: 'ms',
    provisional: false,
    description: 'Janela olhada para trás a partir do fim da avaliação.',
  },
  minDurationMs: {
    value: 15 * MIN_MS,
    unit: 'ms',
    provisional: false,
    description: 'Tempo seguido acima dos dois limites, até a última coleta, para abrir.',
  },
  memoryUsedRatio: {
    value: 0.9,
    unit: 'ratio',
    provisional: false,
    description: 'Memória ocupada (1 − disponível ÷ total) para abrir, junto de swapUsedRatio.',
  },
  swapUsedRatio: {
    value: 0.5,
    unit: 'ratio',
    provisional: false,
    description: 'Swap ocupada para abrir, junto de memoryUsedRatio.',
  },
  cpuUsedRatio: {
    value: 0.9,
    unit: 'ratio',
    provisional: false,
    description: 'Uso de CPU para abrir, junto de loadPerCpu.',
  },
  loadPerCpu: {
    value: 2,
    unit: 'count',
    provisional: false,
    description: 'Carga de 1 min por CPU para abrir, junto de cpuUsedRatio.',
  },
  maxGapMs: {
    value: 5 * MIN_MS,
    unit: 'ms',
    provisional: true,
    description: 'Maior intervalo sem coleta aceito (ou 2 intervalos de coleta, se for maior).',
  },
  maxRecentAgeMs: {
    value: 15 * MIN_MS,
    unit: 'ms',
    provisional: true,
    description: 'A última coleta precisa ser deste período; senão, não avalia.',
  },
} as const;

/** a ÷ b em cada instante de `a`, com o último valor de `b` até ali (coletas separadas). */
const over = (a: readonly Point[], b: readonly Point[]): Point[] =>
  a.flatMap((p) => {
    const d = valueAt(b, p.t);
    return d ? [{ t: p.t, v: p.v / d }] : [];
  });

/**
 * DB-015 — Servidor sem folga (T-148). Dois assuntos, MEDIUM, sempre com dois sinais juntos por
 * `minDurationMs`, porque um só é comum em servidor de banco saudável:
 * - `memoria`: memória quase toda ocupada E swap em uso. Servidor sem swap não é avaliado aqui;
 * - `cpu`: CPU no topo E fila de tarefas (carga por CPU).
 */
export const db015 = defineRule({
  id: 'DB-015',
  version: 1,
  scope: 'host',
  resolveAfter: { ms: 30 * MIN_MS, cycle: 'fast' },
  title: 'Servidor sem folga',
  dimension: 'capacidade',
  engines: ENGINES,
  minEngineVersion: null,
  requiredCapabilities: [],
  metrics: [
    'host_memory_available_bytes',
    'host_memory_total_bytes',
    'host_swap_used_bytes',
    'host_swap_total_bytes',
    'host_cpu_usage_ratio',
    'host_load1',
    'host_cpu_count',
  ],
  params,
  defaultSeverity: 'MEDIUM',
  severityProvisional: true,
  findingTemplate: 'O servidor {server} {problem}.',
  recommendationTemplate: '{action}',
  evaluate(ctx): RuleEvaluation {
    const p = ctx.params;
    const read = (m: MetricName) => combineByTime(ctx.series(m), min);
    const fresh = (points: readonly Point[]) => {
      const last = points[points.length - 1];
      return last && last.t >= ctx.windowEnd - p.maxRecentAgeMs ? last : null;
    };
    const sustained = (points: readonly Point[], limit: number) =>
      sustainedAtEnd(
        points,
        (x) => x.v >= limit,
        p.minDurationMs,
        effectiveMaxGapMs(p.maxGapMs, collectionIntervalMs([], points)),
      );
    const server = ctx.server?.name ?? 'do agente';
    const span = formatDuration(p.minDurationMs);
    const findings: FindingDraft[] = [];
    const cleared: ClearedSubject[] = [];

    const available = read('host_memory_available_bytes');
    const memory = over(available, read('host_memory_total_bytes')).map((x) => ({
      t: x.t,
      v: 1 - x.v,
    }));
    const swapTotal = read('host_swap_total_bytes');
    const swap = over(read('host_swap_used_bytes'), swapTotal);
    const lastMemory = fresh(memory);
    const lastSwap = fresh(swap);
    const noSwap = fresh(swapTotal)?.v === 0;
    if (lastMemory && (lastSwap || noSwap)) {
      if (lastSwap && sustained(memory, p.memoryUsedRatio) && sustained(swap, p.swapUsedRatio)) {
        const free = formatBytes(available[available.length - 1]!.v);
        findings.push({
          subject: 'memoria',
          severity: 'MEDIUM',
          vars: {
            server,
            problem: `está com ${formatPercent(lastMemory.v)} da memória ocupada (${free} disponíveis) e ${formatPercent(lastSwap.v)} da swap em uso há pelo menos ${span}`,
            action: `Veja no servidor ${server} quem ocupa a memória. Se for o próprio banco, confira se o limite de memória dele cabe no servidor, contando o sistema e outros programas. Se for outro programa, avalie tirá-lo dali. Se tudo for necessário, aumente a memória.`,
          },
          evidence: [
            {
              kind: 'series',
              description: 'Parte da memória do servidor ocupada em cada coleta.',
              labels: { resource: 'memory' },
              points: thin(memory, 110),
              values: {
                memoryUsed: lastMemory.v,
                swapUsed: lastSwap.v,
                lastAt: isoUtc(lastMemory.t),
              },
            },
            {
              kind: 'threshold',
              description: 'Limites aplicados: os dois precisam ser passados juntos.',
              values: {
                limitRatio: p.memoryUsedRatio,
                swapUsedRatio: p.swapUsedRatio,
                minDurationMs: p.minDurationMs,
              },
            },
          ],
        });
      } else {
        cleared.push({
          subject: 'memoria',
          reason: `memória com ${formatPercent(lastMemory.v)} ocupada${lastSwap ? ` e swap com ${formatPercent(lastSwap.v)}` : ', servidor sem swap'}`,
        });
      }
    }

    const cpu = read('host_cpu_usage_ratio');
    const load = over(read('host_load1'), read('host_cpu_count'));
    const lastCpu = fresh(cpu);
    const lastLoad = fresh(load);
    if (lastCpu && lastLoad) {
      const perCpu = lastLoad.v.toFixed(1).replace('.', ',');
      if (sustained(cpu, p.cpuUsedRatio) && sustained(load, p.loadPerCpu)) {
        findings.push({
          subject: 'cpu',
          severity: 'MEDIUM',
          vars: {
            server,
            problem: `está com ${formatPercent(lastCpu.v)} da CPU em uso e ${perCpu} tarefas por CPU na fila ou rodando há pelo menos ${span}`,
            action: `Veja no servidor ${server} o que está usando a CPU. Se for o banco, comece pelas consultas mais pesadas deste horário. Se for outro programa, mude o horário dele ou tire-o dali. Se a carga for normal e constante, o servidor precisa de mais CPU.`,
          },
          evidence: [
            {
              kind: 'series',
              description: 'Uso de CPU do servidor em cada coleta.',
              metric: 'host_cpu_usage_ratio',
              points: thin(cpu, 110),
              values: { cpuUsed: lastCpu.v, loadPerCpuNow: lastLoad.v, lastAt: isoUtc(lastCpu.t) },
            },
            {
              kind: 'threshold',
              description: 'Limites aplicados: os dois precisam ser passados juntos.',
              values: {
                limitRatio: p.cpuUsedRatio,
                loadPerCpu: p.loadPerCpu,
                minDurationMs: p.minDurationMs,
              },
            },
          ],
        });
      } else {
        cleared.push({
          subject: 'cpu',
          reason: `CPU com ${formatPercent(lastCpu.v)} em uso e ${perCpu} tarefas por CPU`,
        });
      }
    }

    // Só com os dois medidos o "tudo certo" vale para o servidor; senão, cada um por si.
    if (findings.length || cleared.length === 1) return { status: 'triggered', findings, cleared };
    if (!cleared.length) {
      return {
        status: 'insufficient_data',
        reason: 'sem coleta recente de memória e CPU do servidor',
      };
    }
    return { status: 'ok', reason: cleared.map((c) => c.reason).join('; ') };
  },
});
