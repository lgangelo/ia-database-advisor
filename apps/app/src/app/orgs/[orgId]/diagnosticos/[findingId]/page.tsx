import type { Metadata } from 'next';
import { FindingView } from './FindingView';

export const metadata: Metadata = { title: 'Achado' };

export default function FindingPage() {
  return <FindingView />;
}
