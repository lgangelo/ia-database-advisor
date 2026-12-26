import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { ComponentType } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import BancosPage from './app/bancos/page';
import FaqPage from './app/faq/page';
import HomePage from './app/page';
import PlanosPage from './app/planos/page';
import PlataformaPage from './app/plataforma/page';
import PrivacidadePage from './app/privacidade/page';
import robots from './app/robots';
import SegurancaPage from './app/seguranca/page';
import sitemap from './app/sitemap';
import TermosPage from './app/termos/page';
import { FindingExample } from '@/components/FindingExample';
import { PILOT_CTA_LABEL, PilotCta } from '@/components/PilotCta';
import { TOUR_STEPS } from '@/components/ProductTour';
import { SiteFooter } from '@/components/SiteFooter';
import { SiteHeader } from '@/components/SiteHeader';
import { PAGES, PRODUCT_NAME, appUrl, pilotUrl } from '@/lib/site';

const APP_DIR = join(import.meta.dirname, 'app');

const COMPONENTS: Record<string, ComponentType> = {
  '/': HomePage,
  '/plataforma': PlataformaPage,
  '/bancos': BancosPage,
  '/seguranca': SegurancaPage,
  '/planos': PlanosPage,
  '/faq': FaqPage,
  '/termos': TermosPage,
  '/privacidade': PrivacidadePage,
};

/** Rotas reais do App Router: toda pasta com page.tsx. */
function routesOnDisk(dir = APP_DIR, prefix = ''): string[] {
  const routes = existsSync(join(dir, 'page.tsx')) ? [prefix || '/'] : [];
  for (const name of readdirSync(dir)) {
    if (statSync(join(dir, name)).isDirectory()) {
      routes.push(...routesOnDisk(join(dir, name), `${prefix}/${name}`));
    }
  }
  return routes;
}

function render(Component: ComponentType): string {
  return renderToStaticMarkup(<Component />);
}

const PRICE = /R\$|US\$/;

describe('sitemap e robots', () => {
  it('lista todas as páginas do site, e só elas', () => {
    const urls = sitemap().map((entry) => new URL(entry.url).pathname);
    expect(urls.sort()).toEqual(routesOnDisk().sort());
    expect(urls).toHaveLength(PAGES.length);
  });

  it('robots aponta para o sitemap', () => {
    expect(robots().sitemap).toMatch(/\/sitemap\.xml$/);
  });
});

describe('sem preços (D-01: billing adiado)', () => {
  it.each(Object.entries(COMPONENTS))('a página %s não contém preço', (_path, Component) => {
    expect(render(Component)).not.toMatch(PRICE);
  });

  it('nenhum arquivo-fonte de página contém preço', () => {
    for (const route of routesOnDisk()) {
      const source = readFileSync(join(APP_DIR, route, 'page.tsx'), 'utf8');
      expect(source, route).not.toMatch(PRICE);
    }
  });

  it('a página Planos diz "Em breve — fale conosco"', () => {
    expect(render(PlanosPage)).toContain('Em breve — fale conosco');
  });
});

describe('renderização', () => {
  it('toda rota tem componente testado', () => {
    expect(Object.keys(COMPONENTS).sort()).toEqual(routesOnDisk().sort());
  });

  it('cabeçalho tem o nome do produto e links Entrar/Criar conta para o app', () => {
    const html = renderToStaticMarkup(<SiteHeader />);
    expect(html).toContain(PRODUCT_NAME);
    expect(html).toContain(`href="${appUrl()}/entrar"`);
    expect(html).toContain(`href="${appUrl()}/cadastro"`);
    expect(html).toContain('Entrar');
    expect(html).toContain('Criar conta');
  });

  it('CTA principal leva ao cadastro de piloto', () => {
    const html = renderToStaticMarkup(<PilotCta />);
    expect(html).toContain(PILOT_CTA_LABEL);
    expect(html).toContain(`href="${pilotUrl()}"`);
  });

  it('a home tem um único h1 e o CTA principal', () => {
    const html = render(HomePage);
    expect(html.match(/<h1[\s>]/g)).toHaveLength(1);
    expect(html).toContain(PILOT_CTA_LABEL);
  });

  it('termos e privacidade estão marcados como em elaboração', () => {
    expect(render(TermosPage)).toContain('em elaboração');
    expect(render(PrivacidadePage)).toContain('em elaboração');
  });

  // Enquanto não houver IA nem agente Windows publicados, o site não pode sugerir que há (T-138).
  it.each(Object.entries(COMPONENTS))('a página %s não promete IA nem Windows', (_path, C) => {
    const text = render(C).replace(/<[^>]+>/g, '|');
    for (const [topic, honest] of [
      [/\bIA\b/, /planejad|sem IA|A IA acessa/],
      [/Windows/, /em preparação/],
    ] as const) {
      for (const block of text.split('|').filter((t) => topic.test(t))) {
        expect(block).toMatch(honest);
      }
    }
  });

  it('bancos marcam o que ainda está em validação', () => {
    const html = render(BancosPage);
    for (const engine of ['SQL Server', 'Oracle', 'PostgreSQL']) expect(html).toContain(engine);
    expect(html).toContain('Em validação');
    expect(html).toContain('disponível comercialmente ainda');
  });

  it('rodapé avisa que o nome é provisório', () => {
    expect(renderToStaticMarkup(<SiteFooter />)).toContain('nome provisório');
  });
});

describe('URLs do app', () => {
  it('usa http://app.localhost por padrão e respeita NEXT_PUBLIC_APP_URL', () => {
    expect(appUrl({})).toBe('http://app.localhost');
    expect(appUrl({ NEXT_PUBLIC_APP_URL: 'https://app.exemplo.test/' })).toBe(
      'https://app.exemplo.test',
    );
    expect(pilotUrl({ NEXT_PUBLIC_APP_URL: 'https://app.exemplo.test' })).toBe(
      'https://app.exemplo.test/cadastro?origem=piloto',
    );
  });
});

describe('tour do produto na home', () => {
  it('mostra as 4 etapas, começa em Coletar e é marcado como exemplo ilustrativo', () => {
    const html = render(HomePage);
    for (const step of TOUR_STEPS) expect(html).toContain(step.label);
    expect(html).toMatch(/aria-pressed="true"[^>]*>.*?Coletar/);
    expect(html.match(/aria-pressed="true"/g)).toHaveLength(1);
    expect(html).toContain('Exemplo ilustrativo');
    expect(html).toContain('dados fictícios');
  });

  it('a etapa "Agir" não promete correção automática', () => {
    const agir = TOUR_STEPS.find((s) => s.id === 'act')!;
    const texto = [agir.title, ...agir.lines.map((l) => l.text)].join(' ');
    expect(texto).not.toMatch(/corrig|execut/i);
  });

  it('destaca só a parte da etapa atual do achado', () => {
    const html = renderToStaticMarkup(<FindingExample focus="explain" bare />);
    expect(html.match(/is-focus/g)).toHaveLength(1);
    expect(html).toMatch(
      /data-part="explain"[^>]*class="explain is-focus"|class="explain is-focus"[^>]*data-part="explain"/,
    );
    expect(html.match(/is-dim/g)).toHaveLength(3);
  });
});
