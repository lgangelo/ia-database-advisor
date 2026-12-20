# syntax=docker/dockerfile:1
# Imagem do site público (Next.js standalone). Contexto de build: RAIZ do repositório.
#   docker build -f apps/marketing/Dockerfile -t advisor-marketing .
# As variáveis NEXT_PUBLIC_* são embutidas no build (páginas estáticas): passe-as como build args.
ARG NODE_IMAGE=node:26-alpine

FROM ${NODE_IMAGE} AS build
ENV NEXT_TELEMETRY_DISABLED=1 TURBO_TELEMETRY_DISABLED=1 DO_NOT_TRACK=1
WORKDIR /repo
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN PNPM_VERSION="$(sed -n 's/.*"packageManager": "pnpm@\([^"]*\)".*/\1/p' package.json)" \
  && npm install -g "pnpm@${PNPM_VERSION}" >/dev/null 2>&1
COPY . .
# Instalação completa: o build usa typescript e @types/node declarados na raiz.
RUN pnpm install --frozen-lockfile
ARG NEXT_PUBLIC_APP_URL=http://app.localhost
ARG NEXT_PUBLIC_SITE_URL=http://localhost
ENV NEXT_PUBLIC_APP_URL=${NEXT_PUBLIC_APP_URL} \
    NEXT_PUBLIC_SITE_URL=${NEXT_PUBLIC_SITE_URL}
RUN pnpm --filter @advisor/marketing build

FROM ${NODE_IMAGE} AS runtime
ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    PORT=3000 \
    HOSTNAME=0.0.0.0
WORKDIR /app
# Arquivos pertencem ao root e são só lidos pelo processo (usuário não-root "node").
COPY --from=build /repo/apps/marketing/.next/standalone ./
COPY --from=build /repo/apps/marketing/.next/static ./apps/marketing/.next/static
USER node
EXPOSE 3000
HEALTHCHECK --interval=10s --timeout=3s --start-period=10s --retries=5 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:3000/').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["node", "apps/marketing/server.js"]
