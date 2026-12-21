import type { Metadata } from 'next';
import { Diagnostics } from './Diagnostics';

export const metadata: Metadata = { title: 'Diagnósticos' };

export default function DiagnosticsPage() {
  return <Diagnostics />;
}
