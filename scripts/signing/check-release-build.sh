#!/usr/bin/env bash
# Prova da release do agente (P-25, P-26, ADR-0006), a mesma no CI e no vm-test.sh. Não assina nada de
# verdade e não usa segredo: a assinatura com chave descartável é testada em signing.test.mjs.
#   check-release-build.sh build <pasta>     dois builds do mesmo código, bit a bit iguais (Linux e Windows)
#   check-release-build.sh pipeline <pasta>  modo dev sobre os binários reais, falha fechado sem chave
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../.."
[[ $# -eq 2 ]] || { echo "uso: check-release-build.sh build|pipeline <pasta>" >&2; exit 2; }
dir="$2"

case "$1" in
  build)
    mkdir -p "$dir/1" "$dir/2"
    dir="$(cd "$dir" && pwd)"
    cd agent
    export CGO_ENABLED=0 GOFLAGS=-mod=readonly GOTOOLCHAIN=local
    go mod download
    # O primeiro build usa o cache que houver; o segundo parte do zero, num cache vazio só dele. Os dois
    # têm de ser idênticos: um resto de cache que mudasse o binário apareceria aqui.
    for i in 1 2; do
      if [[ $i == 2 ]]; then GOCACHE="$(mktemp -d)"; export GOCACHE; fi
      GOOS=linux GOARCH=amd64 go build -trimpath -ldflags "-X main.version=0.0.0-vm" -o "$dir/$i/advisor-agent_linux_amd64" ./cmd/advisor-agent
      GOOS=windows GOARCH=amd64 go build -trimpath -ldflags "-X main.version=0.0.0-vm" -o "$dir/$i/advisor-agent_windows_amd64.exe" ./cmd/advisor-agent
    done
    (cd "$dir" && sha256sum 1/* 2/*)
    cmp "$dir/1/advisor-agent_linux_amd64" "$dir/2/advisor-agent_linux_amd64"
    cmp "$dir/1/advisor-agent_windows_amd64.exe" "$dir/2/advisor-agent_windows_amd64.exe"
    echo "build reprodutível: os dois builds são idênticos"
    ;;
  pipeline)
    printf 'version=0.0.0-vm\n' >"$dir/RELEASE" # versão assinada (P-31), como o build-release.sh grava
    node scripts/signing/artifact-check.mjs "$dir/advisor-agent_windows_amd64.exe"
    if ADVISOR_SIGNING_MODE=dev bash scripts/signing/sign-release.sh "$dir" 2>/dev/null; then
      echo "ERRO: modo dev passou sem ADVISOR_ALLOW_DEV_SIGNING=1"; exit 1
    fi
    echo "modo dev sem a trava ADVISOR_ALLOW_DEV_SIGNING=1: recusado"
    ADVISOR_SIGNING_MODE=dev ADVISOR_ALLOW_DEV_SIGNING=1 bash scripts/signing/sign-release.sh "$dir"
    cat "$dir/SHA256SUMS"
    test -f "$dir/DEV-UNSIGNED.txt"
    if ADVISOR_SIGNING_MODE=required bash scripts/signing/sign-release.sh "$dir" 2>/dev/null; then
      echo "ERRO: modo required passou sem chave configurada"; exit 1
    fi
    echo "modo required sem chave: recusado (falha fechado)"
    ;;
  *) echo "uso: check-release-build.sh build|pipeline <pasta>" >&2; exit 2 ;;
esac
