import Link from 'next/link';
import { PAGES, PRODUCT_NAME } from '@/lib/site';

export function SiteFooter() {
  return (
    <footer className="site-footer">
      <div className="container">
        <nav aria-label="Rodapé">
          <ul>
            {PAGES.filter((page) => page.path !== '/').map((page) => (
              <li key={page.path}>
                <Link href={page.path}>{page.title}</Link>
              </li>
            ))}
          </ul>
        </nav>
        <p>
          {PRODUCT_NAME} é um nome provisório. Produto em desenvolvimento: as funcionalidades
          descritas neste site estão sendo construídas e validadas com empresas piloto.
        </p>
      </div>
    </footer>
  );
}
