import type { Metadata } from 'next';
import { Suspense } from 'react';
import { AuthBrand } from '@/components/Brand';
import { LoginForm } from './LoginForm';

export const metadata: Metadata = { title: 'Entrar' };

export default function LoginPage() {
  return (
    <main id="conteudo" className="narrow">
      <AuthBrand />
      <h1>Entrar</h1>
      <Suspense>
        <LoginForm />
      </Suspense>
    </main>
  );
}
