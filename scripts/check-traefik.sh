#!/usr/bin/env bash
# Confere as rotas do Traefik com o Traefik de verdade, nos dois composes, sem compilar a plataforma: api,
# app e site são trocados por um serviço que devolve o que recebeu. Projetos e portas próprios; no fim,
# remove só o que criou. Roda no CI. Uso: bash scripts/check-traefik.sh
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
tmp="$(mktemp -d)"
dc() { docker compose -p "advisor-rotas-$kind" -f "infrastructure/docker/compose.$kind.yml" -f "$tmp/$kind.yml" --env-file "$tmp/env" "$@"; }
cleanup() {
  local rc=$?
  for kind in dev staging; do
    [[ -f "$tmp/$kind.yml" ]] || continue
    if ((rc)); then dc logs --tail 30 traefik || true; fi
    dc down --volumes --timeout 1 >/dev/null 2>&1 || true
  done
  rm -rf "$tmp"
}
trap cleanup EXIT

{
  for v in REDIS_PASSWORD JWT_SECRET AGENT_CREDENTIAL_KEY ADVISOR_APP_PASSWORD ADVISOR_MIGRATOR_PASSWORD ADVISOR_VERSION; do echo "$v=x"; done
  echo "TRAEFIK_IMAGE=${TRAEFIK_IMAGE:-traefik:v3}"
  echo "REDIS_IMAGE=redis:8-alpine"
  echo "VM_IMAGE=victoriametrics/victoria-metrics:latest"
  echo "APP_PUBLIC_HOST=app.exemplo.test"
  echo "SITE_PUBLIC_HOST=site.exemplo.test"
  echo "TRAEFIK_BIND=127.0.0.1:18080"
  echo "TRAEFIK_TUNNEL_BIND=127.0.0.1:18081"
  echo "STAGING_TRAEFIK_BIND=127.0.0.1:18180"
  echo "STAGING_TRAEFIK_TUNNEL_BIND=127.0.0.1:18181"
} >"$tmp/env"

ask() { # ask <porta> <host> <caminho> [cabeçalho]: o que o serviço recebeu
  curl -fsS --max-time 5 -H "Host: $2" -H "${4:-X-Nada: 1}" "http://127.0.0.1:$1$3"
}
expect() { # expect <nome> <trecho> <texto>
  [[ "$3" == *"$2"* ]] || { printf 'ERRO: %s: esperado "%s" em:\n%s\n' "$1" "$2" "$3"; exit 1; }
}

check() { # check <dev|staging> <porta web> <porta túnel> <host do app> <host do site>
  kind="$1"
  local web="$2" tunnel="$3" app="$4" site="$5" out s _
  {
    echo "services:"
    for s in api app marketing; do
      printf '  %s:\n    build: !reset null\n    image: traefik/whoami\n    command: !override []\n    environment: !override { WHOAMI_PORT_NUMBER: "3000", WHOAMI_NAME: "%s" }\n' "$s" "$s"
      printf '    volumes: !reset []\n    depends_on: !reset {}\n    healthcheck: !override { disable: true }\n'
    done
  } >"$tmp/$kind.yml"
  dc up -d --quiet-pull traefik api app marketing
  for _ in $(seq 1 30); do ask "$web" "$app" /entrar >/dev/null 2>&1 && break; sleep 1; done

  for port in "$web" "$tunnel"; do
    expect "$kind: app" "Name: app" "$(ask "$port" "$app" /entrar)"
    expect "$kind: api" "Name: api" "$(ask "$port" "$app" /api/v1/me)"
    expect "$kind: agente" "Name: api" "$(ask "$port" "$app" /agent/install.sh)"
    expect "$kind: site" "Name: marketing" "$(ask "$port" "$site" /planos)"
  done
  # O IP do visitante só vale quando vem da Cloudflare; HTTPS e noindex só no túnel.
  out="$(ask "$web" "$app" /api/v1/me 'CF-Connecting-IP: 203.0.113.7')"
  [[ "$out" != *203.0.113.7* ]] || { echo "ERRO: $kind: CF-Connecting-IP forjado passou pela entrada local"; exit 1; }
  out="$(ask "$tunnel" "$app" /api/v1/me 'CF-Connecting-IP: 203.0.113.7')"
  expect "$kind: IP pelo túnel" 203.0.113.7 "$out"
  expect "$kind: HTTPS pelo túnel" "X-Forwarded-Proto: https" "$out"
  expect "$kind: noindex" "noindex" "$(curl -fsS -o /dev/null -D - -H "Host: $app" "http://127.0.0.1:$tunnel/")"
  # Host desconhecido não chega a serviço nenhum.
  out="$(curl -s -o /dev/null -w '%{http_code}' -H 'Host: outro.exemplo.test' "http://127.0.0.1:$tunnel/")"
  expect "$kind: host desconhecido" 404 "$out"
  # Serviço recriado muda de endereço: a rota continua valendo.
  dc up -d --force-recreate app >/dev/null 2>&1
  for _ in $(seq 1 15); do ask "$web" "$app" /entrar >/dev/null 2>&1 && break; sleep 1; done
  expect "$kind: app recriado" "Name: app" "$(ask "$web" "$app" /entrar)"
  out="$(docker inspect -f '{{range .Mounts}}{{.Source}} {{end}}{{.HostConfig.ReadonlyRootfs}}' "$(dc ps -q traefik)")"
  [[ "$out" != *docker.sock* && "$out" == *true ]] || { echo "ERRO: $kind: Traefik com acesso ao Docker ou gravável: $out"; exit 1; }
  echo "$kind: rotas, cabeçalhos e isolamento do Traefik ok"
}

check dev 18080 18081 app.exemplo.test site.exemplo.test
dc up -d --quiet-pull whoami
for _ in $(seq 1 15); do ask 18080 whoami.localhost / >/dev/null 2>&1 && break; sleep 1; done
expect "dev: whoami" Hostname "$(ask 18080 whoami.localhost /)"
check staging 18180 18181 app.staging.localhost staging.localhost
