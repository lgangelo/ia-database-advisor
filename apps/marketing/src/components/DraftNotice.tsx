import type { ReactNode } from 'react';
interface DraftNoticeProps {
  children: ReactNode;
}

/** Aviso visível de conteúdo provisório ou em elaboração. */
export function DraftNotice({ children }: DraftNoticeProps) {
  return (
    <div className="notice" role="note">
      <p>{children}</p>
    </div>
  );
}
