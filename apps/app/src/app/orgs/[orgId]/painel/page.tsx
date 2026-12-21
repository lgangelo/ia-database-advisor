import type { Metadata } from 'next';
import { GlobalDashboardView } from './GlobalDashboardView';

export const metadata: Metadata = { title: 'Painel' };

export default function GlobalDashboardPage() {
  return <GlobalDashboardView />;
}
