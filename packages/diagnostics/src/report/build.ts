import {
  type CollectorStatus,
  type CoverageLevel,
  type DatabaseInstance,
  type MetricName,
  REPORT_COVERAGE,
  REPORT_VERSION,
  SERVER_RULES,
  type ReportCollector,
  type ReportDatabaseSize,
  type ReportFinding,
  type ReportLimitation,
  type ReportRange,
  type ReportRule,
  type TechnicalReport,
  collectorIntervalMs,
} from '@advisor/contracts';
import type { RuleSet } from '../engine';
import { formatBytes, formatDuration, formatPercent } from '../series';
import type { MetricsDigest } from './digest';

/**
 * Montagem do laudo técnico (T-114), sem E/S: recebe o resumo das métricas, os achados e o
 * estado dos coletores e devolve o objeto que a apresentação formata. O resumo para o gestor é
 * montado por regras fixas a partir desses números; nada é inferido além do que eles dizem.
 */

export interface ReportFindings {
  open: ReportFinding[];
  acknowledged: ReportFinding[];
  suppressed: ReportFinding[];
  resolved: ReportFinding[];
  totals: { open: number; acknowledged: number; suppressed: number; resolved: number };
  truncated: boolean;
}

export interface ReportBuildInput {
  generatedAt: Date;
  organizationName: string;
  instance: DatabaseInstance;
  range: ReportRange;
  startMs: number;
  endMs: number;
  observedFromMs: number;
  intervalSeconds: number;
  digest: MetricsDigest;
  /** Coletores deste banco no último heartbeat do agente. */
  collectors: readonly CollectorStatus[];
  lastHeartbeatAt: Date | null;
  findings: ReportFindings;
  ruleSet: RuleSet;
  /** Métricas do servidor do agente que chegaram há pouco; vazio = servidor não avaliado (T-148). */
  hostPresent: ReadonlySet<MetricName>;
}

const MAX_GAPS = 10;
const MAX_DATABASES = 20;
const MAX_TABLESPACES = 20;
const MIN_GROWTH_SPAN_MS = 6 * 60 * 60_000;
const DAY_MS = 24 * 60 * 60_000;
/** Heartbeat mais velho que isso: o estado dos coletores pode estar desatualizado. */
const STALE_HEARTBEAT_MS = 10 * 60_000;

const iso = (t: number | null) => (t === null ? null : new Date(t).toISOString());

const SEVERITY_ORDER = ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW', 'INFO'] as const;
const SEVERITY_LABEL: Record<(typeof SEVERITY_ORDER)[number], [string, string]> = {
  CRITICAL: ['crítico', 'críticos'],
  HIGH: ['alto', 'altos'],
  MEDIUM: ['médio', 'médios'],
  LOW: ['baixo', 'baixos'],
  INFO: ['informativo', 'informativos'],
};

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

export function coverageLevel(samples: number, ratio: number | null): CoverageLevel {
  if (samples === 0 || ratio === null) return 'none';
  if (ratio >= REPORT_COVERAGE.good) return 'good';
  if (ratio >= REPORT_COVERAGE.low) return 'partial';
  return 'low';
}

function collectorsOf(input: ReportBuildInput): ReportCollector[] {
  const state = new Map(input.collectors.map((c) => [c.id, c.state]));
  return [...input.digest.collectors.entries()]
    .map(([collector, tracker]) => {
      const { cycle, intervalMs } = collectorIntervalMs(collector, input.intervalSeconds);
      const { coveredRatio, gaps } = tracker.finish(input.endMs);
      return {
        collector,
        cycle,
        intervalMs,
        samples: tracker.samples,
        coveredRatio,
        gapCount: gaps.length,
        longestGapMs: gaps.reduce((m, g) => Math.max(m, g.endMs - g.startMs), 0),
        lastSampleAt: iso(tracker.lastSampleMs),
        state: state.get(collector) ?? null,
      };
    })
    .sort((a, b) => a.collector.localeCompare(b.collector));
}

function databasesOf(digest: MetricsDigest): ReportDatabaseSize[] {
  return [...digest.sizes.entries()]
    .map(([database, { first, last }]) => {
      const span = last.t - first.t;
      const growth = last.v - first.v;
      return {
        database,
        firstBytes: first.v,
        lastBytes: last.v,
        firstAt: new Date(first.t).toISOString(),
        lastAt: new Date(last.t).toISOString(),
        growthBytes: growth,
        growthPerDayBytes: span >= MIN_GROWTH_SPAN_MS ? (growth / span) * DAY_MS : null,
      };
    })
    .sort((a, b) => b.lastBytes - a.lastBytes || a.database.localeCompare(b.database));
}

function rulesOf(input: ReportBuildInput): ReportRule[] {
  return input.ruleSet.rules
    .filter((r) => r.engines.includes(input.instance.engine))
    .map((r) => {
      const present = r.scope === 'host' ? input.hostPresent : input.digest.present;
      const missing = r.metrics.filter((m) => !present.has(m));
      return {
        id: r.id,
        version: r.version,
        title: r.title,
        evaluable: missing.length < r.metrics.length,
        missingMetrics: [...missing],
      };
    });
}

const STATEMENT_METRICS = new Set([
  'db_statement_executions',
  'db_statement_duration_ms',
  'db_statement_cpu_ms',
  'db_statement_logical_reads',
]);

function limitationsOf(
  input: ReportBuildInput,
  collectors: ReportCollector[],
  rules: ReportRule[],
): ReportLimitation[] {
  const out: ReportLimitation[] = [];
  const now = input.generatedAt.getTime();
  if (!input.lastHeartbeatAt) {
    out.push({
      kind: 'collector_error',
      subject: 'agente',
      text: 'O agente deste banco ainda não enviou heartbeat: o estado dos coletores é desconhecido.',
    });
  } else if (now - input.lastHeartbeatAt.getTime() > STALE_HEARTBEAT_MS) {
    out.push({
      kind: 'collector_error',
      subject: 'agente',
      text: `O último heartbeat do agente é de ${input.lastHeartbeatAt.toISOString()}: o estado dos coletores abaixo pode estar desatualizado.`,
    });
  }
  for (const c of input.collectors) {
    if (!c.lastError) continue;
    const kind = c.lastError.code === 'PERMISSION_DENIED' ? 'permission' : 'collector_error';
    const what = kind === 'permission' ? 'sem permissão' : `erro ${c.lastError.code}`;
    const state = c.state === 'disabled' ? ' (coletor desligado pelo agente)' : '';
    out.push({
      kind,
      subject: c.id,
      text: `Coletor ${c.id}: ${what}${state}. ${c.lastError.message}`,
    });
  }
  for (const c of collectors) {
    if (c.samples === 0 && c.state !== 'disabled') {
      out.push({
        kind: 'no_data',
        subject: c.collector,
        text: `Coletor ${c.collector}: nenhuma amostra no período.`,
      });
    }
  }
  const serverRules = new Set<string>(SERVER_RULES);
  for (const r of rules) {
    // As do servidor são explicadas uma vez só, no escopo.
    if (r.evaluable || serverRules.has(r.id)) continue;
    const statements =
      input.instance.engine === 'postgresql' &&
      r.missingMetrics.some((m) => STATEMENT_METRICS.has(m));
    out.push({
      kind: statements ? 'extension' : 'rule',
      subject: r.id,
      text:
        `Regra ${r.id} (${r.title}) não pôde ser avaliada: nenhuma amostra de ` +
        `${r.missingMetrics.join(', ')} chegou recentemente.` +
        (statements
          ? ' No PostgreSQL, isso acontece quando a extensão pg_stat_statements não está instalada no banco da conexão (o agente não instala extensões).'
          : ''),
    });
  }
  if (input.observedFromMs > input.startMs) {
    out.push({
      kind: 'no_data',
      subject: 'período',
      text: `O banco foi cadastrado em ${new Date(input.observedFromMs).toISOString()}: o período antes disso não foi monitorado.`,
    });
  }
  const has = (id: string) => rules.some((r) => r.id === id && r.evaluable);
  const server =
    has('DB-014') || has('DB-015')
      ? `Do servidor do agente, o laudo avalia só ${[
          ...(has('DB-014') ? ['o espaço em disco'] : []),
          ...(has('DB-015') ? ['a folga de memória e CPU'] : []),
        ].join(
          ' e ',
        )}. Se o banco fica em outra máquina, ela não é avaliada. O laudo não avalia o restante do sistema operacional, a velocidade dos discos nem a replicação.`
      : 'O laudo não avalia o sistema operacional, o espaço em disco do servidor nem a replicação.';
  out.push({
    kind: 'scope',
    subject: 'escopo',
    text:
      input.instance.engine === 'oracle'
        ? `${server.replace(' nem a replicação', '')} O backup é avaliado pelo histórico do RMAN no próprio banco e pelas rotinas por script cadastradas no agente: o laudo não testa se a restauração funciona. O banco de reserva só é avaliado quando o Oracle o conhece (Data Guard ou envio de logs configurado no banco): cópia de logs por script próprio não aparece.`
        : input.instance.engine === 'sqlserver'
          ? `${server} O backup é avaliado só pelas datas no histórico do SQL Server: o laudo não testa se a restauração funciona.`
          : `${server} O backup só é avaliado nas rotinas por script cadastradas no agente, pelo resultado de cada execução: o laudo não testa se a restauração funciona.`,
  });
  if (input.instance.engine === 'oracle') {
    out.push({
      kind: 'scope',
      subject: 'tablespaces',
      text: 'O uso das tablespaces é medido contra o tamanho máximo configurado (autoextend), não contra o disco livre. TEMP e UNDO não são avaliadas.',
    });
  }
  return out;
}

function severityCounts(fs: readonly ReportFinding[]): string {
  const parts: string[] = [];
  for (const s of SEVERITY_ORDER) {
    const n = fs.filter((f) => f.severity === s).length;
    if (n) parts.push(`${n} ${SEVERITY_LABEL[s][n === 1 ? 0 : 1]}`);
  }
  return parts.join(', ');
}

function summaryOf(
  input: ReportBuildInput,
  level: CoverageLevel,
  ratio: number | null,
  databases: ReportDatabaseSize[],
  limitations: ReportLimitation[],
): TechnicalReport['summary'] {
  const f = input.findings;
  const d = input.digest;
  const unresolved = [...f.open, ...f.acknowledged];
  const unresolvedTotal = f.totals.open + f.totals.acknowledged;
  const serious = unresolved.filter((x) => x.severity === 'CRITICAL' || x.severity === 'HIGH');
  const conclusive = level === 'good' || level === 'partial';
  const pct = ratio === null ? null : formatPercent(ratio);

  let headline: string;
  if (level === 'none') {
    headline = unresolvedTotal
      ? `${plural(unresolvedTotal, 'problema em aberto', 'problemas em aberto')}, mas não houve coleta no período: não é possível avaliar o estado atual do banco.`
      : 'Não houve coleta neste período: não é possível avaliar o banco.';
  } else if (unresolvedTotal) {
    headline =
      `${plural(unresolvedTotal, 'problema em aberto', 'problemas em aberto')}` +
      (serious.length
        ? `, ${serious.length} de gravidade alta ou crítica.`
        : ', nenhum de gravidade alta ou crítica.');
  } else if (level === 'good') {
    headline = 'Nenhum problema em aberto nas regras avaliadas.';
  } else if (level === 'partial') {
    headline = `Nenhum problema em aberto, mas a coleta teve lacunas (${pct} do período coberto).`;
  } else {
    headline = `Nenhum problema em aberto, mas a coleta cobriu só ${pct} do período: não dá para concluir que o banco está saudável.`;
  }

  const points: string[] = [];
  if (level !== 'none') {
    points.push(
      `A coleta cobriu ${pct} do período${level === 'good' ? '' : level === 'partial' ? ', com lacunas' : ', abaixo do mínimo para concluir sobre a saúde do banco'}.`,
    );
  }
  if (d.upSamples > 0) {
    points.push(
      d.downMs > 0
        ? `O banco ficou fora do ar por cerca de ${formatDuration(d.downMs)} no período (última queda vista em ${new Date(d.lastDownAt!).toISOString()}).`
        : 'O banco respondeu em todas as verificações do período.',
    );
  }
  if (unresolved.length) {
    points.push(`Em aberto por gravidade: ${severityCounts(unresolved)}.`);
    const top = [...unresolved]
      .sort((a, b) => SEVERITY_ORDER.indexOf(a.severity) - SEVERITY_ORDER.indexOf(b.severity))
      .slice(0, 3)
      .map((x) => x.title);
    points.push(`Principais: ${[...new Set(top)].join('; ')}.`);
  }
  if (f.totals.acknowledged) {
    points.push(
      `${plural(f.totals.acknowledged, 'problema já foi reconhecido', 'problemas já foram reconhecidos')} pela equipe e continua${f.totals.acknowledged === 1 ? '' : 'm'} em acompanhamento.`,
    );
  }
  if (f.totals.resolved) {
    points.push(
      `${plural(f.totals.resolved, 'problema foi resolvido', 'problemas foram resolvidos')} no período (resolução confirmada pela coleta).`,
    );
  }
  const growing = databases
    .filter((x) => x.growthPerDayBytes !== null && x.growthBytes > 0)
    .sort((a, b) => b.growthPerDayBytes! - a.growthPerDayBytes!)[0];
  if (growing) {
    points.push(
      `Maior crescimento: ${growing.database}, +${formatBytes(growing.growthBytes)} no período (cerca de ${formatBytes(growing.growthPerDayBytes!)} por dia), com ${formatBytes(growing.lastBytes)} no fim.`,
    );
  }
  if (d.connPeak && d.usableMax) {
    points.push(
      `Pico de conexões: ${d.connPeak.v} de ${d.usableMax} utilizáveis (${formatPercent(d.connPeak.v / d.usableMax)}).`,
    );
  }
  const relevant = limitations.filter((l) => l.kind !== 'scope').length;
  if (relevant) {
    points.push(
      `${plural(relevant, 'limitação afeta', 'limitações afetam')} esta análise; veja a seção de limitações.`,
    );
  }
  if (!conclusive && level !== 'none') {
    points.push(
      'Com a cobertura baixa, a ausência de problemas não indica que o banco está saudável.',
    );
  }
  return { conclusive, headline, points };
}

export function buildTechnicalReport(input: ReportBuildInput): TechnicalReport {
  const { digest } = input;
  digest.finishAvailability();
  const inst = digest.instance.finish(input.endMs);
  const ratio = digest.instance.samples ? inst.coveredRatio : null;
  const level = coverageLevel(digest.instance.samples, ratio);
  const collectors = collectorsOf(input);
  const allDatabases = databasesOf(digest);
  const rules = rulesOf(input);
  const limitations = limitationsOf(input, collectors, rules);
  const firstSample = digest.instance.firstSampleMs;
  const lastSample = digest.instance.lastSampleMs;

  return {
    reportVersion: REPORT_VERSION,
    generatedAt: input.generatedAt.toISOString(),
    organizationName: input.organizationName,
    instance: input.instance,
    period: {
      range: input.range,
      startMs: input.startMs,
      endMs: input.endMs,
      observedFromMs: input.observedFromMs,
    },
    summary: summaryOf(input, level, ratio, allDatabases, limitations),
    coverage: {
      level,
      ratio,
      firstSampleAt: iso(firstSample),
      lastSampleAt: iso(lastSample),
      collectors,
      gaps: [...inst.gaps]
        .sort((a, b) => b.endMs - b.startMs - (a.endMs - a.startMs) || a.startMs - b.startMs)
        .slice(0, MAX_GAPS),
      gapCount: inst.gaps.length,
    },
    availability: {
      samples: digest.upSamples,
      upRatio: digest.upSamples ? digest.upCount / digest.upSamples : null,
      downtimeMs: digest.upSamples ? digest.downMs : null,
      lastDownAt: iso(digest.lastDownAt),
    },
    capacity: {
      databases: allDatabases.slice(0, MAX_DATABASES),
      databasesTruncated: allDatabases.length > MAX_DATABASES,
      connections: {
        peak: digest.connPeak?.v ?? null,
        peakAt: iso(digest.connPeak?.t ?? null),
        usableMax: digest.usableMax,
        peakUsageRatio:
          digest.connPeak && digest.usableMax ? digest.connPeak.v / digest.usableMax : null,
      },
      tablespaces: [...digest.tablespaces.entries()]
        .map(([subject, p]) => ({ subject, usedRatio: p.v, at: new Date(p.t).toISOString() }))
        .sort((a, b) => b.usedRatio - a.usedRatio || a.subject.localeCompare(b.subject))
        .slice(0, MAX_TABLESPACES),
    },
    findings: input.findings,
    rules,
    ruleSetVersion: input.ruleSet.version,
    limitations,
  };
}
