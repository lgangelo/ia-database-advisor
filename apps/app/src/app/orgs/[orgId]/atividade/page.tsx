import type { Metadata } from 'next';
import { Activity } from './Activity';

export const metadata: Metadata = { title: 'Atividade' };

export default function ActivityPage() {
  return <Activity />;
}
