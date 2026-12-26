import type { DashboardSeries } from '@advisor/contracts';
import { chartFormatter, type ChartOptions, isLimitSeries, seriesStats } from '@/lib/dashboard';

/** Legenda com os números de cada linha: ninguém precisa adivinhar o valor pela altura do traço. */
export function ChartStats(props: {
  series: readonly DashboardSeries[];
  options?: ChartOptions | undefined;
}) {
  const { series, options = {} } = props;
  const stats = series.map((s) => seriesStats(s));
  // Em 7 e 30 dias cada ponto resume horas: o último não é o valor de agora.
  const now = stats.some((s) => s?.now !== undefined);
  const previous = options.previous?.length ? options.previous : null;
  // A mesma ordem de cores do gráfico, que não conta a linha de limite.
  let color = 0;
  return (
    <table className="chart-stats">
      <thead>
        <tr>
          <th scope="col">
            <span className="visually-hidden">Linha do gráfico</span>
          </th>
          {now && <th scope="col">Agora</th>}
          <th scope="col">Mínimo</th>
          <th scope="col">Máximo</th>
        </tr>
      </thead>
      <tbody>
        {series.map((s, i) => {
          const st = stats[i];
          const show = chartFormatter(s.unit, options);
          const limit = isLimitSeries(s) || (options.stack && s.key === 'other');
          const line = limit ? 'limit' : (color++ % 4) + 1;
          // Parte empilhada que ficou no zero o tempo todo não aparece: também não ocupa linha.
          if (options.stack && st?.max === 0) return null;
          return (
            <tr key={s.key}>
              <th scope="row">
                <span
                  className={`line-key line-key-${options.stack && limit ? 'rest' : line}`}
                  aria-hidden="true"
                />
                {s.label}
              </th>
              {now && <td data-label="Agora">{show(st?.now ?? null)}</td>}
              <td data-label="Mínimo">{show(st?.min ?? null)}</td>
              <td data-label="Máximo">{show(st?.max ?? null)}</td>
            </tr>
          );
        })}
        {previous?.map((s) => {
          const st = seriesStats(s);
          const show = chartFormatter(s.unit, options);
          return (
            <tr key={`anterior-${s.key}`} className="muted">
              <th scope="row">
                <span className="line-key line-key-limit" aria-hidden="true" />
                Período anterior
              </th>
              {now && <td data-label="Agora">–</td>}
              <td data-label="Mínimo">{show(st?.min ?? null)}</td>
              <td data-label="Máximo">{show(st?.max ?? null)}</td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}
