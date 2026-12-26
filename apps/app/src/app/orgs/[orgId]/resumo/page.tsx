import type { Metadata } from 'next';
import { MonthlySummaryPage } from './MonthlySummaryPage';
// A folha A4 e a impressão são as mesmas do laudo técnico.
import '../servidores/bancos/[instanceId]/laudo/report.css';
import './resumo.css';

export const metadata: Metadata = { title: 'Resumo do mês' };

export default function SummaryPage() {
  return <MonthlySummaryPage />;
}
