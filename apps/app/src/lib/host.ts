import type {
  AgentSummary,
  CollectorStatus,
  DashboardSeries,
  HostDashboard,
  HostSupportStatus,
} from '@advisor/contracts';
import { formatBytes, formatValue, NO_DATA, timeSeriesOption } from './dashboard';

/**
 * Página do servidor (E09-25, T-121): textos e formatação. Sem dado, a tela explica o motivo;
 * nunca mostra zero no lugar de "sem dado".
 */

const load = new Intl.NumberFormat('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** Carga média com duas casas (1,50), que `formatValue` arredondaria para inteiro. */
export function formatLoad(value: number | null): string {
  return value === null || !Number.isFinite(value) ? NO_DATA : load.format(value);
}

export function formatRate(value: number | null): string {
  return value === null || !Number.isFinite(value) ? NO_DATA : `${formatBytes(value)}/s`;
}

/** Título e explicação quando a página não tem números. `null` = há dado. */
export function hostStatusText(status: HostSupportStatus): { title: string; body: string } | null {
  switch (status) {
    case 'ok':
      return null;
    case 'feature_disabled':
      return {
        title: 'Métricas do servidor não estão liberadas para esta organização',
        body: 'O agente só coleta CPU, memória, disco e rede da máquina quando o recurso está liberado. Os bancos continuam monitorados normalmente.',
      };
    case 'os_not_supported':
      return {
        title: 'Coleta do servidor ainda não disponível neste sistema',
        body: 'Por enquanto o agente coleta as métricas da máquina só no Linux. Os bancos deste servidor continuam monitorados normalmente.',
      };
    case 'no_data':
      return {
        title: 'Ainda não há métricas deste servidor no intervalo',
        body: 'Confira se o agente está online e atualizado: versões anteriores à coleta do servidor mandam só as métricas dos bancos. Depois de atualizar, a primeira coleta aparece aqui em até um minuto.',
      };
  }
}

/** Gráfico de bytes por segundo: mesmo gráfico dos painéis, com "/s" nos valores. */
export function rateSeriesOption(
  series: readonly DashboardSeries[],
  theme: Parameters<typeof timeSeriesOption>[1],
) {
  const base = timeSeriesOption(series, theme);
  return {
    ...base,
    tooltip: {
      ...base.tooltip,
      valueFormatter: (v: unknown) => formatRate(typeof v === 'number' ? v : null),
    },
    yAxis: {
      ...base.yAxis,
      axisLabel: { ...base.yAxis.axisLabel, formatter: (v: number) => formatRate(v) },
    },
  };
}

/** Carga tem fração (1,17): o eixo não pode arredondar para inteiro como as contagens. */
export function loadSeriesOption(
  series: readonly DashboardSeries[],
  theme: Parameters<typeof timeSeriesOption>[1],
) {
  const base = timeSeriesOption(series, theme);
  return {
    ...base,
    tooltip: {
      ...base.tooltip,
      valueFormatter: (v: unknown) => formatLoad(typeof v === 'number' ? v : null),
    },
    yAxis: {
      ...base.yAxis,
      minInterval: 0,
      axisLabel: { ...base.yAxis.axisLabel, formatter: (v: number) => formatLoad(v) },
    },
  };
}

/** O que a carga quer dizer, comparada ao número de CPUs. */
export function loadNote(load1: number | null, cpus: number | null): string {
  if (load1 === null || !cpus) return 'Comparar com o número de CPUs.';
  const n = `${cpus} ${cpus === 1 ? 'CPU' : 'CPUs'}`;
  return load1 > cpus
    ? `Acima do que ${n} ${cpus === 1 ? 'atende' : 'atendem'}: há tarefas na fila.`
    : `Dentro do que ${n} ${cpus === 1 ? 'atende' : 'atendem'}.`;
}

/** Linha da tabela de sistemas de arquivos. */
export function filesystemText(f: HostDashboard['filesystems'][number]): {
  used: string;
  free: string;
  size: string;
} {
  return {
    used: formatValue(f.usedRatio, 'ratio'),
    free: f.availableBytes === null ? NO_DATA : formatBytes(f.availableBytes),
    size: f.sizeBytes === null ? NO_DATA : formatBytes(f.sizeBytes),
  };
}

/** Só as séries com algum ponto: disco ou interface sem dado não vira linha zerada. */
export function withData(series: readonly DashboardSeries[]): DashboardSeries[] {
  return series.filter((s) => s.points.some(([, v]) => v !== null));
}

/** Coletores do servidor no agente (T-121), na ordem da página. */
const HOST_COLLECTOR_LABELS: Record<string, string> = {
  'host.cpu': 'CPU e carga',
  'host.memory': 'Memória e swap',
  'host.filesystem': 'Sistemas de arquivos',
  'host.disk': 'Discos',
  'host.network': 'Rede',
  'host.uptime': 'Tempo ligado',
};

/** Motivo informado pelo agente no heartbeat (`lastError.code` dos coletores `host.*`). */
const HOST_REASON_TEXT: Record<string, string> = {
  HOST_PARTIAL: 'Lido em parte: algumas métricas ficaram de fora',
  HOST_READ_FAILED: 'O agente não conseguiu ler',
  HOST_NOTHING_TO_READ: 'Nada a medir neste servidor',
};

const STATE_TEXT: Record<CollectorStatus['state'], string> = {
  starting: 'Iniciando',
  ok: 'Lendo normalmente',
  error: 'Com falha',
  disabled: 'Desligado',
};

export interface HostCollectorRow {
  id: string;
  label: string;
  /** ok = leu tudo; partial = leu parte; fail = não leu; off = nada a medir ou desligado. */
  tone: 'ok' | 'partial' | 'fail' | 'off';
  text: string;
  /** Detalhe técnico do agente (o que faltou e por quê), quando houver. */
  detail: string | null;
  lastSuccessAt: string | null;
}

/**
 * Estado de cada coletor do servidor no último heartbeat: explica por que uma métrica falta.
 * Lista vazia = o agente nunca informou (versão sem a coleta do servidor ou coleta desligada).
 */
export function hostCollectorRows(agent: AgentSummary): HostCollectorRow[] {
  const order = Object.keys(HOST_COLLECTOR_LABELS);
  return (agent.heartbeat?.collectors ?? [])
    .filter((c) => c.instanceRef === null && c.id.startsWith('host.'))
    .sort((a, b) => {
      const ia = order.indexOf(a.id);
      const ib = order.indexOf(b.id);
      return (
        (ia < 0 ? order.length : ia) - (ib < 0 ? order.length : ib) || a.id.localeCompare(b.id)
      );
    })
    .map((c) => {
      const code = c.lastError?.code ?? null;
      const tone: HostCollectorRow['tone'] =
        code === 'HOST_PARTIAL'
          ? 'partial'
          : c.state === 'error' || code === 'HOST_READ_FAILED'
            ? 'fail'
            : c.state === 'disabled' || code === 'HOST_NOTHING_TO_READ'
              ? 'off'
              : 'ok';
      return {
        id: c.id,
        label: HOST_COLLECTOR_LABELS[c.id] ?? c.id,
        tone,
        text: (code && HOST_REASON_TEXT[code]) ?? STATE_TEXT[c.state],
        detail: c.lastError?.message || null,
        lastSuccessAt: c.lastSuccessAt,
      };
    });
}
