import type { Metadata } from 'next';
import { GlobalDashboardView } from './GlobalDashboardView';

export const metadata: Metadata = { title: 'Painel geral' };

export default function GlobalDashboardPage() {
  return <GlobalDashboardView />;
}
