import { DraftNotice } from '@/components/DraftNotice';
import { PageIntro } from '@/components/PageIntro';
import { pageMetadata } from '@/lib/metadata';

export const metadata = pageMetadata(
  '/termos',
  'Termos de uso',
  'Termos de uso — documento em elaboração.',
);

export default function TermosPage() {
  return (
    <>
      <PageIntro title="Termos de uso" eyebrow="Documento legal" />
      <section className="section">
        <div className="container prose">
          <DraftNotice>
            <strong>Documento em elaboração.</strong> Os termos de uso estão sendo redigidos com
            apoio jurídico e serão publicados antes da disponibilidade comercial do produto. Este
            texto provisório não tem valor contratual.
          </DraftNotice>
        </div>
      </section>
    </>
  );
}
