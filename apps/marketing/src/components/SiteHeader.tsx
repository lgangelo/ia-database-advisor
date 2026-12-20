import Link from 'next/link';
import { PAGES, PRODUCT_NAME, loginUrl, registerUrl } from '@/lib/site';
import { BrandMark } from './BrandMark';

export function SiteHeader() {
  const navPages = PAGES.filter((page) => page.nav);
  return (
    <header className="site-header">
      <div className="container">
        <Link href="/" className="brand">
          <BrandMark />
          {PRODUCT_NAME}
        </Link>
        <nav aria-label="Principal" className="main-nav">
          <ul>
            {navPages.map((page) => (
              <li key={page.path}>
                <Link href={page.path}>{page.nav}</Link>
              </li>
            ))}
          </ul>
        </nav>
        <ul className="account-links" aria-label="Conta">
          <li>
            <a href={loginUrl()}>Entrar</a>
          </li>
          <li>
            <a href={registerUrl()} className="button button-secondary">
              Criar conta
            </a>
          </li>
        </ul>
      </div>
    </header>
  );
}
