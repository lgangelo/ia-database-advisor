import type { Metadata } from 'next';
import { PanelView } from './PanelView';

export const metadata: Metadata = { title: 'Painel' };

export default function PanelPage() {
  return <PanelView />;
}
