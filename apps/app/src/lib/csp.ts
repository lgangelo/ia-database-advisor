/**
 * Content-Security-Policy do app autenticado (com nonce por requisição).
 *
 * O app mostra texto que vem de agentes instalados nos clientes (evidências dos achados) e,
 * no futuro, da IA. O React já escapa tudo; a CSP é a segunda barreira se um XSS aparecer.
 * Sem 'unsafe-inline' em script: só roda o que o Next marcar com o nonce desta requisição.
 */
export function buildCsp(nonce: string, isDev: boolean): string {
  const directives = [
    "default-src 'self'",
    // 'unsafe-eval' só em dev: o React usa eval para montar as pilhas de erro do servidor.
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${isDev ? " 'unsafe-eval'" : ''}`,
    // CSS inline liberado: o Next e o React aplicam estilos sem nonce. O risco de CSS
    // injetado é bem menor que o de script, que continua só com nonce.
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' blob: data:",
    "font-src 'self'",
    // A API fica na mesma origem (/api); nada de terceiros.
    "connect-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    // Em dev o app roda em http://localhost: não forçar https nos recursos.
    ...(isDev ? [] : ['upgrade-insecure-requests']),
  ];
  return directives.join('; ');
}

/** Nonce aleatório (128 bits) em base64. */
export function newNonce(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return btoa(String.fromCharCode(...bytes));
}
