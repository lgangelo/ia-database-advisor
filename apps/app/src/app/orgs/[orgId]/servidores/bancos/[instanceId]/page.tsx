import type { Metadata } from 'next';
import { InstanceDashboardView } from './InstanceDashboardView';

export const metadata: Metadata = { title: 'Painel do banco' };

export default function InstanceDashboardPage() {
  return <InstanceDashboardView />;
}
