#!/usr/bin/env bash
# Atualiza a plataforma da VM com o que está na main, sem rodar os testes do vm-test.sh.
# Uso, como root, na raiz do repositório:
#   bash scripts/vm/update.sh             # baixa, compila, aplica migrations e sobe
#   bash scripts/vm/update.sh --no-pull   # usa o código que já está aqui
#
# Os testes de cada commit rodam no CI do GitHub; o vm-test.sh continua sendo a validação completa.
# A versão no ar aparece no rodapé do menu do app e no fim deste script.
set -euo pipefail

# Numa função: o git pull pode trocar este arquivo enquanto ele roda.
main() {
  cd "$(dirname "${BASH_SOURCE[0]}")/../.."
  local env_file=infrastructure/docker/.env pull=1 bind code page version group _
  local compose=(docker compose -f infrastructure/docker/compose.dev.yml --env-file "$env_file")
  die() { echo "ERRO: $*" >&2; exit 1; }
  if [[ "${1:-}" == --no-pull ]]; then pull=0; shift; fi
  [[ $# -eq 0 ]] || die "uso: bash scripts/vm/update.sh [--no-pull]"
  [[ -w "$env_file" ]] || die "falta $env_file: rode bash scripts/vm-test.sh uma vez antes"

  if [[ $pull -eq 1 ]]; then git pull --ff-only || die "o git pull falhou; nada foi alterado no ar"; fi
  version="$(bash scripts/vm/set-version.sh "$env_file")"
  unset ADVISOR_VERSION # exportada, venceria o arquivo
  echo "==> versão $version"

  # Em grupos: a VM tem pouca memória para compilar tudo junto (T-118). O que está no ar segue no ar.
  for group in "api worker" app marketing; do
    echo "==> compilando: $group"
    # shellcheck disable=SC2086 # lista de serviços
    "${compose[@]}" build --quiet $group || die "a compilação falhou; o que estava no ar continua no ar"
  done
  echo "==> migrations"
  "${compose[@]}" run --rm migrate || die "as migrations falharam; o que estava no ar continua no ar"
  echo "==> subindo"
  if ! "${compose[@]}" up -d --wait --wait-timeout 300; then
    "${compose[@]}" ps
    "${compose[@]}" logs --tail 20 api worker app
    die "algum serviço não subiu; o motivo está no log acima"
  fi

  bind="$(sed -n 's/^TRAEFIK_BIND=//p' "$env_file" | tail -1)"
  bind="${bind:-127.0.0.1:8080}"
  code="" page=""
  # O Traefik leva alguns segundos para enxergar os contêineres recriados.
  for _ in $(seq 1 60); do
    code="$(curl -s -o /dev/null --max-time 5 -w '%{http_code}' -H 'Host: app.localhost' "http://$bind/api/v1/me" || true)"
    page="$(curl -fs --max-time 5 -H 'Host: app.localhost' "http://$bind/entrar" || true)"
    if [[ "$code" == 401 && "$page" == *"data-version=\"$version\""* ]]; then
      printf 'Pronto em %dm%02ds: versão %s no ar. Recarregue a página do app.\n' $((SECONDS / 60)) $((SECONDS % 60)) "$version"
      return 0
    fi
    sleep 1
  done
  die "os serviços subiram, mas a versão $version não respondeu em 60 s (/api/v1/me → $code)"
}
main "$@"
exit
