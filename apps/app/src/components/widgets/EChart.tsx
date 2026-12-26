'use client';

import type { EChartsCoreOption } from 'echarts/core';
import { useEffect, useRef } from 'react';
import { type ChartTheme, readTheme } from '@/lib/dashboard';

/**
 * Gráfico do Apache ECharts (D-19), instalado pelo npm e servido pelo próprio app (sem CDN).
 * Uso imperativo (sem wrapper de React): funciona igual no React 19. Só os módulos usados entram
 * no bundle (linha, barra, heatmap, rosca, renderizador canvas), carregados no navegador.
 * `label` descreve o gráfico para leitor de tela; o texto equivalente fica ao lado (`summary`).
 */
export function EChart(props: {
  option: (theme: ChartTheme) => EChartsCoreOption;
  label: string;
  height?: number;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const { option } = props;

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    let disposed = false;
    let cleanup = () => undefined as void;
    void (async () => {
      const [core, charts, components, renderers] = await Promise.all([
        import('echarts/core'),
        import('echarts/charts'),
        import('echarts/components'),
        import('echarts/renderers'),
      ]);
      if (disposed) return;
      core.use([
        charts.LineChart,
        charts.BarChart,
        charts.HeatmapChart,
        charts.PieChart,
        components.GridComponent,
        components.TooltipComponent,
        components.LegendComponent,
        components.MarkAreaComponent,
        components.VisualMapComponent,
        renderers.CanvasRenderer,
      ]);
      const chart = core.init(el, undefined, { renderer: 'canvas' });
      chart.setOption(option(readTheme(el)));
      const resize = new ResizeObserver(() => chart.resize());
      resize.observe(el);
      cleanup = () => {
        resize.disconnect();
        chart.dispose();
      };
    })();
    return () => {
      disposed = true;
      cleanup();
    };
  }, [option]);

  return (
    <div
      ref={ref}
      className="chart"
      role="img"
      aria-label={props.label}
      style={{ height: props.height ?? 220 }}
    />
  );
}
