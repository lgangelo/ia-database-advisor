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
compose_up()    { "${COMPOSE[@]}" up -d --wait --wait-timeout 120; }
no_public_ports() {
  # Redis e VictoriaMetrics não podem ter porta publicada no host.
  ! "${COMPOSE[@]}" port redis 6379 && ! "${COMPOSE[@]}" port victoriametrics 8428
}
traefik_route() {
  local bind; bind="$(grep -E '^TRAEFIK_BIND=' infrastructure/docker/.env | cut -d= -f2)"
  bind="${bind:-127.0.0.1:8080}"
  curl -fsS -H 'Host: whoami.localhost' "http://${bind}/" | grep -q 'Hostname'
}
postgres_checks() {
  set -a; . infrastructure/docker/.env; set +a
  PGPASSWORD="$ADVISOR_MIGRATOR_PASSWORD" psql -h "${PGHOST:-127.0.0.1}" -p "${PGPORT:-5432}" \
    -U advisor_migrator -d advisor_test -v ON_ERROR_STOP=1 -Atc 'select version()' &&
  PGPASSWORD="$ADVISOR_APP_PASSWORD" psql -h "${PGHOST:-127.0.0.1}" -p "${PGPORT:-5432}" \
    -U advisor_app -d advisor_test -v ON_ERROR_STOP=1 -Atc \
    "select case when rolbypassrls or rolsuper then 'ERRO: advisor_app ignora RLS' else 'ok' end from pg_roles where rolname = current_user" |
    tee /dev/stderr | grep -qx ok
}

# --- execução ---
[[ "${1:-}" == "--no-pull" ]] || step "git pull" git_pull
step "pré-requisitos (docker, compose, psql, curl)" prereqs
step "arquivo infrastructure/docker/.env" env_file
step "lint + typecheck + testes unitários + build (contêiner ${NODE_IMAGE})" unit_tests
step "docker compose up (redis, victoriametrics, traefik)" compose_up
step "redis e victoriametrics sem porta publicada" no_public_ports
step "roteamento do traefik (whoami.localhost)" traefik_route
step "postgresql: conexão e papel advisor_app sem BYPASSRLS" postgres_checks

echo
echo "===== RESUMO vm-test ($(git rev-parse --short HEAD 2>/dev/null)) ====="
printf '%s\n' "${RESULTS[@]}"
echo "Log completo: $LOG"
exit "$FAILED"
