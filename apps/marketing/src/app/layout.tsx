import type { Metadata, Viewport } from 'next';
import type { ReactNode } from 'react';
import { SiteFooter } from '@/components/SiteFooter';
import { SiteHeader } from '@/components/SiteHeader';
import { PRODUCT_NAME, TAGLINE, siteUrl } from '@/lib/site';
import '@fontsource-variable/inter-tight';
import '@fontsource-variable/jetbrains-mono';
import './globals.css';

export const metadata: Metadata = {
  metadataBase: new URL(siteUrl()),
  title: { default: `${PRODUCT_NAME} — ${TAGLINE}`, template: `%s | ${PRODUCT_NAME}` },
  description:
    'Diagnóstico de SQL Server, Oracle e PostgreSQL baseado em evidências, com agente local somente leitura. Entenda o que acontece no seu banco de dados.',
  applicationName: PRODUCT_NAME,
};

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="pt-BR">
      <body>
        <a href="#conteudo" className="skip-link">
          Pular para o conteúdo
        </a>
        <SiteHeader />
        <main id="conteudo">{children}</main>
        <SiteFooter />
      </body>
    </html>
  );
}
