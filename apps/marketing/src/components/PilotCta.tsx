import type { ReactNode } from 'react';
import { pilotUrl } from '@/lib/site';

export const PILOT_CTA_LABEL = 'Quero ser empresa piloto';

interface PilotCtaProps {
  title?: string;
  children?: ReactNode;
}

/** Chamada principal do site: convite para participar do programa piloto. */
export function PilotCta({ title = 'Participe do programa piloto', children }: PilotCtaProps) {
  return (
    <section className="section section-cta" aria-labelledby="cta-piloto">
      <div className="container">
        <div className="cta">
          <p className="eyebrow">Programa piloto</p>
          <h2 id="cta-piloto">{title}</h2>
          <div className="prose">
            {children ?? (
              <p>
                Estamos selecionando empresas para usar a plataforma desde as primeiras versões e
                ajudar a definir o produto. A primeira engine do piloto é o SQL Server.
              </p>
            )}
          </div>
          <p className="actions">
            <a href={pilotUrl()} className="button button-primary">
              {PILOT_CTA_LABEL}
              <span className="arrow" aria-hidden="true">
                →
              </span>
            </a>
          </p>
        </div>
      </div>
    </section>
  );
}
