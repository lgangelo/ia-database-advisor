import type { FindingDetail } from '@advisor/contracts';
import { timeAgo } from './agents';
import { readableText, readableValue } from './finding-text';

type Timed = Pick<FindingDetail, 'firstSeenAt' | 'lastSeenAt' | 'resolvedAt' | 'evidence'>;

/**
 * Quando o problema começou. A regra que mede um trecho contínuo grava o início dele; nas outras
 * vale a hora em que o problema foi detectado, porque o início real não é conhecido.
 */
export function startedAt(f: Timed): { iso: string; measured: boolean } {
  const v = f.evidence.find(
    (e) =>
      e.role === 'detected' &&
      typeof e.values?.from === 'string' &&
      (typeof e.values.durationMs === 'number' || typeof e.values.downMs === 'number'),
  )?.values;
  const from = v?.from;
  return typeof from === 'string' && Date.parse(from) <= Date.parse(f.firstSeenAt)
    ? { iso: from, measured: true }
    : { iso: f.firstSeenAt, measured: false };
}

/** "Acontecendo há 12 min · confirmado agora há pouco". Só diz o que foi medido. */
export function liveText(f: Timed, now: Date = new Date()): string {
  const start = startedAt(f);
  const ago = timeAgo(start.iso, now)
    .replace('agora há pouco', 'menos de 1 min')
    .replace(/^há /, '');
  return `${start.measured ? 'Acontecendo' : 'Detectado'} há ${ago} · confirmado ${timeAgo(f.lastSeenAt, now)}`;
}

export interface ClosingProof {
  /** Do início (ou da detecção) ao encerramento. */
  lasted: string;
  measured: boolean;
  /** O que a regra viu para encerrar; null se a evidência não veio. */
  reason: string | null;
}

/** Prova de que o problema acabou: o que a avaliação que o encerrou mediu. */
export function closingProof(f: Timed): ClosingProof | null {
  if (!f.resolvedAt) return null;
  const start = startedAt(f);
  const reason = f.evidence.findLast((e) => e.role === 'resolved')?.values?.reason;
  return {
    lasted: readableValue(
      'durationMs',
      Math.max(0, Date.parse(f.resolvedAt) - Date.parse(start.iso)),
    ),
    measured: start.measured,
    reason: typeof reason === 'string' && reason ? readableText(reason) : null,
  };
}
