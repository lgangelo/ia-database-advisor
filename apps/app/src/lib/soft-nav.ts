/**
 * Troca de tela sem recarregar a página (T-151). Devolve o caminho quando o link pode ser seguido
 * pelo roteador; null deixa o navegador agir como sempre.
 *
 * Ficam com o navegador: outro site, download, nova aba, âncora (a tela lê o `#` ao abrir), laudo
 * (lê o período ao abrir) e painéis personalizados, na ida e na volta: é o navegador que avisa de
 * edição não salva.
 */
const OWN_RULES = /^\/orgs\/[^/]+\/paineis\/[^/]+|\/laudo\/?$/;

export function softPath(
  link: { href: string; target: string; download: boolean },
  current: string,
): string | null {
  if (link.download || (link.target && link.target !== '_self')) return null;
  const from = new URL(current);
  const to = new URL(link.href, from);
  if (to.origin !== from.origin || to.hash) return null;
  if (!/^\/(orgs|organizacoes|conta)(\/|$)/.test(to.pathname)) return null;
  if (OWN_RULES.test(to.pathname) || OWN_RULES.test(from.pathname)) return null;
  return to.pathname + to.search;
}
