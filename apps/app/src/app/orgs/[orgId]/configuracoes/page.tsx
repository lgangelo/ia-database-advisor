import type { Metadata } from 'next';
import { Settings } from './Settings';

export const metadata: Metadata = { title: 'Configurações' };

export default function SettingsPage() {
  return <Settings />;
}
