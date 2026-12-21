import path from 'node:path';
import type { NextConfig } from 'next';

/**
 * O app e a API ficam na MESMA origem (app.<domínio>/api/...): cookies de sessão first-party,
 * sem CORS. Em produção/compose o Traefik envia /api para a API; em `next dev` (sem Traefik)
 * o rewrite abaixo faz o mesmo papel.
 */
const apiUrl = process.env.API_INTERNAL_URL ?? 'http://localhost:3000';

const nextConfig: NextConfig = {
  output: 'standalone',
  outputFileTracingRoot: path.join(import.meta.dirname, '..', '..'),
  // Pacotes internos (CJS em dist/) usados no navegador: deixa o bundler transpilar.
  transpilePackages: ['@advisor/contracts'],
  poweredByHeader: false,
  reactStrictMode: true,
  async rewrites() {
    return process.env.NODE_ENV === 'development'
      ? [{ source: '/api/:path*', destination: `${apiUrl}/api/:path*` }]
      : [];
  },
  async headers() {
    return [
      {
        source: '/:path*',
        headers: [
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'Referrer-Policy', value: 'same-origin' },
          { key: 'X-Frame-Options', value: 'DENY' },
          { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=()' },
          // Só vale em https (o navegador ignora em http://localhost). A CSP vem de src/proxy.ts.
          { key: 'Strict-Transport-Security', value: 'max-age=31536000; includeSubDomains' },
        ],
      },
    ];
  },
};

export default nextConfig;
