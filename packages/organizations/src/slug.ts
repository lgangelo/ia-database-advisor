/** Gera um slug a partir do nome: sem acentos, minúsculo, só [a-z0-9-], 3 a 40 caracteres. */
export function slugify(name: string): string {
  const base = name
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/g, '');
  return base.length >= 3 ? base : `org-${base}`.replace(/-+$/g, '').padEnd(3, '0');
}

/** Variação com sufixo curto para resolver colisão de slug. */
export function slugWithSuffix(slug: string, suffix: string): string {
  return `${slug.slice(0, 40 - suffix.length - 1).replace(/-+$/g, '')}-${suffix}`;
}
