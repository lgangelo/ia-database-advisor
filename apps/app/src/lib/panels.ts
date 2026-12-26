import {
  type GlobalDashboard,
  type GlobalDashboardInstance,
  PANEL_LAYOUT_VERSION,
  type PanelLayout,
  type PanelWidget,
  WIDGET_CATALOG,
  type WidgetType,
} from '@advisor/contracts';

/** Painéis prontos por papel (E10-07): o mesmo formato de layout dos personalizados (E10-08). */
export type RolePanelKey = 'dba' | 'desenvolvedor' | 'gestor';

export interface RolePanel {
  key: RolePanelKey;
  title: string;
  description: string;
  layout: PanelLayout;
}

const w = (
  id: string,
  type: WidgetType,
  x: number,
  y: number,
  size?: { w?: number; h?: number },
): PanelWidget => ({
  id,
  type,
  x,
  y,
  w: size?.w ?? WIDGET_CATALOG[type].w,
  h: size?.h ?? WIDGET_CATALOG[type].h,
  instanceId: null,
});

export const ROLE_PANELS: readonly RolePanel[] = [
  {
    key: 'gestor',
    title: 'Gestão',
    description: 'Risco, prazo e tendência de todos os sistemas. Sem termos técnicos.',
    layout: {
      version: PANEL_LAYOUT_VERSION,
      widgets: [
        w('veredito', 'org.mgmt_verdict', 0, 0),
        w('numeros', 'org.mgmt_numbers', 0, 2),
        w('decidir', 'org.mgmt_priorities', 0, 4),
        w('backup', 'org.mgmt_backups', 7, 4),
        w('dias', 'org.mgmt_days', 0, 8),
        w('problemas', 'org.mgmt_problems', 0, 11),
        w('crescimento', 'org.mgmt_storage', 6, 11),
        w('espaco', 'org.mgmt_space', 0, 15),
        w('discos', 'org.mgmt_disks', 5, 15),
      ],
    },
  },
  {
    key: 'dba',
    title: 'DBA',
    description:
      'Situação, capacidade e problemas de todos os bancos, e sessões, esperas (waits) e coletores de um banco por vez.',
    layout: {
      version: PANEL_LAYOUT_VERSION,
      widgets: [
        w('estado', 'org.status', 0, 0),
        w('achados', 'org.findings', 4, 0),
        w('capacidade', 'org.capacity', 8, 0),
        w('bancos', 'org.instances', 0, 3),
        w('sessoes-ativas', 'db.active_sessions', 0, 7),
        w('bloqueadas', 'db.blocked_sessions', 3, 7),
        w('conexoes', 'db.connection_usage', 6, 7),
        w('cache', 'db.cache_hit', 9, 7),
        w('grafico-sessoes', 'db.sessions_chart', 0, 9),
        w('grafico-conexoes', 'db.connections_chart', 6, 9),
        w('waits', 'db.waits_heatmap', 0, 13),
        w('top-waits', 'db.top_waits', 6, 13, { w: 6 }),
        w('coletores', 'db.collectors', 0, 17),
        w('cobertura', 'db.coverage', 4, 17),
        w('tamanhos', 'db.top_sizes', 8, 17),
      ],
    },
  },
  {
    key: 'desenvolvedor',
    title: 'Desenvolvimento',
    description: 'Esperas, bloqueios e problemas de um banco por vez: onde a aplicação espera.',
    layout: {
      version: PANEL_LAYOUT_VERSION,
      widgets: [
        w('bloqueadas', 'db.blocked_sessions', 0, 0),
        w('sessoes-ativas', 'db.active_sessions', 3, 0),
        w('conexoes', 'db.connection_usage', 6, 0),
        w('cache', 'db.cache_hit', 9, 0),
        w('top-waits', 'db.top_waits', 0, 2, { w: 5, h: 4 }),
        w('waits', 'db.waits_heatmap', 5, 2, { w: 7 }),
        w('grafico-sessoes', 'db.sessions_chart', 0, 6, { w: 12 }),
        w('achados', 'db.findings', 0, 10, { w: 12 }),
      ],
    },
  },
];

export function rolePanel(key: string): RolePanel | undefined {
  return ROLE_PANELS.find((p) => p.key === key);
}

/** Algum widget do layout precisa de um banco escolhido no filtro? */
export function needsFilterInstance(layout: PanelLayout): boolean {
  return layout.widgets.some((x) => WIDGET_CATALOG[x.type].scope === 'instance' && !x.instanceId);
}

/** Banco que os widgets de um banco só mostram num painel. */
export interface PanelBank {
  /** O painel inteiro é de um banco: não há "Todos" nem filtro de ambiente. */
  single: boolean;
  /** O escolhido no filtro ou, sem escolha, o primeiro da lista. null = nenhum disponível. */
  id: string | null;
  /** true quando ninguém escolheu e o primeiro da lista foi usado. */
  automatic: boolean;
}

/** Painel que precisa de banco nunca fica vazio à espera de escolha: abre no primeiro. */
export function panelBank(
  layout: PanelLayout,
  filters: { instanceId: string | null; environment: string | null },
  banks: readonly { id: string; environment: string }[],
): PanelBank {
  const needs = needsFilterInstance(layout);
  const single = needs && layout.widgets.every((x) => WIDGET_CATALOG[x.type].scope === 'instance');
  if (filters.instanceId || !needs) return { single, id: filters.instanceId, automatic: false };
  const first = banks.find(
    (b) => single || !filters.environment || b.environment === filters.environment,
  );
  return { single, id: first?.id ?? null, automatic: !!first };
}

/** Ordem de leitura (linha, depois coluna): a do celular e a do leitor de tela. */
export function readingOrder<T extends { x: number; y: number }>(items: readonly T[]): T[] {
  return [...items].sort((a, b) => a.y - b.y || a.x - b.x);
}

// ---------------------------------------------------------------- Gestão: linguagem simples

/** O banco responde? Não diz se há problema: para isso, `bankState`. */
export type PlainState = 'ok' | 'stopped' | 'unknown';

export function plainState(r: GlobalDashboardInstance): PlainState {
  if (r.health === 'up') return 'ok';
  if (r.health === 'down') return 'stopped';
  return 'unknown';
}

/** Perto do limite de acessos simultâneos (conexões) a partir de 80%. */
export const CAPACITY_WARN = 0.8;

export interface PlainSummary {
  total: number;
  ok: number;
  stopped: number;
  unknown: number;
  /** Achados Crítico + Alto. */
  urgent: number;
  /** Achados Médio + Baixo. */
  watch: number;
  /** Bancos acima de CAPACITY_WARN; null = nenhum banco informou capacidade. */
  nearCapacity: number | null;
  /** Bancos que não informaram conexões e limite. */
  capacityUnknown: number;
  measurementsDown: boolean;
}

export function plainSummary(g: GlobalDashboard): PlainSummary {
  const states = g.instances.map(plainState);
  const usage = g.instances
    .map((r) => r.stats.connectionUsage.current)
    .filter((v): v is number => v !== null);
  const s = g.totals.findingsBySeverity;
  return {
    total: g.instances.length,
    ok: states.filter((x) => x === 'ok').length,
    stopped: states.filter((x) => x === 'stopped').length,
    unknown: states.filter((x) => x === 'unknown').length,
    urgent: s.CRITICAL + s.HIGH,
    watch: s.MEDIUM + s.LOW,
    nearCapacity: usage.length === 0 ? null : usage.filter((v) => v >= CAPACITY_WARN).length,
    capacityUnknown: g.instances.length - usage.length,
    measurementsDown: !g.metricsAvailable,
  };
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** Frases do resumo de gestão, na ordem em que aparecem. */
export function plainSummaryLines(
  p: PlainSummary,
): { text: string; tone: 'ok' | 'warn' | 'bad' | 'muted' }[] {
  if (p.total === 0) return [{ text: 'Nenhum banco neste filtro.', tone: 'muted' }];
  const lines: { text: string; tone: 'ok' | 'warn' | 'bad' | 'muted' }[] = [];
  const allOk = p.total === 1 ? 'O banco está no ar.' : `Todos os ${p.total} bancos estão no ar.`;
  lines.push({
    text: p.ok === p.total ? allOk : `${p.ok} de ${plural(p.total, 'banco', 'bancos')} no ar.`,
    // No ar com problema urgente não é motivo para verde.
    tone: p.ok < p.total ? 'warn' : p.urgent ? 'muted' : 'ok',
  });
  if (p.stopped)
    lines.push({ text: `${plural(p.stopped, 'banco parado', 'bancos parados')}.`, tone: 'bad' });
  if (p.unknown)
    lines.push({
      text: `${plural(p.unknown, 'banco', 'bancos')} sem informação recente: não dá para dizer se ${p.unknown === 1 ? 'está' : 'estão'} no ar.`,
      tone: 'warn',
    });
  if (p.measurementsDown)
    lines.push({
      text: 'As medições estão fora do ar agora; os problemas já encontrados continuam valendo.',
      tone: 'warn',
    });
  // Com banco parado, "nenhum problema urgente" seria uma contradição na mesma lista.
  if (p.urgent || !p.stopped)
    lines.push(
      p.urgent
        ? {
            text: `${plural(p.urgent, 'problema urgente', 'problemas urgentes')} para resolver.`,
            tone: 'bad',
          }
        : { text: 'Nenhum problema urgente em aberto.', tone: 'ok' },
    );
  if (p.watch)
    lines.push({ text: `${plural(p.watch, 'ponto', 'pontos')} para acompanhar.`, tone: 'muted' });
  lines.push(
    p.nearCapacity === null
      ? { text: 'Sem informação sobre a capacidade de acessos simultâneos.', tone: 'muted' }
      : p.nearCapacity
        ? {
            text: `${plural(p.nearCapacity, 'banco perto', 'bancos perto')} do limite de acessos simultâneos.`,
            tone: 'warn',
          }
        : p.capacityUnknown
          ? {
              text: `${p.total - p.capacityUnknown} com folga de acessos simultâneos; ${p.capacityUnknown} sem informação.`,
              tone: 'muted',
            }
          : { text: 'Todos com folga de acessos simultâneos.', tone: 'ok' },
  );
  return lines;
}

/** O que pede atenção num banco, sem jargão. */
export function plainAttention(r: GlobalDashboardInstance): string {
  const s = r.findings.bySeverity;
  const urgent = s.CRITICAL + s.HIGH;
  const watch = s.MEDIUM + s.LOW;
  if (urgent) return `${plural(urgent, 'problema urgente', 'problemas urgentes')}`;
  if (watch) return `${plural(watch, 'ponto', 'pontos')} para acompanhar`;
  // Sem informação do banco, "nada pendente" seria um falso "tudo bem".
  return plainState(r) === 'unknown' ? 'Sem informação para avaliar' : 'Nada pendente';
}
