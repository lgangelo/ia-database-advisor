import type { Metadata } from 'next';
import { AuthBrand } from '@/components/Brand';
import { ForgotPasswordForm } from './ForgotPasswordForm';

export const metadata: Metadata = { title: 'Esqueci minha senha' };

export default function ForgotPasswordPage() {
  return (
    <main id="conteudo" className="narrow">
      <AuthBrand />
      <h1>Esqueci minha senha</h1>
      <ForgotPasswordForm />
    </main>
  );
}
