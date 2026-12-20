import type { Metadata } from 'next';
import { PRODUCT_NAME } from './site';

/** Metadados padrão de uma página: título, descrição, URL canônica e Open Graph. */
export function pageMetadata(path: string, title: string, description: string): Metadata {
  return {
    title,
    description,
    alternates: { canonical: path },
    openGraph: {
      type: 'website',
      locale: 'pt_BR',
      siteName: PRODUCT_NAME,
      title: `${title} | ${PRODUCT_NAME}`,
      description,
      url: path,
    },
  };
}
