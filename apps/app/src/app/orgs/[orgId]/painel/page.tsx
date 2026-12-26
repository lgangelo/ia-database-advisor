import type { Metadata } from 'next';
import { GlobalDashboardView } from './GlobalDashboardView';

export const metadata: Metadata = { title: 'Todos os bancos' };

export default function GlobalDashboardPage() {
  return <GlobalDashboardView />;
}
