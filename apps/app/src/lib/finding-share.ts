import type { FindingDetail } from '@advisor/contracts';
import type { DashboardRange } from '@advisor/contracts';
import { liveText, startedAt } from './finding-time';
import { SEVERITY_LABELS, STATUS_LABELS } from './findings';
import { plainFinding, whereOf } from './summary';

/**
 * Texto pronto para colar num chamado ou grupo. Não leva usuário, programa nem outro dado de
 * sessão do banco do cliente: só o que o título, a situação e o link já dizem.
 */
export function shareText(f: FindingDetail, link: string, now: Date = new Date()): string {
  const plain = plainFinding(f);
  const state = f.resolvedAt
    ? `Resolvido em ${new Date(f.resolvedAt).toLocaleString('pt-BR')}`
    : liveText(f, now);
  const owner =
    f.status === 'ACKNOWLEDGED' && f.statusChangedBy ? `${f.statusChangedBy} está cuidando.` : null;
  return [
    `${whereOf(f)}: ${plain.title}`,
    `Gravidade: ${SEVERITY_LABELS[f.severity]} · ${STATUS_LABELS[f.status]} · ${state}`,
    plain.meaning === f.summary ? null : plain.meaning,
    owner,
    link,
  ]
    .filter((l) => l !== null)
    .join('\n');
}

const MIN = 60_000;
const RANGES: readonly [DashboardRange, number][] = [
  ['15m', 15 * MIN],
  ['1h', 60 * MIN],
  ['6h', 360 * MIN],
  ['24h', 1440 * MIN],
  ['7d', 7 * 1440 * MIN],
  ['30d', 30 * 1440 * MIN],
];

/** Menor intervalo do painel que ainda mostra o começo do problema; null se já passou de 30 dias. */
export function rangeShowing(f: FindingDetail, now: Date = new Date()): DashboardRange | null {
  const age = now.getTime() - Date.parse(startedAt(f).iso);
  // Folga: o começo não fica colado na borda do gráfico.
  return RANGES.find(([, ms]) => age * 1.1 <= ms)?.[0] ?? null;
}
