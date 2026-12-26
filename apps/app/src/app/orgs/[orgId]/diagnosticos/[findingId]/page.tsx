import type { Metadata } from 'next';
import { FindingView } from './FindingView';

export const metadata: Metadata = { title: 'Problema' };

export default function FindingPage() {
  return <FindingView />;
}
