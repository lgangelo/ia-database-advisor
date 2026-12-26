import type { BlockingResponse, FindingSummary } from '@advisor/contracts';
import { sessionText, snapshotOf } from '@/lib/blocking';

/**
 * Quem causa o bloqueio (T-123), na DB-002. Usuário e programa são texto do banco do cliente:
 * só exibidos como texto. Não oferece comando para encerrar a sessão: a decisão é de quem conhece
 * a aplicação.
 */
export function WhoIsBlocking(props: {
  finding: Pick<FindingSummary, 'firstSeenAt' | 'resolvedAt'>;
  blocking: BlockingResponse;
}) {
  const snapshot = snapshotOf(props.finding, props.blocking.snapshot);
  if (!snapshot) {
    return (
      <>
        <h2>Quem está segurando</h2>
        <p className="muted">
          Não há essa informação para este problema. Ela vem do agente na hora do bloqueio, e
          versões antigas do agente não a enviam.
        </p>
      </>
    );
  }
  return (
    <>
      <h2>{props.finding.resolvedAt ? 'Quem estava segurando' : 'Quem está segurando'}</h2>
      <p className="muted">
        Situação às {new Date(snapshot.collectedAt).toLocaleString('pt-BR')}, a última informada
        pelo agente.
      </p>
      <ul>
        {snapshot.sessions.map((s, i) => (
          <li key={`${s.sessionId ?? 'sem-sessao'}-${i}`}>
            {s.sessionId === null ? (
              <strong>Transação que ficou aberta sem nenhuma sessão conectada</strong>
            ) : (
              <strong>Sessão {s.sessionId}</strong>
            )}
            {s.user !== null && (
              <>
                , usuário <bdi>{s.user}</bdi>
              </>
            )}
            {s.program !== null && (
              <>
                , programa <bdi>{s.program}</bdi>
              </>
            )}
            . {sessionText(s)}
          </li>
        ))}
      </ul>
    </>
  );
}
