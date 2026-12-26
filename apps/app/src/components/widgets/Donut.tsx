'use client';

import type { GlobalDashboardInstance } from '@advisor/contracts';
import { EChart } from '@/components/widgets/EChart';
import { formatValue } from '@/lib/dashboard';
import { bankSlices, donutOption, type Slice, sum } from '@/lib/management';
import type { FindingsList } from '@/lib/summary';

/** Rosca com o total no meio e a legenda em texto: a cor nunca é a única informação. */
export function Donut(props: {
  slices: readonly Slice[];
  format: (v: number) => string;
  center: string;
  caption: string;
  empty: string;
}) {
  const { slices, format } = props;
  if (!slices.length) return <p className="muted empty">{props.empty}</p>;
  const total = sum(slices.map((s) => s.value));
  return (
    <div className="donut">
      <div className="donut-chart">
        <EChart
          height={150}
          option={(t) => donutOption(slices, format, t)}
          label={slices.map((s) => `${s.label}: ${format(s.value)}`).join('; ')}
        />
        <p className="donut-center" aria-hidden="true">
          <strong>{props.center}</strong>
          <span className="muted">{props.caption}</span>
        </p>
      </div>
      <ul className="donut-legend">
        {slices.map((s) => (
          <li key={s.key}>
            <span className={`swatch swatch-${s.tone}`} aria-hidden="true" />
            <span>{s.label}</span>
            <strong>{format(s.value)}</strong>
            <span className="muted">{formatValue(s.value / total, 'ratio')}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Bancos por situação, com as mesmas regras da Visão geral. */
export function BankStateDonut({
  rows,
  open = null,
}: {
  rows: readonly GlobalDashboardInstance[];
  /** Problemas abertos, para não contar os silenciados; null = usa as contagens do banco. */
  open?: FindingsList | null;
}) {
  return (
    <Donut
      slices={bankSlices(rows, open)}
      format={String}
      center={String(rows.length)}
      caption={rows.length === 1 ? 'banco' : 'bancos'}
      empty="Nenhum banco neste filtro."
    />
  );
}
