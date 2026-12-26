import type { Metadata } from 'next';
import { PanelsIndex } from './PanelsIndex';

export const metadata: Metadata = { title: 'Painéis' };

export default function PanelsPage() {
  return <PanelsIndex />;
}
