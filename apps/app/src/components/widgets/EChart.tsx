'use client';

import type { EChartsCoreOption, EChartsType } from 'echarts/core';
import { useEffect, useRef, useState } from 'react';
import { type ChartTheme, readTheme } from '@/lib/dashboard';

/**
 * Gráfico do Apache ECharts (D-19), instalado pelo npm e servido pelo próprio app (sem CDN).
 * Uso imperativo (sem wrapper de React): funciona igual no React 19. A biblioteca só é baixada no
 * navegador (lib/echarts.ts). O gráfico é criado uma vez; dado novo só troca a opção, para não
 * piscar nem fechar a dica aberta a cada atualização.
 * `label` descreve o gráfico para leitor de tela; o texto equivalente fica ao lado (`summary`).
 * `group`: gráficos do mesmo grupo mostram o cursor no mesmo instante.
 */
export function EChart(props: {
  option: (theme: ChartTheme) => EChartsCoreOption;
  label: string;
  height?: number;
  group?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [chart, setChart] = useState<EChartsType | null>(null);
  const { option, group } = props;

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    let disposed = false;
    let cleanup = () => undefined as void;
    void (async () => {
      const { connect, init } = await import('@/lib/echarts');
      if (disposed) return;
      const created = init(el, undefined, { renderer: 'canvas' });
      if (group) {
        created.group = group;
        connect(group);
      }
      const resize = new ResizeObserver(() => created.resize());
      resize.observe(el);
      cleanup = () => {
        resize.disconnect();
        created.dispose();
      };
      setChart(created);
    })();
    return () => {
      disposed = true;
      setChart(null);
      cleanup();
    };
  }, [group]);

  useEffect(() => {
    if (!chart || chart.isDisposed()) return;
    // Só as séries são trocadas por inteiro (a que saiu dos dados sai do gráfico); o resto é
    // atualizado no lugar, para a dica aberta continuar aberta.
    chart.setOption(option(readTheme(chart.getDom())), { replaceMerge: ['series'] });
  }, [chart, option]);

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
