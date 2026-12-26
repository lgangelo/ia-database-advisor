import { z } from 'zod';

/**
 * Painéis (E10-07, E10-08). Um painel é uma grade de 12 colunas com widgets do catálogo abaixo;
 * cada widget só mostra dados que a API já entrega lendo o VictoriaMetrics pelo
 * `MetricsQueryService` (painel global e painel do banco) e os achados. O navegador nunca monta
 * consulta: o widget escolhe um TIPO do catálogo, não uma métrica nem uma expressão.
 */

export const PANEL_GRID_COLUMNS = 12;
/** Linhas da grade: teto técnico para o layout não crescer sem fim. */
export const PANEL_GRID_MAX_ROWS = 200;
export const PANEL_WIDGET_MAX_HEIGHT = 12;

/** `org`: dados de todos os bancos (filtrados). `instance`: dados de um banco. */
export type WidgetScope = 'org' | 'instance';

export interface WidgetCatalogEntry {
  scope: WidgetScope;
  title: string;
  /** Para quem escolhe o widget ao montar o painel. */
  description: string;
  w: number;
  h: number;
  minW: number;
  minH: number;
}

export const WIDGET_CATALOG = {
  'org.status': {
    scope: 'org',
    title: 'Bancos por situação',
    description: 'Quantos bancos estão saudáveis, pedem atenção ou têm problema.',
    w: 4,
    h: 3,
    minW: 3,
    minH: 2,
  },
  'org.findings': {
    scope: 'org',
    title: 'Problemas abertos por gravidade',
    description: 'Problemas abertos de todos os bancos filtrados.',
    w: 4,
    h: 3,
    minW: 3,
    minH: 2,
  },
  'org.capacity': {
    scope: 'org',
    title: 'Uso de conexões',
    description: 'Os 5 bancos mais perto do limite de conexões.',
    w: 4,
    h: 3,
    minW: 3,
    minH: 2,
  },
  'org.instances': {
    scope: 'org',
    title: 'Bancos',
    description: 'Tabela com situação, sessões, conexões, problemas e último dado.',
    w: 12,
    h: 4,
    minW: 6,
    minH: 3,
  },
  'org.plain_summary': {
    scope: 'org',
    title: 'Resumo',
    description: 'Em linguagem simples: funcionando, parados, problemas e capacidade.',
    w: 6,
    h: 3,
    minW: 4,
    minH: 2,
  },
  'org.plain_instances': {
    scope: 'org',
    title: 'Situação de cada banco',
    description: 'Lista sem termos técnicos: situação, o que pede atenção e última notícia.',
    w: 12,
    h: 4,
    minW: 6,
    minH: 3,
  },
  'org.mgmt_verdict': {
    scope: 'org',
    title: 'Como estamos',
    description: 'Uma frase: os sistemas estão bem? Qual o prazo mais curto?',
    w: 12,
    h: 2,
    minW: 4,
    minH: 2,
  },
  'org.mgmt_numbers': {
    scope: 'org',
    title: 'Números',
    description: 'Sistemas com problema, tempo afetado, problemas resolvidos e backup em dia.',
    w: 12,
    h: 2,
    minW: 6,
    minH: 2,
  },
  'org.mgmt_priorities': {
    scope: 'org',
    title: 'O que decidir agora',
    description: 'Problemas em aberto com consequência, prazo e se alguém já reconheceu.',
    w: 7,
    h: 4,
    minW: 4,
    minH: 3,
  },
  'org.mgmt_backups': {
    scope: 'org',
    title: 'Se falhar hoje, o que perdemos?',
    description: 'Quanto dos bancos tem backup em dia e quais correm risco.',
    w: 5,
    h: 4,
    minW: 4,
    minH: 3,
  },
  'org.mgmt_days': {
    scope: 'org',
    title: 'Dia a dia de cada sistema',
    description: 'Uma faixa por sistema: bem, atenção, problema ou fora do ar em cada dia.',
    w: 12,
    h: 3,
    minW: 6,
    minH: 3,
  },
  'org.mgmt_problems': {
    scope: 'org',
    title: 'Problemas abertos e resolvidos',
    description: 'Por dia: estamos resolvendo mais do que aparece?',
    w: 6,
    h: 4,
    minW: 4,
    minH: 3,
  },
  'org.mgmt_storage': {
    scope: 'org',
    title: 'Crescimento do espaço',
    description: 'Espaço somado de todos os bancos no período.',
    w: 6,
    h: 4,
    minW: 4,
    minH: 3,
  },
  'org.mgmt_space': {
    scope: 'org',
    title: 'Quem ocupa o espaço',
    description: 'Parte de cada sistema no espaço total.',
    w: 5,
    h: 3,
    minW: 4,
    minH: 3,
  },
  'org.mgmt_disks': {
    scope: 'org',
    title: 'Quando o disco enche',
    description: 'Uso dos discos dos servidores e previsão no ritmo atual.',
    w: 7,
    h: 3,
    minW: 4,
    minH: 3,
  },
  'db.active_sessions': {
    scope: 'instance',
    title: 'Sessões ativas',
    description: 'Operações em andamento no banco: número atual e tendência.',
    w: 3,
    h: 2,
    minW: 2,
    minH: 2,
  },
  'db.blocked_sessions': {
    scope: 'instance',
    title: 'Sessões bloqueadas',
    description: 'Operações paradas à espera de outra, tendência e conflitos (deadlocks).',
    w: 3,
    h: 2,
    minW: 2,
    minH: 2,
  },
  'db.connection_usage': {
    scope: 'instance',
    title: 'Uso de conexões',
    description: 'Conexões abertas sobre o limite utilizável.',
    w: 3,
    h: 2,
    minW: 2,
    minH: 2,
  },
  'db.cache_hit': {
    scope: 'instance',
    title: 'Leituras pela memória (cache)',
    description: 'Parte das leituras atendida pela memória, sem ir ao disco.',
    w: 3,
    h: 2,
    minW: 2,
    minH: 2,
  },
  'db.cpu': {
    scope: 'instance',
    title: 'Uso de CPU',
    description: 'CPU do banco, quando o tipo de banco informa.',
    w: 3,
    h: 2,
    minW: 2,
    minH: 2,
  },
  'db.sessions_chart': {
    scope: 'instance',
    title: 'Sessões',
    description: 'Gráfico de sessões ativas e bloqueadas.',
    w: 6,
    h: 4,
    minW: 4,
    minH: 3,
  },
  'db.connections_chart': {
    scope: 'instance',
    title: 'Capacidade: conexões',
    description: 'Gráfico de conexões abertas e limite utilizável.',
    w: 6,
    h: 4,
    minW: 4,
    minH: 3,
  },
  'db.waits_heatmap': {
    scope: 'instance',
    title: 'Esperas por tipo (waits)',
    description: 'Mapa de calor do tempo de espera.',
    w: 6,
    h: 4,
    minW: 4,
    minH: 3,
  },
  'db.top_waits': {
    scope: 'instance',
    title: 'Maiores esperas (waits)',
    description: 'Os tipos de espera que mais tomaram tempo.',
    w: 4,
    h: 3,
    minW: 3,
    minH: 2,
  },
  'db.top_sizes': {
    scope: 'instance',
    title: 'Maiores bancos',
    description: 'Tamanho por banco da instância.',
    w: 4,
    h: 3,
    minW: 3,
    minH: 2,
  },
  'db.collectors': {
    scope: 'instance',
    title: 'Coletores do agente',
    description: 'Cada parte do agente que lê o banco e se está funcionando.',
    w: 4,
    h: 3,
    minW: 3,
    minH: 2,
  },
  'db.coverage': {
    scope: 'instance',
    title: 'Métricas que chegam (cobertura)',
    description: 'Quais métricas chegaram e quais faltam.',
    w: 4,
    h: 2,
    minW: 3,
    minH: 2,
  },
  'db.findings': {
    scope: 'instance',
    title: 'Problemas abertos',
    description: 'Problemas abertos do banco.',
    w: 6,
    h: 3,
    minW: 4,
    minH: 2,
  },
} as const satisfies Record<string, WidgetCatalogEntry>;

export type WidgetType = keyof typeof WIDGET_CATALOG;
export const WIDGET_TYPES = Object.keys(WIDGET_CATALOG) as [WidgetType, ...WidgetType[]];
export const widgetTypeSchema = z.enum(WIDGET_TYPES);

/** Versão do formato do layout. Layout de outra versão é recusado (PANEL_LAYOUT_VERSION). */
export const PANEL_LAYOUT_VERSION = 1;
/** Teto técnico de widgets num layout (o limite por organização vem do EntitlementService). */
export const PANEL_LAYOUT_MAX_WIDGETS = 60;

export const panelWidgetSchema = z
  .object({
    /** Identificador do widget dentro do layout (chave da grade). */
    id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/, 'id inválido'),
    type: widgetTypeSchema,
    x: z
      .number()
      .int()
      .min(0)
      .max(PANEL_GRID_COLUMNS - 1),
    y: z
      .number()
      .int()
      .min(0)
      .max(PANEL_GRID_MAX_ROWS - 1),
    w: z.number().int().min(1).max(PANEL_GRID_COLUMNS),
    h: z.number().int().min(1).max(PANEL_WIDGET_MAX_HEIGHT),
    /**
     * Widget de banco fixo num banco; null = usa o banco escolhido no filtro do painel. A API
     * confere que o banco é da organização (RLS) ao salvar.
     */
    instanceId: z.uuid().nullable().default(null),
  })
  .strict()
  .refine((w) => w.x + w.w <= PANEL_GRID_COLUMNS, { message: 'widget passa da largura da grade' })
  .refine((w) => w.y + w.h <= PANEL_GRID_MAX_ROWS, { message: 'widget passa da altura da grade' })
  .refine((w) => WIDGET_CATALOG[w.type].scope === 'instance' || w.instanceId === null, {
    message: 'widget da organização não fica preso a um banco',
    path: ['instanceId'],
  });
export type PanelWidget = z.infer<typeof panelWidgetSchema>;

export const panelLayoutSchema = z
  .object({
    version: z.literal(PANEL_LAYOUT_VERSION),
    widgets: z.array(panelWidgetSchema).max(PANEL_LAYOUT_MAX_WIDGETS),
  })
  .strict()
  .refine((l) => new Set(l.widgets.map((w) => w.id)).size === l.widgets.length, {
    message: 'ids de widget repetidos',
    path: ['widgets'],
  });
export type PanelLayout = z.infer<typeof panelLayoutSchema>;

// ---------------------------------------------------------------- API dos painéis (E10-08)

export const panelVisibilitySchema = z.enum(['private', 'organization']);
export type PanelVisibility = z.infer<typeof panelVisibilitySchema>;

const panelName = z
  .string()
  .trim()
  .min(1, 'informe um nome')
  .max(80, 'no máximo 80 caracteres')
  .refine((s) => !/[\p{Cc}\u2028\u2029]/u.test(s), 'caractere inválido');

/**
 * O layout chega como objeto qualquer e é validado no serviço, para a versão errada virar
 * `422 PANEL_LAYOUT_VERSION` (e não um 400 genérico) e o resto virar `400 VALIDATION_FAILED`.
 */
const layoutInput = z.object({ version: z.number().int() }).passthrough();

export const createPanelRequestSchema = z
  .object({
    name: panelName,
    visibility: panelVisibilitySchema.default('private'),
    layout: layoutInput.optional(),
  })
  .strict();
export type CreatePanelRequest = z.infer<typeof createPanelRequestSchema>;

export const updatePanelRequestSchema = z
  .object({
    /** Revisão que o cliente leu; diferente da atual → 409 PANEL_REVISION_CONFLICT. */
    revision: z.number().int().min(1),
    name: panelName.optional(),
    visibility: panelVisibilitySchema.optional(),
    layout: layoutInput.optional(),
  })
  .strict();
export type UpdatePanelRequest = z.infer<typeof updatePanelRequestSchema>;

export const panelSummarySchema = z.object({
  id: z.uuid(),
  name: z.string(),
  visibility: panelVisibilitySchema,
  owner: z.object({ id: z.uuid(), name: z.string() }),
  /** O usuário atual é o dono (só o dono edita). */
  mine: z.boolean(),
  widgets: z.number().int(),
  revision: z.number().int(),
  updatedAt: z.string(),
});
export type PanelSummary = z.infer<typeof panelSummarySchema>;

export const panelSchema = panelSummarySchema.extend({
  /**
   * null = o layout gravado não é válido no formato atual (ex.: versão antiga): `layoutError`
   * explica, e o dono pode salvar um layout novo por cima.
   */
  layout: panelLayoutSchema.nullable(),
  layoutError: z.string().nullable(),
});
export type Panel = z.infer<typeof panelSchema>;

export const listPanelsResponseSchema = z.object({
  items: z.array(panelSummarySchema),
  limits: z.object({ panels: z.number().int().nullable(), widgets: z.number().int().nullable() }),
});
export type ListPanelsResponse = z.infer<typeof listPanelsResponseSchema>;
