import { PageIntro } from '@/components/PageIntro';
import { PilotCta } from '@/components/PilotCta';
import { pageMetadata } from '@/lib/metadata';

// Sem preços e sem checkout enquanto o billing estiver adiado (D-01, ROADMAP §3.1).
export const metadata = pageMetadata(
  '/planos',
  'Planos',
  'Planos em breve. Fale conosco para participar do programa piloto.',
);

export default function PlanosPage() {
  return (
    <>
      <PageIntro title="Planos" eyebrow="Condições comerciais">
        <p>Em breve — fale conosco.</p>
      </PageIntro>
      <section className="section" aria-label="Situação dos planos">
        <div className="container prose">
          <p>
            Os planos e condições comerciais ainda estão sendo definidos. Neste momento estamos
            trabalhando com um grupo de empresas piloto, que usam a plataforma desde as primeiras
            versões e ajudam a moldar o produto.
          </p>
        </div>
      </section>
      <PilotCta title="Fale conosco">
        <p>
          Quer usar a plataforma no seu ambiente? Inscreva a sua empresa no programa piloto e
          entraremos em contato.
        </p>
      </PilotCta>
    </>
  );
}
