import { type NextRequest, NextResponse } from 'next/server';
import { buildCsp, newNonce } from '@/lib/csp';

/**
 * Gera um nonce por requisição e manda a CSP: o Next lê o cabeçalho da requisição e marca
 * os próprios scripts com o nonce (por isso o layout força renderização dinâmica).
 */
export function proxy(request: NextRequest) {
  const nonce = newNonce();
  const csp = buildCsp(nonce, process.env.NODE_ENV === 'development');

  const requestHeaders = new Headers(request.headers);
  requestHeaders.set('x-nonce', nonce);
  requestHeaders.set('Content-Security-Policy', csp);

  const response = NextResponse.next({ request: { headers: requestHeaders } });
  response.headers.set('Content-Security-Policy', csp);
  return response;
}

export const config = {
  matcher: [
    {
      // /api vai para a API (que tem o próprio helmet); estáticos não precisam de CSP.
      source: '/((?!api|_next/static|_next/image|favicon.ico).*)',
      missing: [
        { type: 'header', key: 'next-router-prefetch' },
        { type: 'header', key: 'purpose', value: 'prefetch' },
      ],
    },
  ],
};
