import type { Metadata } from 'next';
import { LatestData } from '@/components/latest-data/LatestData';

export const metadata: Metadata = { title: 'Últimas coletas' };

export default function LatestDataPage() {
  return <LatestData />;
}
