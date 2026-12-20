import type { Metadata } from 'next';
import { RegisterForm } from './RegisterForm';

export const metadata: Metadata = { title: 'Criar conta' };

export default function RegisterPage() {
  return (
    <main id="conteudo" className="narrow">
      <h1>Criar conta</h1>
      <RegisterForm />
    </main>
  );
}
