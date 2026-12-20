import { AppHeader } from '@/components/AppHeader';
import { Dashboard } from './Dashboard';

export default function HomePage() {
  return (
    <>
      <AppHeader />
      <main id="conteudo">
        <Dashboard />
      </main>
    </>
  );
}
