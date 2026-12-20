import type { Metadata } from 'next';
import { AppShell } from '@/components/AppShell';
import { Organizations } from './Organizations';

export const metadata: Metadata = { title: 'Organizações' };

export default function OrganizationsPage() {
  return (
    <AppShell>
      <Organizations />
    </AppShell>
  );
}
