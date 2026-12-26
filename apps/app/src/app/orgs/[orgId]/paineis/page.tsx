import type { Metadata } from 'next';
import { PanelsIndex } from './PanelsIndex';

export const metadata: Metadata = { title: 'Meus painéis' };

export default function PanelsPage() {
  return <PanelsIndex />;
}
