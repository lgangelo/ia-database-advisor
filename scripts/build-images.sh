#!/usr/bin/env bash
# Gera as imagens de produção (api, worker, app, marketing) a partir de um commit (E01-25).
#
# Build reprodutível, no sentido usado aqui (DECISIONS T-27):
#   - o contexto é o "git archive" do commit, não a pasta de trabalho (nada fora do git entra);
#   - dependências pelo pnpm-lock.yaml (--frozen-lockfile), pnpm na versão do packageManager e
#     Node na versão exata do Dockerfile (ou com digest, via NODE_IMAGE_SLIM / NODE_IMAGE_ALPINE);
#   - tag = commit (12 caracteres) e rótulos OCI com commit e data DO COMMIT (não a do build).
#   O mesmo commit gera as mesmas entradas; não prometemos imagem idêntica bit a bit.
#
# Uso (na raiz do repositório, na VM):
#   bash scripts/build-images.sh                         # HEAD; URLs do site com os padrões
#   bash scripts/build-images.sh --env-file infrastructure/docker/.env.staging
#   bash scripts/build-images.sh --ref <commit> [--only api,worker]
# Imprime ADVISOR_VERSION=<tag> no fim, para o compose de staging.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

REF=HEAD
ENV_FILE=""
ONLY="api,worker,app,marketing"
while [[ $# -gt 0 ]]; do
  case "$1" in
    --ref) REF="$2"; shift 2 ;;
    --env-file) ENV_FILE="$2"; shift 2 ;;
    --only) ONLY="$2"; shift 2 ;;
    *) echo "opção desconhecida: $1" >&2; exit 2 ;;
  esac
done

if [[ -n "$ENV_FILE" ]]; then
  [[ -f "$ENV_FILE" ]] || { echo "arquivo não encontrado: $ENV_FILE" >&2; exit 1; }
  set -a; . "$ENV_FILE"; set +a
fi

REVISION="$(git rev-parse --verify "${REF}^{commit}")"
TAG="$(git rev-parse --short=12 "$REVISION")"
VERSION="${VERSION:-$(git describe --tags --always "$REVISION")}"
CREATED="$(git show -s --format=%cI "$REVISION")"
EPOCH="$(git show -s --format=%ct "$REVISION")"
if [[ "$REF" == HEAD && -n "$(git status --porcelain --untracked-files=no)" ]]; then
  echo "aviso: há alterações não commitadas; elas NÃO entram nas imagens (contexto = commit $TAG)" >&2
fi

# BuildKit obrigatório: os Dockerfiles usam cache de build (store do pnpm, turbo e Next, T-118).
# Esses caches ficam fora das camadas e são chaveados pelo conteúdo: a imagem continua saindo só do
# commit, e o build de dev do compose (mesmo conteúdo) deixa as camadas prontas para este.
export DOCKER_BUILDKIT=1

CTX="$(mktemp -d -t advisor-build.XXXXXX)"
trap 'rm -rf "$CTX"' EXIT
git archive --format=tar "$REVISION" | tar -x -C "$CTX"

build() { # build <serviço> <imagem base> [build-args extras...]
  local svc="$1" base="$2"; shift 2
  local args=(
    --file "$CTX/apps/$svc/Dockerfile"
    --tag "advisor-$svc:$TAG"
    --build-arg "VERSION=$VERSION"
    --build-arg "REVISION=$REVISION"
    --build-arg "CREATED=$CREATED"
    --build-arg "SOURCE_DATE_EPOCH=$EPOCH"
  )
  [[ -n "$base" ]] && args+=(--build-arg "NODE_IMAGE=$base")
  echo "==> advisor-$svc:$TAG"
  docker build "${args[@]}" "$@" "$CTX"
}

for svc in ${ONLY//,/ }; do
  case "$svc" in
    api | worker) build "$svc" "${NODE_IMAGE_SLIM:-}" ;;
    app) build app "${NODE_IMAGE_ALPINE:-}" ;;
    # O site embute as URLs públicas no build (páginas estáticas): uma imagem por ambiente.
    marketing)
      build marketing "${NODE_IMAGE_ALPINE:-}" \
        --build-arg "NEXT_PUBLIC_APP_URL=${MARKETING_APP_URL:-http://app.localhost}" \
        --build-arg "NEXT_PUBLIC_SITE_URL=${MARKETING_SITE_URL:-http://localhost}"
      ;;
    *) echo "serviço desconhecido: $svc" >&2; exit 2 ;;
  esac
done

echo
for svc in ${ONLY//,/ }; do
  printf '%-28s %s\n' "advisor-$svc:$TAG" "$(docker image inspect -f '{{.Id}}' "advisor-$svc:$TAG")"
done
echo "ADVISOR_VERSION=$TAG"
