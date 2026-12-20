# syntax=docker/dockerfile:1
# Imagem da API (NestJS). Contexto de build: raiz do repositório.
#   docker build -f apps/api/Dockerfile -t advisor-api .
# A mesma imagem aplica as migrations (comando "migrate" no compose).

ARG NODE_IMAGE=node:26-slim

FROM ${NODE_IMAGE} AS build
ENV TURBO_TELEMETRY_DISABLED=1 NEXT_TELEMETRY_DISABLED=1 DO_NOT_TRACK=1
WORKDIR /repo
RUN npm install -g pnpm@12.30.1
COPY . .
RUN pnpm install --frozen-lockfile \
 && pnpm turbo run build --filter @advisor/api... \
 && pnpm --filter @advisor/api deploy --prod /app

FROM ${NODE_IMAGE} AS runtime
ENV NODE_ENV=production PORT=3000
WORKDIR /app
COPY --from=build --chown=root:root /app /app
USER node
EXPOSE 3000
HEALTHCHECK --interval=10s --timeout=3s --start-period=10s --retries=5 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:3000/health/ready').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
STOPSIGNAL SIGTERM
CMD ["node", "dist/main.js"]
