import type { Metadata } from 'next';
import { Alerts } from './Alerts';

export const metadata: Metadata = { title: 'Alertas' };

export default function AlertsPage() {
  return <Alerts />;
}
