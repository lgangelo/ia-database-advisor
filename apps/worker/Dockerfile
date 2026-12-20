# syntax=docker/dockerfile:1
# Imagem do worker (BullMQ). Contexto de build: raiz do repositório.
#   docker build -f apps/worker/Dockerfile -t advisor-worker .

ARG NODE_IMAGE=node:26-slim

# --- 1. build: instala o monorepo, compila o worker e suas dependências internas ---
FROM ${NODE_IMAGE} AS build
ENV TURBO_TELEMETRY_DISABLED=1 NEXT_TELEMETRY_DISABLED=1 DO_NOT_TRACK=1
WORKDIR /repo
RUN npm install -g pnpm@12.30.1
COPY . .
# deploy: só dependências de produção, com os pacotes internos copiados (não linkados).
# Mesmo caminho (/app) no runtime: os links internos do node_modules continuam válidos.
RUN pnpm install --frozen-lockfile \
 && pnpm turbo run build --filter @advisor/worker... \
 && pnpm --filter @advisor/worker deploy --prod /app

# --- 2. runtime: só o necessário, usuário sem privilégios ---
FROM ${NODE_IMAGE} AS runtime
ENV NODE_ENV=production \
    EMAIL_OUTBOX_DIR=/var/lib/advisor/email-outbox
WORKDIR /app
RUN mkdir -p /var/lib/advisor/email-outbox && chown -R node:node /var/lib/advisor
COPY --from=build --chown=root:root /app /app
USER node
VOLUME ["/var/lib/advisor/email-outbox"]
# Sem porta exposta: o worker não tem HTTP. SIGTERM → encerramento gracioso.
STOPSIGNAL SIGTERM
CMD ["node", "dist/main.js"]
