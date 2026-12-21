#!/usr/bin/env bash
# Árvore de distribuição do agente, em três passos (ADR-0006: a assinatura fica no meio):
#
#   1. build   (precisa de Go 1.27)
#        VERSION=0.1.0 DOWNLOAD_URL=https://downloads.exemplo.com.br bash agent/installer/build-release.sh build <dist>
#      <dist>/advisor-agent_linux_amd64, advisor-agent_linux_arm64, advisor-agent_windows_amd64.exe,
#      install.sh e install.ps1 (com DOWNLOAD_URL gravada), tudo num diretório plano.
#
#   2. assinatura (precisa de Node e gpg; ver scripts/signing/sign-release.sh e ADR-0006)
#        bash scripts/signing/sign-release.sh <dist>        (ADVISOR_SIGNING_MODE=dev só na VM)
#      embute a verificação nos instaladores, assina (.exe/.ps1 Authenticode, SHA256SUMS OpenPGP)
#      e gera SHA256SUMS.
#
#   3. layout
#        VERSION=0.1.0 bash agent/installer/build-release.sh layout <dist> <saída>
#      <saída>/install.sh, <saída>/install.ps1          (o que o comando do app baixa)
#      <saída>/agent/<versão>/…  e  <saída>/agent/latest/…  (binários, SHA256SUMS, .asc)
#
# DOWNLOAD_URL é onde <saída> vai ser publicada (hospedagem ainda não decidida, P-31); vazio deixa
# os instaladores exigindo --download-url / -DownloadUrl.
set -euo pipefail
cmd="${1:-}"
version="${VERSION:?informe VERSION (semver)}"
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+([-+][0-9A-Za-z.-]+)?$ ]] || { echo "VERSION inválida: $version" >&2; exit 2; }
agent_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

case "$cmd" in
  build)
    dist="${2:?informe o diretório de saída do build}"
    download_url="${DOWNLOAD_URL:-}"
    [[ "$download_url" != *['|&\\']* ]] || { echo "DOWNLOAD_URL com caractere inválido" >&2; exit 2; }
    mkdir -p "$dist" && dist="$(cd "$dist" && pwd)"
    cd "$agent_dir"
    export CGO_ENABLED=0
    for target in linux/amd64 linux/arm64 windows/amd64; do
      os="${target%/*}" arch="${target#*/}" ext=""
      [[ "$os" == windows ]] && ext=".exe"
      GOOS="$os" GOARCH="$arch" go build -trimpath -ldflags "-s -w -X main.version=$version" \
        -o "$dist/advisor-agent_${os}_${arch}${ext}" ./cmd/advisor-agent
    done
    for f in install.sh install.ps1; do
      [[ -f "installer/$f" ]] || continue
      sed "s|__ADVISOR_DOWNLOAD_URL__|$download_url|" "installer/$f" >"$dist/$f"
    done
    chmod 0755 "$dist/install.sh"
    echo "build pronto em $dist (versão $version); próximo passo: scripts/signing/sign-release.sh $dist" >&2
    ;;
  layout)
    dist="${2:?informe o diretório do build}" out="${3:?informe o diretório de saída}"
    # Sem SHA256SUMS o dist não passou pela assinatura: nada é publicado.
    [[ -f "$dist/SHA256SUMS" ]] || { echo "$dist sem SHA256SUMS: rode scripts/signing/sign-release.sh antes" >&2; exit 1; }
    mkdir -p "$out/agent"
    rm -rf "${out:?}/agent/$version" "$out/agent/latest"
    cp -r "$dist" "$out/agent/$version"
    cp -r "$dist" "$out/agent/latest"
    for f in install.sh install.ps1 install.sh.asc; do
      if [[ -f "$dist/$f" ]]; then cp "$dist/$f" "$out/"; fi
    done
    echo "árvore de distribuição em $out:" >&2
    (cd "$out" && find . -type f | sort) >&2
    ;;
  *)
    echo "uso: build-release.sh build <dist> | layout <dist> <saída>" >&2
    exit 2
    ;;
esac
