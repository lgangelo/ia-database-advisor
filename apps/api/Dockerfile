# syntax=docker/dockerfile:1
# Imagem de produção da API (NestJS). Contexto de build: raiz do repositório.
#   docker build -f apps/api/Dockerfile -t advisor-api .
# Imagens de staging/produção: scripts/build-images.sh (contexto = git archive do commit, tag = commit).
# A mesma imagem aplica as migrations (serviço "migrate" no compose).

# Versão exata do Node (E01-25). Para fixar também o digest:
#   --build-arg NODE_IMAGE=node:26.15.1-slim@sha256:<digest>
ARG NODE_IMAGE=node:26.15.1-slim

FROM ${NODE_IMAGE} AS base
ENV TURBO_TELEMETRY_DISABLED=1 NEXT_TELEMETRY_DISABLED=1 DO_NOT_TRACK=1
WORKDIR /repo
# pnpm na versão exata do "packageManager" do package.json.
COPY package.json ./
RUN PNPM_VERSION="$(sed -n 's/.*"packageManager": "pnpm@\([^"]*\)".*/\1/p' package.json)" \
 && test -n "$PNPM_VERSION" && npm install -g "pnpm@${PNPM_VERSION}" >/dev/null 2>&1

# --- dependências: só os package.json do workspace e o lockfile ---
# O estágio "manifests" roda a cada mudança, mas só extrai os package.json (mesmos caminhos); o
# COPY seguinte só invalida a camada quando eles ou o lockfile mudam (o BuildKit compara conteúdo,
# não data). O store do pnpm fica num cache do BuildKit, fora das camadas: nada de segredo nele.
FROM base AS manifests
COPY . /src
RUN mkdir /out && cd /src \
 && { echo pnpm-lock.yaml; echo pnpm-workspace.yaml; find . -name package.json -not -path '*/node_modules/*'; } \
  | tar -cf - -T - | tar -xf - -C /out

FROM base AS deps
COPY --from=manifests /out/ ./
RUN --mount=type=cache,id=advisor-pnpm-store,target=/pnpm/store \
    pnpm install --frozen-lockfile --prefer-offline --store-dir /pnpm/store

# --- build: código-fonte por cima das dependências ---
FROM deps AS build
COPY . .
# Saídas dos pacotes já compilados vêm do cache local do turbo (chave = conteúdo das entradas).
RUN --mount=type=cache,id=advisor-turbo-slim,target=/turbo-cache \
    pnpm turbo run build --filter @advisor/api... --cache-dir=/turbo-cache
# deploy: só dependências de produção, com os pacotes internos copiados (não linkados).
# Mesmo caminho (/app) no runtime: os links internos do node_modules continuam válidos.
RUN --mount=type=cache,id=advisor-pnpm-store,target=/pnpm/store \
    pnpm --filter @advisor/api deploy --prod --prefer-offline --store-dir /pnpm/store /app

FROM ${NODE_IMAGE} AS runtime
# Rastreabilidade: preenchidos pelo scripts/build-images.sh a partir do commit.
ARG VERSION=dev
ARG REVISION=unknown
ARG CREATED=1970-01-01T00:00:00Z
LABEL org.opencontainers.image.title="advisor-api" \
      org.opencontainers.image.description="AI Database Advisor — API HTTP" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.revision="${REVISION}" \
      org.opencontainers.image.created="${CREATED}"
ENV NODE_ENV=production PORT=3000
WORKDIR /app
# Arquivos do root, só lidos pelo processo: a imagem roda com sistema de arquivos read-only.
COPY --from=build --chown=root:root /app /app
USER node
EXPOSE 3000
HEALTHCHECK --interval=10s --timeout=3s --start-period=10s --retries=5 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:3000/health/ready').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
STOPSIGNAL SIGTERM
CMD ["node", "dist/main.js"]
