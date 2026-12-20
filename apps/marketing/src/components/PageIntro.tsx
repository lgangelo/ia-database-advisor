import type { ReactNode } from 'react';
interface PageIntroProps {
  title: string;
  children?: ReactNode;
}

/** Título e introdução padrão das páginas internas. */
export function PageIntro({ title, children }: PageIntroProps) {
  return (
    <section className="hero">
      <div className="container">
        <h1>{title}</h1>
        {children ? <div className="lead">{children}</div> : null}
      </div>
    </section>
  );
}
