import { defineRule } from '../engine';
import {
  combineByTime,
  formatBytes,
  formatDuration,
  formatPercent,
  isoUtc,
  slowIntervalMs,
} from '../series';
import type { ClearedSubject, FindingDraft, Point, RuleEvaluation, Series } from '../types';

const DAY_MS = 24 * 60 * 60_000;
const maxOf = (vs: number[]): number => Math.max(...vs);

// Limiares de alerta padrão do próprio Oracle para tablespace (85% aviso, 97% crítico;
// "Managing Tablespace Alerts", Oracle Database Administrator's Guide). Os demais são
// convenção nossa (provisórios).
const params = {
  windowMs: {
    value: 6 * 60 * 60_000,
    unit: 'ms',
    provisional: false,
    description: 'Janela olhada para trás (a projeção usa o crescimento dentro dela).',
  },
  minUsedRatio: {
    value: 0.85,
    unit: 'ratio',
    provisional: false,
    description: 'Uso em relação ao tamanho máximo (com autoextend) para abrir o finding (MEDIUM).',
  },
  highUsedRatio: {
    value: 0.97,
    unit: 'ratio',
    provisional: false,
    description: 'Uso que eleva a severidade para HIGH.',
  },
  resolveBelowRatio: {
    value: 0.8,
    unit: 'ratio',
    provisional: true,
    description:
      'Histerese: com finding aberto, ele só resolve quando o uso fica abaixo deste valor.',
  },
  minSamples: {
    value: 2,
    unit: 'count',
    provisional: true,
    description: 'Coletas seguidas no fim da janela com uso acima do limiar.',
  },
  maxRecentAgeMs: {
    value: 30 * 60_000,
    unit: 'ms',
    provisional: true,
    description:
      'A última coleta da tablespace precisa ser deste período (fora do top 20 ou sem coleta: não avalia).',
  },
  minCoverageMs: {
    value: 3 * 60 * 60_000,
    unit: 'ms',
    provisional: true,
    description: 'Tempo mínimo entre a primeira e a última amostra para projetar quando enche.',
  },
  highIfFullWithinMs: {
    value: DAY_MS,
    unit: 'ms',
    provisional: false,
    description: 'Acima de minUsedRatio e com projeção de encher antes deste prazo → HIGH.',
  },
} as const;

interface Tablespace {
  readonly database: string;
  readonly tablespace: string;
  readonly ratio: Point[];
  readonly bytes: Point[];
}

function tablespaces(ratio: readonly Series[], bytes: readonly Series[]): Tablespace[] {
  const out = new Map<string, { database: string; tablespace: string; r: Series[]; b: Series[] }>();
  const add = (s: Series, kind: 'r' | 'b') => {
    // Só tablespaces permanentes: TEMP e UNDO ficam fora (T-108).
    if (s.labels.contents !== 'permanent' || !s.labels.tablespace) return;
    const database = s.labels.database ?? '(instância)';
    const key = `${database}:${s.labels.tablespace}`;
    const t = out.get(key) ?? { database, tablespace: s.labels.tablespace, r: [], b: [] };
    t[kind].push(s);
    out.set(key, t);
  };
  for (const s of ratio) add(s, 'r');
  for (const s of bytes) add(s, 'b');
  return [...out.values()]
    .sort(
      (a, b) => a.database.localeCompare(b.database) || a.tablespace.localeCompare(b.tablespace),
    )
    .map((t) => ({
      database: t.database,
      tablespace: t.tablespace,
      ratio: combineByTime(t.r, maxOf),
      bytes: combineByTime(t.b, maxOf),
    }));
}

/** Projeção pelo crescimento de bytes usados na janela (a mesma conta da DB-005). */
function projection(bytes: readonly Point[], usedRatio: number, minCoverageMs: number) {
  const first = bytes[0];
  const last = bytes[bytes.length - 1];
  if (!first || !last || last.t - first.t < minCoverageMs || !(usedRatio > 0)) return null;
  const perDay = ((last.v - first.v) / (last.t - first.t)) * DAY_MS;
  const maxBytes = last.v / usedRatio;
  const freeBytes = Math.max(maxBytes - last.v, 0);
  const fullInMs = perDay > 0 ? (freeBytes / perDay) * DAY_MS : null;
  return { perDay, maxBytes, freeBytes, fullInMs, from: first.t, to: last.t };
}

/**
 * DB-012 — Tablespace quase cheia (Oracle). Por tablespace permanente e contêiner (CDB$ROOT,
 * PDB ou banco não-CDB): `db_tablespace_used_ratio` é o uso em relação ao tamanho **máximo**,
 * já contando o autoextend (`USED_PERCENT` de `CDB_TABLESPACE_USAGE_METRICS`). Finding quando as
 * últimas `minSamples` coletas ficam ≥ `minUsedRatio`; HIGH com ≥ `highUsedRatio` ou com
 * projeção de encher em menos de `highIfFullWithinMs`. Histerese: aberto, só resolve abaixo de
 * `resolveBelowRatio`. TEMP e UNDO ficam fora (rótulo `contents`, T-108).
 */
export const db012 = defineRule({
  id: 'DB-012',
  version: 3,
  // Ciclo lento: 3 coletas normais antes de resolver (T-126).
  resolveAfter: { ms: 15 * 60_000, cycle: 'slow' },
  title: 'Tablespace quase cheia',
  dimension: 'capacidade',
  engines: ['oracle'],
  minEngineVersion: null,
  requiredCapabilities: [],
  metrics: ['db_tablespace_used_ratio', 'db_tablespace_used_bytes'],
  params,
  defaultSeverity: 'MEDIUM',
  severityProvisional: true,
  findingTemplate:
    'A tablespace {tablespace} do contêiner {database} está com {used} do tamanho máximo ocupado ({usedBytes} de {maxBytes}); {projection}.',
  recommendationTemplate:
    'Libere ou aumente o espaço da tablespace {tablespace} em {database}: acrescente datafile, aumente o MAXSIZE do autoextend ou expurgue dados. Confira também se o disco comporta o MAXSIZE configurado, porque o autoextend para quando o disco enche. Tablespace cheia faz INSERT e UPDATE falharem (ORA-01653/ORA-01688).',
  evaluate(ctx): RuleEvaluation {
    const ratioSeries = ctx.series('db_tablespace_used_ratio');
    if (ratioSeries.length === 0) {
      return {
        status: 'insufficient_data',
        reason: 'nenhuma amostra de db_tablespace_used_ratio na janela',
      };
    }
    const list = tablespaces(ratioSeries, ctx.series('db_tablespace_used_bytes'));
    if (list.length === 0) {
      return {
        status: 'insufficient_data',
        reason:
          'nenhuma série com o rótulo contents="permanent": o agente ainda não separa TEMP e UNDO (T-108)',
      };
    }
    const findings: FindingDraft[] = [];
    const cleared: ClearedSubject[] = [];
    let measured = 0;
    for (const t of list) {
      const last = t.ratio[t.ratio.length - 1];
      // Ciclo lento acima de 5 min (T-110): 3 intervalos lentos, se for maior que o parâmetro.
      const maxAgeMs = Math.max(
        ctx.params.maxRecentAgeMs,
        3 * slowIntervalMs(ctx.expectedCollectors),
      );
      if (!last || last.t < ctx.windowEnd - maxAgeMs) continue;
      measured++;
      const subject = `${t.database}:${t.tablespace}`;
      const tail = t.ratio.slice(-ctx.params.minSamples);
      const sustained =
        tail.length === ctx.params.minSamples && tail.every((p) => p.v >= ctx.params.minUsedRatio);
      const held = ctx.isOpen(subject) && last.v >= ctx.params.resolveBelowRatio;
      if (!sustained && !held) {
        cleared.push({
          subject,
          reason: `${t.tablespace} com ${formatPercent(last.v)} do tamanho máximo`,
        });
        continue;
      }
      const proj = projection(t.bytes, last.v, ctx.params.minCoverageMs);
      const soon = proj?.fullInMs != null && proj.fullInMs < ctx.params.highIfFullWithinMs;
      const high = (sustained && last.v >= ctx.params.highUsedRatio) || (sustained && soon);
      const usedBytes = t.bytes[t.bytes.length - 1]?.v;
      const text = !proj
        ? 'sem histórico suficiente na janela para projetar quando enche'
        : proj.fullInMs === null
          ? 'o uso não cresceu na janela, sem previsão de encher'
          : `no ritmo das últimas ${formatDuration(proj.to - proj.from)} (${formatBytes(Math.round(proj.perDay))} por dia), enche em cerca de ${formatDuration(proj.fullInMs)}`;
      findings.push({
        subject,
        severity: high ? 'HIGH' : 'MEDIUM',
        vars: {
          tablespace: t.tablespace,
          database: t.database,
          used: formatPercent(last.v),
          usedBytes: usedBytes === undefined ? 'bytes não informados' : formatBytes(usedBytes),
          maxBytes: proj ? formatBytes(Math.round(proj.maxBytes)) : 'tamanho máximo não calculado',
          projection: text,
        },
        evidence: [
          {
            kind: 'series',
            description:
              'Uso da tablespace em relação ao tamanho máximo, contando o autoextend (USED_PERCENT de CDB_TABLESPACE_USAGE_METRICS).',
            metric: 'db_tablespace_used_ratio',
            labels: { database: t.database, tablespace: t.tablespace },
            points: t.ratio,
            values: {
              last: last.v,
              lastAt: isoUtc(last.t),
              sustained,
              heldByHysteresis: !sustained,
            },
          },
          {
            kind: 'series',
            description:
              'Bytes usados e projeção pelo crescimento na janela. O máximo é estimado como usados ÷ uso; o disco abaixo do autoextend não é medido.',
            metric: 'db_tablespace_used_bytes',
            labels: { database: t.database, tablespace: t.tablespace },
            points: t.bytes,
            values: proj
              ? {
                  bytesPerDay: Math.round(proj.perDay),
                  maxBytes: Math.round(proj.maxBytes),
                  freeBytes: Math.round(proj.freeBytes),
                  fullInMs: proj.fullInMs === null ? null : Math.round(proj.fullInMs),
                }
              : { projection: null },
          },
          {
            kind: 'threshold',
            description:
              'Limiares aplicados (85% e 97% são os padrões de alerta do próprio Oracle).',
            values: {
              minUsedRatio: ctx.params.minUsedRatio,
              highUsedRatio: ctx.params.highUsedRatio,
              resolveBelowRatio: ctx.params.resolveBelowRatio,
              minSamples: ctx.params.minSamples,
              highIfFullWithinMs: ctx.params.highIfFullWithinMs,
            },
          },
        ],
      });
    }
    if (findings.length) return { status: 'triggered', findings, cleared };
    if (measured === 0) {
      return {
        status: 'insufficient_data',
        reason: 'nenhuma tablespace permanente com coleta recente na janela',
      };
    }
    return {
      status: 'ok',
      reason: `${measured} tablespace(s) abaixo de ${formatPercent(ctx.params.minUsedRatio)}`,
    };
  },
});
