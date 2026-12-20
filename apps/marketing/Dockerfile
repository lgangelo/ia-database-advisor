# syntax=docker/dockerfile:1
# Imagem do site público (Next.js standalone). Contexto de build: RAIZ do repositório.
#   docker build -f apps/marketing/Dockerfile -t advisor-marketing .
# As variáveis NEXT_PUBLIC_* são embutidas no build (páginas estáticas): passe-as como build args.
# Imagens de staging/produção: scripts/build-images.sh (contexto = git archive do commit, tag = commit).
# Versão exata do Node (E01-25). Para fixar também o digest:
#   --build-arg NODE_IMAGE=node:26.15.1-alpine@sha256:<digest>
ARG NODE_IMAGE=node:26.15.1-alpine

FROM ${NODE_IMAGE} AS build
ENV NEXT_TELEMETRY_DISABLED=1 TURBO_TELEMETRY_DISABLED=1 DO_NOT_TRACK=1
WORKDIR /repo
# pnpm na versão exata do "packageManager" do package.json.
COPY package.json ./
RUN PNPM_VERSION="$(sed -n 's/.*"packageManager": "pnpm@\([^"]*\)".*/\1/p' package.json)" \
  && test -n "$PNPM_VERSION" && npm install -g "pnpm@${PNPM_VERSION}" >/dev/null 2>&1
COPY . .
# Instalação completa: o build usa typescript e @types/node declarados na raiz.
RUN pnpm install --frozen-lockfile
ARG NEXT_PUBLIC_APP_URL=http://app.localhost
ARG NEXT_PUBLIC_SITE_URL=http://localhost
ENV NEXT_PUBLIC_APP_URL=${NEXT_PUBLIC_APP_URL} \
    NEXT_PUBLIC_SITE_URL=${NEXT_PUBLIC_SITE_URL}
RUN pnpm --filter @advisor/marketing build

FROM ${NODE_IMAGE} AS runtime
ARG VERSION=dev
ARG REVISION=unknown
ARG CREATED=1970-01-01T00:00:00Z
LABEL org.opencontainers.image.title="advisor-marketing" \
      org.opencontainers.image.description="AI Database Advisor — site público (Next.js)" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.revision="${REVISION}" \
      org.opencontainers.image.created="${CREATED}"
ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    PORT=3000 \
    HOSTNAME=0.0.0.0
WORKDIR /app
# Arquivos pertencem ao root e são só lidos pelo processo (usuário não-root "node"); no staging o
# sistema de arquivos é read-only e só .next/cache é gravável (tmpfs).
COPY --from=build /repo/apps/marketing/.next/standalone ./
COPY --from=build /repo/apps/marketing/.next/static ./apps/marketing/.next/static
USER node
EXPOSE 3000
HEALTHCHECK --interval=10s --timeout=3s --start-period=10s --retries=5 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:3000/').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
STOPSIGNAL SIGTERM
CMD ["node", "apps/marketing/server.js"]
