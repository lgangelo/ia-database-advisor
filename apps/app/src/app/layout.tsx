import type { Metadata, Viewport } from 'next';
import { connection } from 'next/server';
import type { ReactNode } from 'react';
import { PRODUCT_NAME } from '@/lib/product';
import '@fontsource-variable/inter-tight';
import '@fontsource-variable/jetbrains-mono';
import './globals.css';

export const metadata: Metadata = {
  title: { default: PRODUCT_NAME, template: `%s | ${PRODUCT_NAME}` },
  // App autenticado: fora dos buscadores.
  robots: { index: false, follow: false },
};

export const viewport: Viewport = { width: 'device-width', initialScale: 1 };

export default async function RootLayout({ children }: { children: ReactNode }) {
  // A CSP usa nonce por requisição (src/proxy.ts): páginas estáticas não teriam o nonce
  // nos scripts e seriam bloqueadas. O app é autenticado, então não perde cache útil.
  await connection();
  return (
    <html lang="pt-BR" data-version={process.env.ADVISOR_VERSION || undefined}>
      <body>
        <a href="#conteudo" className="skip-link">
          Pular para o conteúdo
        </a>
        {children}
      </body>
    </html>
  );
}
