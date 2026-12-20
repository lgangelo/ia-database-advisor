import type { Metadata } from 'next';
import { AuthBrand } from '@/components/Brand';
import { Suspense } from 'react';
import { ResetPasswordForm } from './ResetPasswordForm';

export const metadata: Metadata = { title: 'Definir nova senha' };

export default function ResetPasswordPage() {
  return (
    <main id="conteudo" className="narrow">
      <AuthBrand />
      <h1>Definir nova senha</h1>
      <Suspense>
        <ResetPasswordForm />
      </Suspense>
    </main>
  );
}
