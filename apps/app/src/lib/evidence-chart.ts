import type { DashboardSeries, FindingDetail, FindingEvidence } from '@advisor/contracts';
import type { ChartLimit, ChartOptions } from './dashboard';

/** Gráfico da evidência de um achado: as medidas gravadas e os limites que a regra aplicou. */
export interface EvidenceChart {
  title: string;
  series: DashboardSeries[];
  options: ChartOptions;
  windowStart: string;
  windowEnd: string;
}

interface Spec {
  title: string;
  unit: DashboardSeries['unit'];
  /** Limites da regra, do que abre o achado ao que agrava: [parâmetro, rótulo]. */
  limits?: readonly (readonly [string, string])[];
  bars?: boolean;
  /** Média: tem casa decimal, ao contrário de uma contagem. */
  decimal?: boolean;
}

/**
 * Só entra o que o gráfico mostra melhor que o texto e cujo limite está na mesma medida dos pontos.
 * db_up e db_collector_up (0 ou 1) ficam de fora: a linha não diria nada.
 */
const SPECS: Record<string, Spec> = {
  'DB-002:db_blocked_sessions': {
    title: 'Sessões bloqueadas',
    unit: 'sessions',
    limits: [
      ['minBlockedSessions', 'Limite'],
      ['highBlockedSessions', 'Alto'],
    ],
  },
  'DB-003:db_deadlocks_total': { title: 'Conflitos (deadlocks)', unit: 'count', bars: true },
  'DB-004:': {
    title: 'Conexões em uso, em relação ao limite do banco',
    unit: 'ratio',
    limits: [
      ['saturationRatio', 'Limite'],
      ['criticalRatio', 'Crítico'],
    ],
  },
  'DB-005:db_database_size_bytes': { title: 'Tamanho do banco', unit: 'bytes' },
  'DB-006:db_wait_duration_ms': {
    title: 'Tarefas esperando ao mesmo tempo, em média',
    unit: 'count',
    decimal: true,
    limits: [
      ['effectiveMinWaitingTasks', 'Limite'],
      ['effectiveHighWaitingTasks', 'Alto'],
    ],
  },
  'DB-007:db_statement_duration_ms': {
    title: 'Tempo médio por execução da consulta',
    unit: 'ms',
    limits: [['baselineMs', 'Habitual']],
  },
  'DB-012:db_tablespace_used_ratio': {
    title: 'Uso da tablespace',
    unit: 'ratio',
    limits: [
      ['minUsedRatio', 'Limite'],
      ['highUsedRatio', 'Alto'],
    ],
  },
  'DB-013:db_backup_age_ms': { title: 'Tempo desde o último backup', unit: 'ms' },
  'DB-017:db_standby_lag_ms': {
    title: 'Defasagem do banco de reserva',
    unit: 'ms',
    limits: [
      ['lagLimitMs', 'Limite'],
      ['highLimitMs', 'Alto'],
    ],
  },
  'DB-014:': {
    title: 'Espaço ocupado no disco',
    unit: 'ratio',
    limits: [
      ['limitUsedRatio', 'Limite'],
      ['limitHighUsedRatio', 'Alto'],
    ],
  },
  'DB-015:': {
    title: 'Memória do servidor em uso',
    unit: 'ratio',
    limits: [['limitRatio', 'Limite']],
  },
  'DB-015:host_cpu_usage_ratio': {
    title: 'Uso de CPU do servidor',
    unit: 'ratio',
    limits: [['limitRatio', 'Limite']],
  },
};

const nf1 = new Intl.NumberFormat('pt-BR', { maximumFractionDigits: 1 });

export function evidenceChart(finding: FindingDetail): EvidenceChart | null {
  // A evidência vem em ordem de tempo; a mais nova mostra o momento em que o problema agravou.
  const found = finding.evidence
    .filter((e) => e.role !== 'resolved')
    .flatMap((e) => {
      const spec = SPECS[`${finding.ruleId}:${e.metric ?? ''}`];
      return spec && (e.points?.length ?? 0) >= 2 ? [{ e, spec }] : [];
    });
  const newest = found[found.length - 1];
  if (!newest) return null;
  // Dois bancos ou tabelas na mesma avaliação: fica o primeiro, que é o pior.
  const { e, spec } =
    found.find((f) => f.e.role === newest.e.role && f.e.windowEnd === newest.e.windowEnd) ?? newest;
  const points = [...e.points!].sort((a, b) => a.t - b.t);
  const limits = (spec.limits ?? []).flatMap(([name, label]): ChartLimit[] => {
    const value = limitValue(finding, e, name);
    return value === null ? [] : [{ value, label }];
  });
  return {
    title: spec.title,
    windowStart: e.windowStart,
    windowEnd: e.windowEnd,
    series: [
      {
        key: e.ref,
        label: spec.title,
        unit: spec.unit,
        points: points.map((p) => [p.t, p.v]),
      } as DashboardSeries,
    ],
    options: {
      limits,
      ...(spec.bars ? { bars: true } : {}),
      ...(spec.unit === 'bytes' ? { zoom: true } : {}),
      ...(spec.decimal ? { format: (v: number) => nf1.format(v) } : {}),
    },
  };
}

/** Limite aplicado naquela avaliação (evidência); na falta dele, o parâmetro da regra. */
function limitValue(finding: FindingDetail, e: FindingEvidence, name: string): number | null {
  const same = finding.evidence.filter((x) => x.role === e.role && x.windowEnd === e.windowEnd);
  for (const x of [e, ...same]) {
    const v = x.values?.[name];
    if (typeof v === 'number' && Number.isFinite(v)) return v;
  }
  return finding.params[name]?.value ?? null;
}
