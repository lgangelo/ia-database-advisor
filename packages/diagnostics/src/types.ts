import type { Engine, MetricName } from '@advisor/contracts';

/** PRODUCT §10.3. */
export const SEVERITIES = ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW', 'INFO'] as const;
export type Severity = (typeof SEVERITIES)[number];

/** Dimensões do Health Score (PRODUCT §11); o cálculo é do pacote intelligence. */
export type HealthDimension =
  'disponibilidade' | 'performance' | 'concorrencia' | 'capacidade' | 'saude_operacional';

export type RuleId =
  | 'DB-001'
  | 'DB-002'
  | 'DB-003'
  | 'DB-004'
  | 'DB-005'
  | 'DB-006'
  | 'DB-007'
  | 'DB-008'
  | 'DB-009'
  | 'DB-010'
  // DB-011 reservada: conformidade com a homologação do ERP (D-07).
  | 'DB-012'
  | 'DB-013'
  | 'DB-014'
  | 'DB-015'
  | 'DB-016'
  | 'DB-017'
  | 'DB-018';

/** Instante em milissegundos desde a época Unix (UTC). */
export type EpochMs = number;

export interface Point {
  readonly t: EpochMs;
  readonly v: number;
}

export interface Series {
  readonly metric: MetricName;
  /** Inclui os labels reservados injetados pela plataforma (ex.: `collector`). */
  readonly labels: Readonly<Record<string, string>>;
  /** Ordenados por `t`, sem duplicatas, só valores finitos. */
  readonly points: readonly Point[];
}

export interface InstanceInfo {
  readonly instanceId: string;
  readonly engine: Engine;
  readonly engineVersion?: string | undefined;
  readonly capabilities: readonly string[];
}

/** Servidor do agente, quando este banco é o que responde por ele (T-148). */
export interface ServerInfo {
  readonly name: string;
}

export interface ExpectedCollector {
  readonly collector: string;
  /** Intervalo efetivo do coletor: o da instância no ciclo rápido, nunca abaixo de 5 min no lento (T-110). */
  readonly intervalMs: number;
  /** Ciclo do coletor no agente; ausente = rápido (compatível com entradas antigas). */
  readonly cycle?: 'fast' | 'slow';
  /**
   * Desde quando o coletor deveria estar enviando: o mais recente entre o cadastro do banco e o
   * início do agente (carência da DB-010; ausente = sem carência).
   */
  readonly since?: EpochMs;
}

/**
 * Parâmetro de regra (limiar, janela, duração). `provisional: true` marca valores
 * que o documento mestre não define: valem até o responsável decidir e podem
 * ser trocados por chamada (`EvaluateOptions.params`).
 */
export interface ParamSpec {
  readonly value: number;
  readonly unit: 'ms' | 'ratio' | 'sessions' | 'count' | 'bytes';
  readonly provisional: boolean;
  readonly description: string;
}

export type ParamSpecs = Readonly<Record<string, ParamSpec>> & { readonly windowMs: ParamSpec };

export interface EvidenceInput {
  /** `resolution` é só do ciclo de vida (E11-11): regras usam os outros três. */
  readonly kind: 'series' | 'absence' | 'threshold' | 'resolution';
  readonly description: string;
  readonly metric?: MetricName;
  readonly labels?: Readonly<Record<string, string>>;
  readonly points?: readonly Point[];
  readonly values?: Readonly<Record<string, number | string | boolean | null>>;
}

export interface Evidence extends EvidenceInput {
  /** Referência estável dentro do finding (ex.: `E1`), citada pela IA em `evidence_refs`. */
  readonly ref: string;
  /** true quando `points` foi cortado para caber no limite de evidência. */
  readonly truncated?: boolean;
}

/** O que a regra devolve para cada problema encontrado; o engine completa o resto. */
export interface FindingDraft {
  /** O que foi afetado (ex.: nome do coletor, `instance`). Compõe a chave de deduplicação. */
  readonly subject: string;
  readonly severity: Severity;
  /** Valores para os templates de finding e recomendação. */
  readonly vars: Readonly<Record<string, string | number>>;
  readonly evidence: readonly EvidenceInput[];
}

/** Assunto medido nesta avaliação e normal, numa regra que disparou por outro assunto. */
export interface ClearedSubject {
  readonly subject: string;
  /** Motivo objetivo, com o que foi medido (vira a evidência de resolução). */
  readonly reason: string;
}

export type RuleEvaluation =
  | { readonly status: 'ok'; readonly reason: string }
  | { readonly status: 'insufficient_data'; readonly reason: string }
  /** A regra rodou mas o sinal não informa nada nesta instância (ex.: SQL Server sem limite de conexões). */
  | { readonly status: 'not_applicable'; readonly reason: string }
  | {
      readonly status: 'triggered';
      readonly findings: readonly FindingDraft[];
      /** Só assuntos com dado e normais; o que não foi medido fica de fora e não resolve. */
      readonly cleared?: readonly ClearedSubject[];
    };

/** Nível habitual de um assunto nas janelas comparáveis (E11-12). */
export interface BaselineValue {
  readonly value: number;
  /** 'weekly': mesma hora e dia da semana; 'daily': mesma hora dos dias anteriores. */
  readonly kind: 'weekly' | 'daily';
  /** Janelas com dado para o assunto (a mediana é entre elas). */
  readonly windows: number;
}

/** O que o assunto valia numa janela comparável do passado (a mesma hora, dias atrás). */
export interface HistoryPoint {
  readonly daysBack: number;
  readonly value: number;
}

/** Linha de base de uma regra numa hora (calculada pelo avaliador, cacheada por hora). */
export interface RuleBaseline {
  /** Fim da hora cheia a que a baseline se refere. */
  readonly slotEnd: EpochMs;
  readonly subjects: Readonly<Record<string, BaselineValue>>;
  /** Valor de cada assunto em cada janela com dado, da mais recente para a mais antiga. */
  readonly history?: Readonly<Record<string, readonly HistoryPoint[]>>;
  /** Janelas comparáveis com algum dado. */
  readonly weeklyWindows: number;
  readonly dailyWindows: number;
  /** Falha ao ler o histórico (a regra volta ao limiar fixo). */
  readonly error?: string;
}

export type BaselineLookup =
  | ({ readonly available: true } & BaselineValue)
  | { readonly available: false; readonly reason: string };

/** O que a regra vê numa janela comparável: as séries cortadas e os mesmos parâmetros. */
export interface BaselineView {
  readonly windowStart: EpochMs;
  readonly windowEnd: EpochMs;
  readonly params: Readonly<Record<string, number>>;
  readonly expectedCollectors: readonly ExpectedCollector[];
  series(metric: MetricName): readonly Series[];
}

export interface BaselineSpec {
  /** Duração de cada janela comparável. */
  readonly spanMs: number;
  /** Métricas lidas nas janelas comparáveis (subconjunto de `metrics` da regra). */
  readonly metrics: readonly MetricName[];
  /** Nível de cada assunto na janela; assunto sem dado suficiente fica de fora. */
  summarize(view: BaselineView): Readonly<Record<string, number>>;
}

export interface RuleContext<K extends string = string> {
  readonly instance: InstanceInfo;
  /** Só nas regras de escopo `host`. */
  readonly server: ServerInfo | null;
  readonly windowStart: EpochMs;
  readonly windowEnd: EpochMs;
  readonly params: Readonly<Record<K | 'windowMs', number>>;
  readonly expectedCollectors: readonly ExpectedCollector[];
  /**
   * true se esta regra tem achado não resolvido com este `subject` (vem de
   * `EvaluateOptions.openFindings`). Base da histerese: a regra decide quando resolver.
   */
  isOpen(subject: string): boolean;
  /**
   * true se a regra `ruleId` disparou nesta avaliação (precisa vir antes no conjunto)
   * ou tem achado não resolvido nesta instância.
   */
  isActive(ruleId: RuleId): boolean;
  /**
   * Amostra mais antiga que o agente ainda tem no buffer, segundo um heartbeat recente (null =
   * nada pendente ou heartbeat velho). Dado em trânsito não é coletor parado (DB-010).
   */
  readonly agentBacklogFrom: EpochMs | null;
  /** Séries da métrica já cortadas para a janela da regra ([start, end]). */
  series(metric: MetricName): readonly Series[];
  /**
   * Linha de base histórica do assunto (E11-12). Sem histórico suficiente, `available` é
   * false e `reason` diz por quê: a regra usa só o limiar fixo e registra isso na evidência.
   */
  baseline(subject: string): BaselineLookup;
  /**
   * Valores do assunto nas janelas comparáveis (dias 1 a 6 e semanas 1 a 4), da mais recente
   * para a mais antiga; janela sem dado fica de fora. null = histórico não lido (ou falhou).
   */
  history(subject: string): readonly HistoryPoint[] | null;
}

export interface RuleDefinition<P extends ParamSpecs = ParamSpecs> {
  readonly id: RuleId;
  /** Sobe a cada mudança de lógica, limiar padrão ou template. */
  readonly version: number;
  readonly title: string;
  /**
   * `host`: o problema é do servidor do agente, não do banco. Roda uma vez por servidor, na
   * avaliação do banco que responde por ele (T-148). Ausente = do banco.
   */
  readonly scope?: 'host';
  readonly dimension: HealthDimension;
  readonly engines: readonly Engine[];
  /** null = sem versão mínima definida (pendência P-27). */
  readonly minEngineVersion: Readonly<Partial<Record<Engine, string>>> | null;
  readonly requiredCapabilities: readonly string[];
  readonly metrics: readonly MetricName[];
  readonly params: P;
  readonly defaultSeverity: Severity;
  /** true enquanto a severidade não for confirmada pelo responsável. */
  readonly severityProvisional: boolean;
  /** Placeholders `{nome}` preenchidos com `FindingDraft.vars`. */
  readonly findingTemplate: string;
  readonly recommendationTemplate: string;
  /** Linha de base histórica que a regra usa (E11-12); sem ela, só limiares fixos. */
  readonly baseline?: BaselineSpec;
  /**
   * Tempo normal exigido antes de resolver (T-126), contado da última detecção. Só para regra
   * que olha as coletas mais recentes; as que procuram um trecho na janela já seguram o achado
   * até o trecho sair dela. No ciclo lento vale o maior entre este valor e 3 intervalos.
   */
  readonly resolveAfter?: { readonly ms: number; readonly cycle: 'fast' | 'slow' };
  evaluate(ctx: RuleContext<Extract<keyof P, string>>): RuleEvaluation;
}

export interface Finding {
  readonly ruleId: RuleId;
  readonly ruleVersion: number;
  readonly instanceId: string;
  readonly engine: Engine;
  readonly severity: Severity;
  readonly dimension: HealthDimension;
  /** `regra:instância:assunto`, sem tempo: o mesmo problema gera a mesma chave (E11-11). */
  readonly dedupKey: string;
  readonly subject: string;
  readonly title: string;
  readonly summary: string;
  readonly recommendation: string;
  readonly window: { readonly start: EpochMs; readonly end: EpochMs };
  readonly evidence: readonly Evidence[];
  /** Parâmetros efetivamente usados, para rastrear limiares provisórios. */
  readonly params: Readonly<
    Record<string, { readonly value: number; readonly provisional: boolean }>
  >;
}

export type RuleResult =
  | {
      readonly ruleId: RuleId;
      readonly ruleVersion: number;
      /** Início da janela usada pela regra (= windowEnd quando a regra não rodou). */
      readonly windowStart: EpochMs;
      readonly resolveAfterMs?: number;
      readonly status: 'not_applicable' | 'ok' | 'insufficient_data';
      readonly reason: string;
      readonly findings: readonly [];
    }
  | {
      readonly ruleId: RuleId;
      readonly ruleVersion: number;
      readonly windowStart: EpochMs;
      readonly resolveAfterMs?: number;
      readonly status: 'triggered';
      readonly cleared?: readonly ClearedSubject[];
      readonly findings: readonly Finding[];
    };

export interface EvaluationReport {
  readonly ruleSetVersion: number;
  readonly instanceId: string;
  readonly windowEnd: EpochMs;
  readonly results: readonly RuleResult[];
  readonly findings: readonly Finding[];
}
