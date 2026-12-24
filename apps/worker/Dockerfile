# syntax=docker/dockerfile:1
# Imagem de produção do worker (BullMQ). Contexto de build: raiz do repositório.
#   docker build -f apps/worker/Dockerfile -t advisor-worker .
# Imagens de staging/produção: scripts/build-images.sh (contexto = git archive do commit, tag = commit).

# Versão exata do Node (E01-25). Para fixar também o digest:
#   --build-arg NODE_IMAGE=node:26.15.1-slim@sha256:<digest>
ARG NODE_IMAGE=node:26.15.1-slim

# --- 1. build: instala o monorepo, compila o worker e suas dependências internas ---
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
    pnpm turbo run build --filter @advisor/worker... --cache-dir=/turbo-cache
# deploy: só dependências de produção, com os pacotes internos copiados (não linkados).
# Mesmo caminho (/app) no runtime: os links internos do node_modules continuam válidos.
RUN --mount=type=cache,id=advisor-pnpm-store,target=/pnpm/store \
    pnpm --filter @advisor/worker deploy --prod --prefer-offline --store-dir /pnpm/store /app

FROM ${NODE_IMAGE} AS runtime
ARG VERSION=dev
ARG REVISION=unknown
ARG CREATED=1970-01-01T00:00:00Z
LABEL org.opencontainers.image.title="advisor-worker" \
      org.opencontainers.image.description="AI Database Advisor — worker (filas BullMQ)" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.revision="${REVISION}" \
      org.opencontainers.image.created="${CREATED}"
ENV NODE_ENV=production \
    EMAIL_OUTBOX_DIR=/var/lib/advisor/email-outbox
WORKDIR /app
RUN mkdir -p /var/lib/advisor/email-outbox && chown -R node:node /var/lib/advisor
COPY --from=build --chown=root:root /app /app
USER node
VOLUME ["/var/lib/advisor/email-outbox"]
# Sem porta exposta: o worker não tem HTTP (métricas saem por push — T-26). SIGTERM → encerramento gracioso.
STOPSIGNAL SIGTERM
CMD ["node", "dist/main.js"]
