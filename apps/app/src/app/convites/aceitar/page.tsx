import type { Metadata } from 'next';
import { Suspense } from 'react';
import { AppHeader } from '@/components/AppHeader';
import { AcceptInvitation } from './AcceptInvitation';

export const metadata: Metadata = { title: 'Aceitar convite' };

export default function AcceptInvitationPage() {
  return (
    <>
      <AppHeader />
      <main id="conteudo" className="narrow">
        <h1>Convite para organização</h1>
        <p className="muted">
          Você precisa estar conectado com a conta do e-mail que recebeu o convite.
        </p>
        <Suspense>
          <AcceptInvitation />
        </Suspense>
      </main>
    </>
  );
}
