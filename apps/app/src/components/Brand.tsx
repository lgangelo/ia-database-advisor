import { PRODUCT_NAME } from '@/lib/product';

/**
 * Glifo geométrico neutro ao lado do nome. NÃO é um logotipo: a marca está pendente (P-10).
 * Puramente decorativo (o nome do produto vem sempre em texto ao lado).
 */
export function BrandMark() {
  return <span className="brand-glyph" aria-hidden="true" />;
}

/** Nome do produto no topo das telas de conta (entrar, cadastro, confirmação, senha). */
export function AuthBrand() {
  return (
    <p className="auth-brand">
      <span className="brand">
        <BrandMark />
        {PRODUCT_NAME}
      </span>
    </p>
  );
}
