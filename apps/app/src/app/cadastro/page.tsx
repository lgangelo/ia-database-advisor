import type { Metadata } from 'next';
import { Suspense } from 'react';
import { AuthBrand } from '@/components/Brand';
import { RegisterForm } from './RegisterForm';

export const metadata: Metadata = { title: 'Criar conta' };

export default function RegisterPage() {
  return (
    <main id="conteudo" className="narrow">
      <AuthBrand />
      <h1>Criar conta</h1>
      <Suspense>
        <RegisterForm />
      </Suspense>
    </main>
  );
}
