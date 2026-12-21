import type { Metadata } from 'next';
import { Servers } from './Servers';

export const metadata: Metadata = { title: 'Servidores e agentes' };

export default function ServersPage() {
  return <Servers />;
}
