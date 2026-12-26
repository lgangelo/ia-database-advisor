import type { Metadata } from 'next';
import { AppShell } from '@/components/AppShell';
import { Sessions } from './Sessions';

export const metadata: Metadata = { title: 'Aparelhos conectados' };

export default function SessionsPage() {
  return (
    <AppShell>
      <Sessions />
    </AppShell>
  );
}
