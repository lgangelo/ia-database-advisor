import type {
  AgentSummary,
  DashboardSeries,
  FindingSummary,
  GlobalDashboard,
  GlobalDashboardInstance,
  ManagementDayState,
  ManagementOverview,
  PanelLayout,
} from '@advisor/contracts';
import { backupState } from '@advisor/contracts/dist/backup';
import { type ChartTheme, formatBytes, formatUptime } from './dashboard';
import { bankState, type FindingsList, type Level, type OrgSummary, summarize } from './summary';

/**
 * Painel de gestão (T-132). O veredito e a situação de agora vêm das mesmas regras da Visão geral
 * (`summarize`): duas telas nunca dizem coisas diferentes do mesmo banco.
 */

const DAY = 24 * 60 * 60_000;
/** Disco que enche depois disso ainda não pede decisão; continua na lista de discos. */
const DECISION_HORIZON = 30 * DAY;

export const usesManagement = (layout: PanelLayout) =>
  layout.widgets.some((w) => w.type.startsWith('org.mgmt_'));

export const managementPeriod = (range: string): '7d' | '30d' => (range === '30d' ? '30d' : '7d');
export const periodText = (p: '7d' | '30d') => (p === '30d' ? 'últimos 30 dias' : 'últimos 7 dias');

/** A Visão geral recortada pelo filtro do painel. */
export function filteredSummary(
  data: GlobalDashboard,
  open: FindingsList | null,
  agents: AgentSummary[] | null,
): OrgSummary {
  const filtered = Boolean(data.filters.instanceId || data.filters.environment);
  if (!filtered) return summarize(data, open, null, agents);
  const ids = new Set(data.instances.map((r) => r.instance.id));
  const servers = new Set(data.instances.map((r) => r.instance.agentId));
  // Lista cortada pela paginação continua cortada: `summarize` usa as contagens da API.
  const cut = open !== null && open.total > open.items.length;
  const items =
    open?.items.filter((f) => (f.server ? servers.has(f.server.agentId) : ids.has(f.instanceId))) ??
    [];
  return summarize(
    data,
    open && { items, total: items.length + (cut ? 1 : 0) },
    null,
    agents && agents.filter((a) => servers.has(a.id)),
  );
}

/** Previsão não tem precisão de horas: a partir de 2 dias, dias inteiros. */
export const forecastText = (ms: number) =>
  ms >= 2 * DAY ? `${Math.round(ms / DAY)} dias` : formatUptime(ms);

export interface Decision {
  key: string;
  level: 'problem' | 'attention';
  title: string;
  meaning: string;
  where: string;
  since: string | null;
  /** "3 dias": quanto falta, quando dá para prever. */
  deadline: string | null;
  acknowledged: boolean | null;
  href: string;
}

/** As regras DB-012 e DB-014 escrevem a previsão no resumo do achado. */
export const deadlineOf = (f: Pick<FindingSummary, 'summary'>): string | null =>
  /enche em cerca de (\d[^.;)]*)/.exec(f.summary)?.[1]?.trim() ?? null;

export function decisions(
  s: OrgSummary,
  open: FindingsList | null,
  m: ManagementOverview | null,
): Decision[] {
  const byId = new Map((open?.items ?? []).map((f) => [f.id, f]));
  const list: Decision[] = s.items.map((i) => {
    const f = byId.get(i.key);
    return {
      key: i.key,
      level: i.level,
      title: i.title,
      meaning: i.meaning,
      where: i.where,
      since: i.since,
      deadline: f ? deadlineOf(f) : null,
      acknowledged: f ? f.status === 'ACKNOWLEDGED' : null,
      href: i.href,
    };
  });
  for (const d of m?.disks ?? []) {
    if (d.fullInMs === null || d.fullInMs > DECISION_HORIZON) continue;
    // A DB-014 já trouxe este disco como problema, com a previsão dela.
    const known = open?.items.some(
      (f) => f.ruleId === 'DB-014' && f.server?.agentId === d.agentId && f.subject === d.mount,
    );
    if (known) continue;
    list.push({
      key: `disco-${d.agentId}-${d.mount}`,
      level: 'attention',
      title: 'O disco do servidor está enchendo',
      meaning: 'Disco cheio faz o banco parar de gravar. Libere ou compre espaço antes disso.',
      where: `${d.agentName}, ${d.mount}`,
      since: null,
      deadline: forecastText(d.fullInMs),
      acknowledged: null,
      href: `/servidores/agentes/${d.agentId}`,
    });
  }
  // Mesma gravidade: o que tem prazo vem antes.
  const rank = (d: Decision) => (d.level === 'problem' ? 0 : 2) + (d.deadline ? 0 : 1);
  return list.sort((a, b) => rank(a) - rank(b));
}

export interface Slice {
  key: string;
  label: string;
  value: number;
  tone: 'ok' | 'warn' | 'bad' | 'muted' | 'c1' | 'c2' | 'c3';
}

export function bankSlices(
  rows: readonly GlobalDashboardInstance[],
  open: FindingsList | null = null,
): Slice[] {
  const levels = rows.map((r) => bankState(r, open).level);
  const slice = (level: Level, label: string, tone: Slice['tone']): Slice => ({
    key: level,
    label,
    value: levels.filter((l) => l === level).length,
    tone,
  });
  return [
    slice('ok', 'Saudável', 'ok'),
    slice('attention', 'Pede atenção', 'warn'),
    slice('problem', 'Com problema', 'bad'),
    slice('unknown', 'Não dá para confirmar', 'muted'),
  ].filter((s) => s.value > 0);
}

export interface Protection {
  slices: Slice[];
  total: number;
  ok: number;
  /** Bancos de dados sem proteção em dia, do pior ao melhor. */
  worst: { system: string; database: string; text: string; bad: boolean }[];
  /** Sistemas cujo backup o agente ainda não verifica. */
  unchecked: string[];
}

export function protection(m: ManagementOverview): Protection {
  const all = m.systems.flatMap((s) =>
    (s.backups ?? []).map((b) => ({ s, b, state: backupState(b) })),
  );
  const count = (...states: string[]) => all.filter((x) => states.includes(x.state)).length;
  const slices: Slice[] = [
    { key: 'ok', label: 'Em dia', value: count('ok'), tone: 'ok' },
    {
      key: 'late',
      label: 'Atrasado ou com falha',
      value: count('failed', 'late', 'log'),
      tone: 'warn',
    },
    {
      key: 'missing',
      label: 'Sem backup ou há mais de 7 dias',
      value: count('missing', 'old'),
      tone: 'bad',
    },
    { key: 'new', label: 'Banco novo, ainda no prazo', value: count('new'), tone: 'muted' },
  ];
  const order = ['missing', 'old', 'failed', 'late', 'log'];
  return {
    slices: slices.filter((x) => x.value > 0),
    total: all.length,
    ok: count('ok'),
    worst: all
      .filter((x) => order.includes(x.state))
      .sort((a, b) => order.indexOf(a.state) - order.indexOf(b.state) || b.b.ageMs - a.b.ageMs)
      .map(({ s, b, state }) => ({
        system: s.name,
        database: b.database,
        bad: state === 'missing' || state === 'old',
        text: b.recorded
          ? `perderia ${formatUptime(Math.min(b.ageMs, b.logAgeMs ?? Infinity))} de dados`
          : 'perderia tudo',
      })),
    unchecked: m.systems.filter((s) => s.backups === null).map((s) => s.name),
  };
}

/** Três maiores sistemas e o resto em "Outros": mais fatias que isso não se comparam. */
export function spaceShare(m: ManagementOverview): { slices: Slice[]; unknown: number } {
  const known = m.systems
    .filter((s) => s.sizeBytes !== null && s.sizeBytes > 0)
    .sort((a, b) => b.sizeBytes! - a.sizeBytes!);
  const tones = ['c1', 'c2', 'c3'] as const;
  const slices: Slice[] = known.slice(0, 3).map((s, i) => ({
    key: s.id,
    label: s.name,
    value: s.sizeBytes!,
    tone: tones[i]!,
  }));
  const rest = known.slice(3).reduce((n, s) => n + s.sizeBytes!, 0);
  if (rest) {
    slices.push({ key: 'outros', label: `Outros ${known.length - 3}`, value: rest, tone: 'muted' });
  }
  return { slices, unknown: m.systems.filter((s) => s.sizeBytes === null).length };
}

export const DAY_LABELS: Record<ManagementDayState, string> = {
  ok: 'Bem',
  attention: 'Pediu atenção',
  problem: 'Com problema',
  down: 'Fora do ar',
  no_data: 'Sem informação',
};

export function daysText(days: readonly ManagementDayState[]): string {
  const n = (s: ManagementDayState) => days.filter((d) => d === s).length;
  const known = days.length - n('no_data');
  if (!known) return 'sem informação no período';
  const bad = n('problem') + n('down');
  return bad
    ? `${bad} de ${known} ${known === 1 ? 'dia' : 'dias'} com problema`
    : 'nenhum dia com problema';
}

export const sum = (list: readonly number[]) => list.reduce((a, b) => a + b, 0);

/** Comparação em palavras; `lowerIsBetter` diz a cor, nunca só o sinal. */
export function change(
  now: number,
  before: number | null | undefined,
  format: (v: number) => string,
  lowerIsBetter: boolean,
): { text: string; tone: 'ok' | 'bad' | 'muted' } | null {
  if (before === null || before === undefined) return null;
  if (now === before) return { text: 'igual ao período anterior', tone: 'muted' };
  const less = now < before;
  return {
    text: `${less ? 'menos' : 'mais'} que no período anterior (${format(before)})`,
    tone: less === lowerIsBetter ? 'ok' : 'bad',
  };
}

export const affectedText = (ms: number) => (ms < 60_000 ? 'nenhum' : formatUptime(ms));

/** Só há crescimento com a primeira e a última medida. */
export function growthText(storage: ManagementOverview['storage']): string {
  const known = storage.filter((p): p is [number, number] => p[1] !== null);
  const [first, last] = [known[0], known.at(-1)];
  if (!first || !last) return 'O tamanho dos bancos ainda não chegou.';
  const total = `Hoje: ${formatBytes(last[1])}.`;
  if (known.length < 2) return total;
  const delta = last[1] - first[1];
  const days = Math.round((last[0] - first[0]) / DAY);
  if (delta === 0) return `${total} Sem mudança em ${days} dias.`;
  return `${total} ${delta > 0 ? 'Cresceu' : 'Diminuiu'} ${formatBytes(Math.abs(delta))} em ${days} ${days === 1 ? 'dia' : 'dias'}.`;
}

export const storageSeries = (storage: ManagementOverview['storage']): DashboardSeries[] => [
  { key: 'espaco', label: 'Espaço dos bancos', unit: 'bytes', points: storage },
];

/** Abertos e resolvidos por dia, lado a lado, com contagens inteiras. */
export function problemsOption(m: ManagementOverview, theme: ChartTheme) {
  const day = new Intl.DateTimeFormat('pt-BR', { day: '2-digit', month: '2-digit' });
  const labels = m.problems.opened.map((_, i) => day.format(new Date(m.startMs + (i + 1) * DAY)));
  const bar = (name: string, data: readonly number[], color: string) => ({
    name,
    type: 'bar',
    data,
    color,
    barMaxWidth: 14,
    barGap: '15%',
    itemStyle: { borderRadius: [4, 4, 0, 0] },
  });
  return {
    animation: false,
    textStyle: { color: theme.text, fontFamily: 'inherit' },
    grid: { left: 32, right: 8, top: 32, bottom: 24 },
    legend: {
      top: 0,
      itemWidth: 12,
      itemHeight: 8,
      textStyle: { color: theme.muted },
      icon: 'roundRect',
    },
    tooltip: {
      trigger: 'axis',
      axisPointer: { type: 'shadow' },
      backgroundColor: theme.surface,
      borderColor: theme.grid,
      textStyle: { color: theme.text },
    },
    xAxis: {
      type: 'category',
      data: labels,
      axisTick: { show: false },
      axisLine: { lineStyle: { color: theme.grid } },
      axisLabel: { color: theme.muted, hideOverlap: true },
    },
    yAxis: {
      type: 'value',
      minInterval: 1,
      axisLabel: { color: theme.muted },
      splitLine: { lineStyle: { color: theme.grid } },
    },
    series: [
      bar('Abertos', m.problems.opened, theme.series[0]!),
      bar('Resolvidos', m.problems.resolved, theme.series[1]!),
    ],
  };
}

export function sliceColor(tone: Slice['tone'], theme: ChartTheme): string {
  switch (tone) {
    case 'ok':
      return theme.success;
    case 'warn':
      return theme.warning;
    case 'bad':
      return theme.danger;
    case 'muted':
      return theme.muted;
    default:
      return theme.series[Number(tone[1]) - 1]!;
  }
}

/** Rosca: só parte de um todo, com poucas fatias; rótulos e valores ficam na legenda em texto. */
export function donutOption(
  slices: readonly Slice[],
  format: (v: number) => string,
  theme: ChartTheme,
) {
  return {
    animation: false,
    textStyle: { color: theme.text, fontFamily: 'inherit' },
    tooltip: {
      trigger: 'item',
      backgroundColor: theme.surface,
      borderColor: theme.grid,
      textStyle: { color: theme.text },
      valueFormatter: (v: unknown) => format(Number(v)),
    },
    series: [
      {
        type: 'pie',
        radius: ['68%', '96%'],
        label: { show: false },
        labelLine: { show: false },
        emphasis: { scale: false },
        itemStyle: { borderColor: theme.surface, borderWidth: slices.length > 1 ? 2 : 0 },
        data: slices.map((s) => ({
          name: s.label,
          value: s.value,
          itemStyle: { color: sliceColor(s.tone, theme) },
        })),
      },
    ],
  };
}
