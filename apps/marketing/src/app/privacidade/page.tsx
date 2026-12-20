import { DraftNotice } from '@/components/DraftNotice';
import { PageIntro } from '@/components/PageIntro';
import { pageMetadata } from '@/lib/metadata';

export const metadata = pageMetadata(
  '/privacidade',
  'Política de privacidade',
  'Política de privacidade — documento em elaboração.',
);

export default function PrivacidadePage() {
  return (
    <>
      <PageIntro title="Política de privacidade" eyebrow="Documento legal" />
      <section className="section">
        <div className="container prose">
          <DraftNotice>
            <strong>Documento em elaboração.</strong> A política de privacidade, alinhada à LGPD,
            está sendo redigida com apoio jurídico e será publicada antes da disponibilidade
            comercial do produto.
          </DraftNotice>
          <p>
            Este site não usa ferramentas de analytics nem cookies de rastreamento nesta versão.
          </p>
        </div>
      </section>
    </>
  );
}
