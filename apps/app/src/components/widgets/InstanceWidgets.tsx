import type { InstanceDashboard } from '@advisor/contracts';
import { useCallback, useMemo } from 'react';
import { timeAgo } from '@/lib/agents';
import { type CollectorState, missingReasons } from '@/lib/coverage';
import {
  type ChartOptions,
  type ChartTheme,
  collectorName,
  coverageText,
  formatDurationMs,
  hasWaits,
  METRIC_LABELS,
  NO_WAITS,
  waitClassLabel,
  waitHeatmapOption,
} from '@/lib/dashboard';
import { formatWaiting, waitSeries } from '@/lib/waits';
import { EChart } from './EChart';
import { TimeChartWidget } from './UsageWidgets';
import { TopNWidget, Widget } from './Widgets';

/** Widgets de um banco usados na página dele e nos painéis (mesmo conteúdo nos dois). */

export function CollectorsWidget({ title, d }: { title: string; d: InstanceDashboard }) {
  return (
    <Widget title={title} note={coverageText(d.coverage)}>
      {d.collectors.length === 0 ? (
        <p className="muted empty">Nenhum coletor informou a situação no intervalo.</p>
      ) : (
        <ul className="collector-list">
          {d.collectors.map((c) => (
            <li key={c.collector}>
              <span className={`dot ${c.up ? 'dot-ok' : 'dot-fail'}`} aria-hidden="true" />
              <span title={c.collector}>
                {collectorName(c.collector)}
                <br />
                <span className="muted">
                  {c.up ? 'ok' : 'falhou'} ·{' '}
                  {c.failures > 0
                    ? `${c.failures} de ${c.samples} coletas com falha`
                    : `${c.samples} ${c.samples === 1 ? 'coleta' : 'coletas'}`}{' '}
                  · {c.lastSampleAt ? timeAgo(c.lastSampleAt) : 'nunca'}
                </span>
              </span>
            </li>
          ))}
        </ul>
      )}
    </Widget>
  );
}

export function CoverageWidget(props: {
  title: string;
  d: InstanceDashboard;
  states: readonly CollectorState[] | null;
}) {
  const { d } = props;
  return (
    <Widget title={props.title} note="Métricas sem dado não contam como saudáveis.">
      <p>{coverageText(d.coverage)}</p>
      {d.coverage.missing.length > 0 && (
        <ul className="coverage-missing">
          {missingReasons(d, props.states).map((g) => (
            <li key={g.reason}>
              <strong>{g.metrics.map((m) => METRIC_LABELS[m]).join(', ')}</strong>
              <br />
              <span className="muted">{g.reason}</span>
            </li>
          ))}
        </ul>
      )}
    </Widget>
  );
}

export function WaitsHeatmapWidget(props: {
  title: string;
  waits: InstanceDashboard['waits'];
  wide?: boolean;
}) {
  const { waits } = props;
  const option = useCallback((t: ChartTheme) => waitHeatmapOption(waits, t), [waits]);
  const some = hasWaits(waits);
  return (
    <Widget
      title={props.title}
      {...(props.wide ? { wide: true } : {})}
      {...(some
        ? {
            note: 'Tempo de espera (waits) por segundo em cada intervalo; quanto mais claro, mais espera.',
          }
        : {})}
    >
      {some ? (
        <EChart
          option={option}
          height={Math.max(160, 28 * waits.classes.length + 72)}
          label={`Mapa de calor das esperas (waits): ${waits.classes.map(waitClassLabel).join(', ')}`}
        />
      ) : (
        <p className="muted empty">{waitsEmptyText(waits)}</p>
      )}
    </Widget>
  );
}

/** Esperas empilhadas por motivo: quanto o banco esperou e por quê, no mesmo gráfico. */
export function WaitsStackWidget(props: {
  waits: InstanceDashboard['waits'];
  marks?: ChartOptions['marks'];
}) {
  const { waits, marks } = props;
  const series = useMemo(() => (hasWaits(waits) ? waitSeries(waits) : []), [waits]);
  const options = useMemo(
    () => ({ ...(marks ? { marks } : {}), stack: true, format: formatWaiting }),
    [marks],
  );
  return (
    <TimeChartWidget
      group="banco"
      title="Onde o banco perde tempo?"
      label="Gráfico das operações esperando ao mesmo tempo, por motivo"
      series={series}
      options={options}
      empty={waitsEmptyText(waits)}
      note="Média de operações esperando (waits) ao mesmo tempo. A cor que mais ocupa espaço é o motivo que mais atrasa o banco."
    />
  );
}

export function TopWaitsWidget({
  title,
  waits,
}: {
  title: string;
  waits: InstanceDashboard['waits'];
}) {
  return (
    <TopNWidget
      title={title}
      items={waits.top
        .filter((w) => w.value > 0)
        .map((w) => ({ ...w, label: waitClassLabel(w.label) }))}
      format={formatDurationMs}
      empty={waitsEmptyText(waits)}
    />
  );
}

/** Medido e zerado é diferente de não medido. */
function waitsEmptyText(waits: InstanceDashboard['waits']): string {
  return waits.classes.length ? NO_WAITS : 'Nenhum dado de espera recebido no intervalo.';
}
