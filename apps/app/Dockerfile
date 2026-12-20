# syntax=docker/dockerfile:1
# Imagem do app autenticado (Next.js standalone). Contexto de build: RAIZ do repositório.
#   docker build -f apps/app/Dockerfile -t advisor-app .
# A API fica na mesma origem (/api), roteada pelo Traefik: nenhuma URL embutida no build.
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
# turbo compila antes os pacotes internos (dist/) que o app importa.
RUN pnpm turbo run build --filter @advisor/app...

FROM ${NODE_IMAGE} AS runtime
ARG VERSION=dev
ARG REVISION=unknown
ARG CREATED=1970-01-01T00:00:00Z
LABEL org.opencontainers.image.title="advisor-app" \
      org.opencontainers.image.description="AI Database Advisor — app autenticado (Next.js)" \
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
COPY --from=build /repo/apps/app/.next/standalone ./
COPY --from=build /repo/apps/app/.next/static ./apps/app/.next/static
USER node
EXPOSE 3000
HEALTHCHECK --interval=10s --timeout=3s --start-period=10s --retries=5 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:3000/').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
STOPSIGNAL SIGTERM
CMD ["node", "apps/app/server.js"]
