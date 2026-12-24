import type { Metadata } from 'next';
import { ReportPage } from './ReportPage';
import './report.css';

export const metadata: Metadata = { title: 'Laudo técnico' };

export default function TechnicalReportPage() {
  return <ReportPage />;
}
