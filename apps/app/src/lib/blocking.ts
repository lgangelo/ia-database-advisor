import type { BlockingResponse, BlockingSession, FindingSummary } from '@advisor/contracts';
import { readableValue } from '@/lib/finding-text';

export type BlockingSnapshotView = NonNullable<BlockingResponse['snapshot']>;

/**
 * A foto só vale para o achado se foi tirada enquanto ele existia: a plataforma guarda uma por
 * banco, e ela pode ser de outro bloqueio (anterior ou, com o achado resolvido, posterior).
 */
export function snapshotOf(
  finding: Pick<FindingSummary, 'firstSeenAt' | 'resolvedAt'>,
  snapshot: BlockingSnapshotView | null,
): BlockingSnapshotView | null {
  if (!snapshot?.sessions.length) return null;
  const at = Date.parse(snapshot.collectedAt);
  const from = Date.parse(finding.firstSeenAt);
  const to = finding.resolvedAt ? Date.parse(finding.resolvedAt) : Infinity;
  return at >= from && at <= to ? snapshot : null;
}

/** O que a sessão fazia na hora da foto, em linguagem comum. Sem o dado, a frase não o cita. */
export function sessionText(s: BlockingSession): string {
  const open =
    s.transactionOpenMs === null
      ? null
      : `com uma transação aberta havia ${readableValue('durationMs', s.transactionOpenMs)}`;
  const waiting =
    s.blockedCount === 1
      ? '1 sessão esperava por ela'
      : `${s.blockedCount} sessões esperavam por ela`;
  const state =
    s.idleInTransaction === true
      ? `Estava parada, ${open ?? 'com uma transação aberta'}, sem executar nada`
      : s.idleInTransaction === false
        ? `Estava executando um comando${open ? `, ${open}` : ''}`
        : open
          ? `Estava ${open}`
          : null;
  return state ? `${state}. ${waiting}.` : `${waiting}.`;
}
