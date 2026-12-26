import type { DashboardSeries, InstanceDashboard } from '@advisor/contracts';

/**
 * Motivos de espera em poucos grupos fixos. A cor é do grupo, e não da posição: trocar o período
 * não troca a cor de ninguém. A ordem é a da paleta validada para daltonismo (tokens.css).
 */
const GROUPS: { key: string; label: string; classes: readonly string[] }[] = [
  {
    key: 'disk',
    label: 'Disco',
    classes: ['io', 'buffer_io', 'other_disk_io', 'tran_log_io'],
  },
  {
    key: 'cpu',
    label: 'Processador',
    classes: ['cpu', 'worker_thread', 'parallelism', 'compilation'],
  },
  { key: 'client', label: 'Rede e aplicação', classes: ['network_io'] },
  {
    key: 'lock',
    label: 'Bloqueios (locks)',
    classes: ['lock', 'latch', 'buffer_latch', 'transaction'],
  },
];
const OTHER = { key: 'other', label: 'Outros motivos' };

/**
 * Média de operações esperando ao mesmo tempo, por grupo: ms de espera por segundo ÷ 1000.
 * Intervalo sem nenhuma medida continua buraco; grupo sem espera numa medida é zero de verdade.
 */
export function waitSeries(waits: InstanceDashboard['waits']): DashboardSeries[] {
  const groupOf = waits.classes.map(
    (c) => GROUPS.find((g) => g.classes.includes(c.toLowerCase()))?.key ?? OTHER.key,
  );
  const measured = new Set(waits.cells.map(([b]) => b));
  const sums = new Map<string, number>();
  for (const [bucket, cls, ms] of waits.cells) {
    const k = `${groupOf[cls]} ${bucket}`;
    sums.set(k, (sums.get(k) ?? 0) + ms / 1000);
  }
  return [...GROUPS, OTHER].map((g) => ({
    key: g.key,
    label: g.label,
    unit: 'count' as const,
    points: waits.buckets.map((t, i): [number, number | null] => [
      t,
      measured.has(i) ? (sums.get(`${g.key} ${i}`) ?? 0) : null,
    ]),
  }));
}

const nf = new Intl.NumberFormat('pt-BR', { maximumFractionDigits: 1 });
/** Fração faz sentido aqui: meia operação esperando, em média. */
export const formatWaiting = (v: number) => (v > 0 && v < 0.05 ? '< 0,1' : nf.format(v));
