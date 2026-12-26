import type { MetricName } from '@advisor/contracts';
import {
  evaluationInputSchema,
  normalizePoints,
  sliceSeries,
  type EvaluationInput,
  slowIntervalMs,
} from './series';
import type {
  Evidence,
  EvidenceInput,
  EvaluationReport,
  Finding,
  FindingDraft,
  ParamSpecs,
  RuleContext,
  RuleDefinition,
  RuleId,
  RuleBaseline,
  RuleResult,
  Series,
} from './types';
import { missingBaselineReason } from './baseline';

/** Limite de pontos por evidência; o excesso é cortado mantendo início e fim do trecho. */
export const MAX_EVIDENCE_POINTS = 120;

export class RuleConfigError extends Error {
  override readonly name = 'RuleConfigError';
}

/** Mantém o tipo dos parâmetros na definição e devolve a forma genérica usada pelo engine. */
export function defineRule<P extends ParamSpecs>(def: RuleDefinition<P>): RuleDefinition {
  return def as unknown as RuleDefinition;
}

/** Conjunto de regras versionadas. Pode haver mais de uma versão por regra; vale a maior. */
export class RuleRegistry {
  private readonly byKey = new Map<string, RuleDefinition>();

  constructor(definitions: readonly RuleDefinition[] = []) {
    for (const d of definitions) this.register(d);
  }

  register(def: RuleDefinition): void {
    if (!Number.isInteger(def.version) || def.version < 1) {
      throw new RuleConfigError(`${def.id}: versão inválida (${def.version})`);
    }
    const key = `${def.id}@${def.version}`;
    if (this.byKey.has(key)) throw new RuleConfigError(`${key} já registrada`);
    this.byKey.set(key, def);
  }

  get(id: RuleId, version?: number): RuleDefinition | undefined {
    if (version !== undefined) return this.byKey.get(`${id}@${version}`);
    let best: RuleDefinition | undefined;
    for (const d of this.byKey.values()) {
      if (d.id === id && (!best || d.version > best.version)) best = d;
    }
    return best;
  }

  /** A versão mais recente de cada regra, em ordem de id. */
  latest(): RuleDefinition[] {
    const ids = [...new Set([...this.byKey.values()].map((d) => d.id))].sort();
    return ids.map((id) => this.get(id)).filter((d): d is RuleDefinition => d !== undefined);
  }
}

/** Substitui `{nome}`; placeholder sem valor é erro de definição, nunca texto vazio. */
export function renderTemplate(
  template: string,
  vars: Readonly<Record<string, string | number>>,
): string {
  return template.replace(/\{(\w+)\}/g, (_, key: string) => {
    const v = vars[key];
    if (v === undefined) throw new RuleConfigError(`template sem valor para {${key}}`);
    return String(v);
  });
}

export function resolveParams(
  def: RuleDefinition,
  overrides: Readonly<Record<string, number>> = {},
): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [k, spec] of Object.entries(def.params)) out[k] = spec.value;
  for (const [k, v] of Object.entries(overrides)) {
    if (!(k in def.params)) throw new RuleConfigError(`${def.id}: parâmetro desconhecido ${k}`);
    if (!Number.isFinite(v) || v < 0) {
      throw new RuleConfigError(`${def.id}: valor inválido para ${k}`);
    }
    out[k] = v;
  }
  if (!(out.windowMs! > 0)) throw new RuleConfigError(`${def.id}: windowMs precisa ser > 0`);
  return out;
}

function trimPoints(e: EvidenceInput): { points?: EvidenceInput['points']; truncated?: boolean } {
  if (!e.points) return {};
  if (e.points.length <= MAX_EVIDENCE_POINTS) return { points: e.points };
  const half = MAX_EVIDENCE_POINTS / 2;
  return {
    points: [...e.points.slice(0, half), ...e.points.slice(-half)],
    truncated: true,
  };
}

function buildFinding(
  def: RuleDefinition,
  ctx: RuleContext,
  draft: FindingDraft,
  overridden: ReadonlySet<string>,
): Finding {
  if (draft.evidence.length === 0) {
    throw new RuleConfigError(`${def.id}: finding sem evidência`);
  }
  const evidence: Evidence[] = draft.evidence.map((e, i) => ({
    ...e,
    ...trimPoints(e),
    ref: `E${i + 1}`,
  }));
  const params: Record<string, { value: number; provisional: boolean }> = {};
  for (const [k, spec] of Object.entries(def.params)) {
    // Valor trocado por quem chamou deixa de ser o padrão provisório do código.
    params[k] = { value: ctx.params[k]!, provisional: spec.provisional && !overridden.has(k) };
  }
  return {
    ruleId: def.id,
    ruleVersion: def.version,
    instanceId: ctx.instance.instanceId,
    engine: ctx.instance.engine,
    severity: draft.severity,
    dimension: def.dimension,
    dedupKey: `${def.id}:${ctx.instance.instanceId}:${draft.subject}`,
    subject: draft.subject,
    title: def.title,
    summary: renderTemplate(def.findingTemplate, draft.vars),
    recommendation: renderTemplate(def.recommendationTemplate, draft.vars),
    window: { start: ctx.windowStart, end: ctx.windowEnd },
    evidence,
    params,
  };
}

export interface OpenFindingRef {
  readonly ruleId: RuleId;
  readonly subject: string;
}

export interface EvaluateOptions {
  /** Parâmetros por regra, sobrepondo os padrões (provisórios) da definição. */
  readonly params?: Readonly<Partial<Record<RuleId, Readonly<Record<string, number>>>>>;
  /** Achados não resolvidos desta instância (histerese da DB-004, supressão da DB-010). */
  readonly openFindings?: readonly OpenFindingRef[];
  /** Linhas de base históricas por regra (E11-12), calculadas pelo avaliador. */
  readonly baselines?: Readonly<Partial<Record<RuleId, RuleBaseline>>>;
}

/** Conjunto versionado de regras; a versão sobe quando entra, sai ou muda de versão uma regra. */
export interface RuleSet {
  readonly version: number;
  readonly rules: readonly RuleDefinition[];
}

/**
 * Avalia as regras sobre as séries de uma instância. Função pura: mesma entrada,
 * mesma saída; nada de relógio, rede ou banco.
 */
export function evaluate(
  input: EvaluationInput,
  ruleSet: RuleSet,
  options: EvaluateOptions = {},
): EvaluationReport {
  const parsed = evaluationInputSchema.parse(input);
  const all: Series[] = parsed.series.map((s) => ({
    metric: s.metric,
    labels: s.labels,
    points: normalizePoints(s.samples),
  }));
  const results: RuleResult[] = [];
  const open = options.openFindings ?? [];

  for (const def of ruleSet.rules) {
    const base = { ruleId: def.id, ruleVersion: def.version, windowStart: parsed.windowEnd };
    if (!def.engines.includes(parsed.instance.engine)) {
      results.push({
        ...base,
        status: 'not_applicable',
        reason: `regra não se aplica a ${parsed.instance.engine}`,
        findings: [],
      });
      continue;
    }
    const missing = def.requiredCapabilities.filter(
      (c) => !parsed.instance.capabilities.includes(c),
    );
    if (missing.length) {
      results.push({
        ...base,
        status: 'not_applicable',
        reason: `capabilities ausentes: ${missing.join(', ')}`,
        findings: [],
      });
      continue;
    }

    if (def.scope === 'host' && !parsed.server) {
      results.push({
        ...base,
        status: 'not_applicable',
        reason: 'regra do servidor: sem métricas dele ou avaliada em outro banco do mesmo servidor',
        findings: [],
      });
      continue;
    }

    const overrides = options.params?.[def.id] ?? {};
    const params = resolveParams(def, overrides);
    const windowEnd = parsed.windowEnd;
    const windowStart = windowEnd - params.windowMs!;
    const cache = new Map<MetricName, Series[]>();
    const ctx: RuleContext = {
      instance: parsed.instance,
      server: parsed.server ?? null,
      windowStart,
      windowEnd,
      params,
      expectedCollectors: parsed.expectedCollectors,
      agentBacklogFrom: parsed.agentBacklogFrom,
      isOpen: (subject) => open.some((f) => f.ruleId === def.id && f.subject === subject),
      isActive: (ruleId) =>
        open.some((f) => f.ruleId === ruleId) ||
        results.some((r) => r.ruleId === ruleId && r.status === 'triggered'),
      baseline(subject) {
        const b = def.baseline ? options.baselines?.[def.id] : undefined;
        const v = b?.subjects[subject];
        if (v) return { available: true, ...v };
        return {
          available: false,
          reason: def.baseline ? missingBaselineReason(b) : 'regra sem linha de base histórica',
        };
      },
      history(subject) {
        const b = def.baseline ? options.baselines?.[def.id] : undefined;
        if (!b || b.error) return null;
        return b.history?.[subject] ?? [];
      },
      series(metric) {
        let found = cache.get(metric);
        if (!found) {
          found = all
            .filter((s) => s.metric === metric)
            .map((s) => sliceSeries(s, windowStart, windowEnd));
          cache.set(metric, found);
        }
        return found;
      },
    };

    const outcome = def.evaluate(ctx);
    const hold = def.resolveAfter;
    const ran = {
      ...base,
      windowStart,
      ...(hold && {
        resolveAfterMs:
          hold.cycle === 'slow'
            ? Math.max(hold.ms, 3 * slowIntervalMs(parsed.expectedCollectors))
            : hold.ms,
      }),
    };
    if (outcome.status === 'triggered') {
      const overridden = new Set(Object.keys(overrides));
      results.push({
        ...ran,
        status: 'triggered',
        ...(outcome.cleared?.length && { cleared: outcome.cleared }),
        findings: outcome.findings.map((d) => buildFinding(def, ctx, d, overridden)),
      });
    } else {
      results.push({ ...ran, status: outcome.status, reason: outcome.reason, findings: [] });
    }
  }

  return {
    ruleSetVersion: ruleSet.version,
    instanceId: parsed.instance.instanceId,
    windowEnd: parsed.windowEnd,
    results,
    findings: results.flatMap((r) => r.findings),
  };
}
