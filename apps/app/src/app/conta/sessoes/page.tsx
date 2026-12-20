import type { Metadata } from 'next';
import { AppHeader } from '@/components/AppHeader';
import { Sessions } from './Sessions';

export const metadata: Metadata = { title: 'Sessões ativas' };

export default function SessionsPage() {
  return (
    <>
      <AppHeader />
      <main id="conteudo">
        <Sessions />
      </main>
    </>
  );
}
