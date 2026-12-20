#!/usr/bin/env bash
# Roda a validação completa na VM de testes (D-09) e imprime um resumo curto para colar no chat.
# Uso (na raiz do repositório, na VM):
#   bash scripts/vm-test.sh            # atualiza pelo git e roda tudo
#   bash scripts/vm-test.sh --no-pull  # não faz git pull
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
LOG="$(mktemp -t advisor-vm-test.XXXXXX.log)"
COMPOSE=(docker compose -f infrastructure/docker/compose.dev.yml --env-file infrastructure/docker/.env)
NODE_IMAGE="${NODE_IMAGE:-node:26}"
PNPM_VERSION="$(sed -n 's/.*"packageManager": "pnpm@\([^"]*\)".*/\1/p' package.json)"

declare -a RESULTS=()
FAILED=0

step() { # step "<nome>" <comando...>
  local name="$1"; shift
  echo "===== $name =====" >>"$LOG"
  if "$@" >>"$LOG" 2>&1; then
    RESULTS+=("PASS  $name")
  else
    RESULTS+=("FAIL  $name")
    FAILED=1
    echo "----- últimas linhas de: $name -----"
    tail -n 25 "$LOG"
    echo "------------------------------------"
  fi
}

# --- verificações individuais ---
git_pull()      { git pull --ff-only; }
prereqs()       { command -v docker && docker compose version && command -v psql && command -v curl; }
env_file()      { test -f infrastructure/docker/.env && grep -Eq '^REDIS_PASSWORD=.+' infrastructure/docker/.env; }
unit_tests()    {
  # Testa exatamente o que está commitado (git archive), dentro de um contêiner Node limpo.
  git archive --format=tar HEAD | docker run --rm -i "$NODE_IMAGE" bash -euo pipefail -c "
    mkdir /repo && cd /repo && tar -x
    npm i -g pnpm@${PNPM_VERSION} >/dev/null 2>&1
    pnpm install --frozen-lockfile
    pnpm verify"
}
integration_tests() {
  # Testes de integração contra o PostgreSQL da VM (banco advisor_test, recriado a cada execução).
  # Os testes que precisam de Redis ficam "skipped" aqui (sem REDIS_URL): ver redis_integration_tests.
  # --network host: o contêiner alcança o PostgreSQL em 127.0.0.1 como o próprio host.
  set -a; . infrastructure/docker/.env; set +a
  git archive --format=tar HEAD | docker run --rm -i --network host \
    -e PGHOST="${PGHOST:-127.0.0.1}" -e PGPORT="${PGPORT:-5432}" -e ADVISOR_TEST_DB=advisor_test \
    -e ADVISOR_MIGRATOR_PASSWORD -e ADVISOR_APP_PASSWORD \
    "$NODE_IMAGE" bash -euo pipefail -c "
    mkdir /repo && cd /repo && tar -x
    npm i -g pnpm@${PNPM_VERSION} >/dev/null 2>&1
    pnpm install --frozen-lockfile
    pnpm test:integration"
}
redis_integration_tests() {
  # O Redis do compose não publica porta e a rede advisor-dev_backend é interna (sem internet);
  # um contêiner também não pode usar --network host junto com outra rede. Solução mais simples:
  # o contêiner de testes nasce na rede padrão (bridge, com internet para o pnpm install) e é
  # conectado TAMBÉM à advisor-dev_backend antes de iniciar; lá o nome "redis" resolve pelo DNS
  # do Docker. Os testes usam prefixo de chaves aleatório: não disputam jobs com o worker do compose.
  set -a; . infrastructure/docker/.env; set +a
  local cid
  cid="$(REDIS_URL="redis://:${REDIS_PASSWORD}@redis:6379" docker create -i --rm -e REDIS_URL "$NODE_IMAGE" \
    bash -euo pipefail -c "
      mkdir /repo && cd /repo && tar -x
      npm i -g pnpm@${PNPM_VERSION} >/dev/null 2>&1
      pnpm install --frozen-lockfile
      node scripts/turbo.mjs run test:integration --filter @advisor/notifications --filter @advisor/worker")" ||
    return 1
  docker network connect advisor-dev_backend "$cid" || { docker rm -f "$cid"; return 1; }
  git archive --format=tar HEAD | docker start -ai "$cid"
}
compose_up()    { "${COMPOSE[@]}" up -d --build --wait --wait-timeout 300; }
worker_running() {
  # O worker do compose conectou no Redis e iniciou o consumidor da fila de e-mail.
  local _
  for _ in $(seq 1 30); do
    if "${COMPOSE[@]}" logs worker 2>&1 | grep -q 'consumidor iniciado'; then
      echo "worker: consumidor iniciado"
      return 0
    fi
    sleep 1
  done
  "${COMPOSE[@]}" logs --tail 30 worker
  return 1
}
no_public_ports() {
  # Redis, VictoriaMetrics e worker não podem ter porta publicada no host.
  # (O "docker compose port" de versões recentes imprime ":0" e sai com 0 quando não há porta,
  #  por isso olhamos as portas publicadas do contêiner diretamente.)
  local svc cid published
  for svc in redis victoriametrics worker; do
    cid="$("${COMPOSE[@]}" ps -q "$svc")"
    [[ -n "$cid" ]] || { echo "serviço $svc não está rodando"; return 1; }
    published="$(docker port "$cid")"
    if [[ -n "$published" ]]; then echo "$svc publica portas: $published"; return 1; fi
    echo "$svc: nenhuma porta publicada"
  done
}
traefik_route() {
  local bind; bind="$(grep -E '^TRAEFIK_BIND=' infrastructure/docker/.env | cut -d= -f2)"
  bind="${bind:-127.0.0.1:8080}"
  curl -fsS -H 'Host: whoami.localhost' "http://${bind}/" | grep -q 'Hostname'
}
marketing_route() {
  # Site público (S1-18) servido pelo Traefik em Host(localhost), sem porta própria publicada.
  local bind cid; bind="$(grep -E '^TRAEFIK_BIND=' infrastructure/docker/.env | cut -d= -f2)"
  bind="${bind:-127.0.0.1:8080}"
  cid="$("${COMPOSE[@]}" ps -q marketing)"
  [[ -n "$cid" ]] || { echo "serviço marketing não está rodando"; return 1; }
  [[ -z "$(docker port "$cid")" ]] || { echo "marketing publica portas"; return 1; }
  local home sitemap  # em variável: grep -q fecharia o pipe cedo e o pipefail acusaria o curl
  home="$(curl -fsS -H 'Host: localhost' "http://${bind}/")" || return 1
  sitemap="$(curl -fsS -H 'Host: localhost' "http://${bind}/sitemap.xml")" || return 1
  [[ "$home" == *'lang="pt-BR"'* && "$sitemap" == *'/planos'* ]]
}
postgres_checks() {
  set -a; . infrastructure/docker/.env; set +a
  PGPASSWORD="$ADVISOR_MIGRATOR_PASSWORD" psql -h "${PGHOST:-127.0.0.1}" -p "${PGPORT:-5432}" \
    -U advisor_migrator -d advisor_test -v ON_ERROR_STOP=1 -Atc 'select version()' &&
  PGPASSWORD="$ADVISOR_APP_PASSWORD" psql -h "${PGHOST:-127.0.0.1}" -p "${PGPORT:-5432}" \
    -U advisor_app -d advisor_test -v ON_ERROR_STOP=1 -Atc \
    "select case when rolbypassrls or rolsuper then 'ERRO: advisor_app ignora RLS' else 'ok' end from pg_roles where rolname = current_user" \
    >"$LOG.pg" 2>&1
  # Não usar "tee /dev/stderr": reabrir /dev/stderr trunca o arquivo de log.
  local out; out="$(cat "$LOG.pg")"; rm -f "$LOG.pg"
  echo "advisor_app: $out"
  [[ "$out" == "ok" ]]
}

# --- execução ---
[[ "${1:-}" == "--no-pull" ]] || step "git pull" git_pull
step "pré-requisitos (docker, compose, psql, curl)" prereqs
step "arquivo infrastructure/docker/.env" env_file
step "lint + typecheck + testes unitários + build (contêiner ${NODE_IMAGE})" unit_tests
step "docker compose up --build (redis, victoriametrics, traefik, worker, marketing)" compose_up
step "redis, victoriametrics e worker sem porta publicada" no_public_ports
step "worker: consumidor da fila notifications.email iniciado" worker_running
step "roteamento do traefik (whoami.localhost)" traefik_route
step "site público via traefik (localhost, sem porta publicada)" marketing_route
step "postgresql: conexão e papel advisor_app sem BYPASSRLS" postgres_checks
step "testes de integração PostgreSQL (migrations, RLS, permissões e autenticação)" integration_tests
step "testes de integração Redis (fila de e-mail, worker, DLQ e shutdown)" redis_integration_tests

echo
echo "===== RESUMO vm-test ($(git rev-parse --short HEAD 2>/dev/null)) ====="
printf '%s\n' "${RESULTS[@]}"
echo "Log completo: $LOG"
exit "$FAILED"
