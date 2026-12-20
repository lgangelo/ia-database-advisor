import type { ReactNode } from 'react';
interface PageIntroProps {
  title: string;
  /** Rótulo curto acima do título (ex.: "Arquitetura"). */
  eyebrow?: string;
  children?: ReactNode;
}

/** Título e introdução padrão das páginas internas. */
export function PageIntro({ title, eyebrow, children }: PageIntroProps) {
  return (
    <section className="hero">
      <div className="container">
        {eyebrow ? <p className="eyebrow reveal">{eyebrow}</p> : null}
        <h1 className="reveal reveal-2">{title}</h1>
        {children ? <div className="lead reveal reveal-3">{children}</div> : null}
      </div>
    </section>
  );
}
