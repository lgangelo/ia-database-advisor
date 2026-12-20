import type { Metadata } from 'next';
import { Members } from './Members';

export const metadata: Metadata = { title: 'Membros' };

export default function MembersPage() {
  return <Members />;
}
