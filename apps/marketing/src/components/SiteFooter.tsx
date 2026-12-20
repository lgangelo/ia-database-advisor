import Link from 'next/link';
import { PAGES, PRODUCT_NAME, TAGLINE } from '@/lib/site';
import { BrandMark } from './BrandMark';

export function SiteFooter() {
  return (
    <footer className="site-footer">
      <div className="container">
        <div className="footer-top">
          <div>
            <Link href="/" className="brand">
              <BrandMark />
              {PRODUCT_NAME}
            </Link>
            <p className="footer-tagline">{TAGLINE}.</p>
          </div>
          <nav aria-label="Rodapé">
            <ul>
              {PAGES.filter((page) => page.path !== '/').map((page) => (
                <li key={page.path}>
                  <Link href={page.path}>{page.title}</Link>
                </li>
              ))}
            </ul>
          </nav>
        </div>
        <p className="footer-note">
          {PRODUCT_NAME} é um nome provisório. Produto em desenvolvimento: as funcionalidades
          descritas neste site estão sendo construídas e validadas com empresas piloto.
        </p>
      </div>
    </footer>
  );
}
