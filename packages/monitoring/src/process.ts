import { monitorEventLoopDelay } from 'node:perf_hooks';
import type { MetricsRegistry } from './registry';

export interface ProcessMetricsHandle {
  stop(): void;
}

/**
 * Métricas do processo Node: memória, atraso do event loop e horário de início.
 * `advisor_process_start_time_seconds` também serve para detectar reinícios e processos que
 * pararam de enviar (série que some no VictoriaMetrics).
 */
export function registerProcessMetrics(registry: MetricsRegistry): ProcessMetricsHandle {
  const rss = registry.gauge({
    name: 'advisor_process_resident_memory_bytes',
    help: 'Memória residente do processo (bytes).',
  });
  const heap = registry.gauge({
    name: 'advisor_process_heap_used_bytes',
    help: 'Heap V8 em uso (bytes).',
  });
  const lag = registry.gauge({
    name: 'advisor_process_event_loop_delay_seconds',
    help: 'Atraso do event loop desde a coleta anterior (segundos), por quantil.',
    labelNames: ['quantile'],
  });
  const start = registry.gauge({
    name: 'advisor_process_start_time_seconds',
    help: 'Horário de início do processo (epoch, segundos).',
  });
  start.set(Math.round((Date.now() - process.uptime() * 1000) / 1000));

  const histogram = monitorEventLoopDelay({ resolution: 20 });
  histogram.enable();

  registry.addCollector(() => {
    const mem = process.memoryUsage();
    rss.set(mem.rss);
    heap.set(mem.heapUsed);
    if (histogram.count > 0) {
      lag.set(histogram.percentile(50) / 1e9, { quantile: '0.5' });
      lag.set(histogram.percentile(99) / 1e9, { quantile: '0.99' });
      lag.set(histogram.max / 1e9, { quantile: '1' });
    }
    histogram.reset();
  });

  return { stop: () => histogram.disable() };
}
