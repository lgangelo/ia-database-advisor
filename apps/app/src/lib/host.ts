import type { DashboardSeries, HostDashboard, HostSupportStatus } from '@advisor/contracts';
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
