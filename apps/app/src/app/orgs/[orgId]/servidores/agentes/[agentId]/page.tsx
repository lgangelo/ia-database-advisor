import type { Metadata } from 'next';
import { HostDashboardView } from './HostDashboardView';

export const metadata: Metadata = { title: 'Servidor' };

export default function HostDashboardPage() {
  return <HostDashboardView />;
}
