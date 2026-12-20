import type { Metadata } from 'next';
import { Suspense } from 'react';
import { ResetPasswordForm } from './ResetPasswordForm';

export const metadata: Metadata = { title: 'Definir nova senha' };

export default function ResetPasswordPage() {
  return (
    <main id="conteudo" className="narrow">
      <h1>Definir nova senha</h1>
      <Suspense>
        <ResetPasswordForm />
      </Suspense>
    </main>
  );
}
