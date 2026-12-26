#!/usr/bin/env bash
# Árvore de distribuição do agente, em três passos (ADR-0006: a assinatura fica no meio):
#
#   1. build   (precisa de Go 1.27)
#        VERSION=0.1.0 ADVISOR_RELEASE_REPO=<dono>/<repo> bash agent/installer/build-release.sh build <dist>
#      <dist>/advisor-agent_linux_amd64, advisor-agent_linux_arm64, advisor-agent_windows_amd64.exe,
#      install.sh e install.ps1 (com a URL de download e a versão gravadas) e RELEASE
#      ("version=<semver>", P-31), tudo num diretório plano: são os assets do release, e o GitHub
#      Releases não tem subpastas.
#
#   2. assinatura (precisa de Node e gpg; ver scripts/signing/sign-release.sh e ADR-0006)
#        bash scripts/signing/sign-release.sh <dist>
#        (na VM de testes: ADVISOR_SIGNING_MODE=dev ADVISOR_ALLOW_DEV_SIGNING=1, sem assinatura)
#      embute a verificação nos instaladores, assina (.exe/.ps1 Authenticode, SHA256SUMS OpenPGP)
#      e gera SHA256SUMS.
#
#   3. layout
#        VERSION=0.1.0 bash agent/installer/build-release.sh layout [--dev] <dist> <saída>
#      <saída>/install.sh, install.ps1, install.sh.asc  (para AGENT_INSTALLER_DIR da API, D-15)
#      <saída>/releases/download/v<versão>/…  e  <saída>/releases/latest/download/…  (espelho
#      local no formato do GitHub Releases: instalação por file:// e testes)
#
#      Um dist de desenvolvimento (DEV-UNSIGNED.txt, sem assinatura) só passa com --dev.
#
#   4. publicação (só o responsável ou o CI): scripts/release/publish-github.sh <dist>
#
# Sistemas (agent/installer/release-targets.sh): ADVISOR_RELEASE_TARGETS=all (padrão) ou linux,
# o MESMO valor nos quatro passos. Com linux, o build não gera o .exe nem o install.ps1, e
# assinatura, layout e publicação recusam qualquer artefato Windows (release só Linux enquanto
# não há certificado Authenticode, P-25). Com all, faltando o Windows, layout e publicação recusam.
# Com windows-teste, o Windows sai sem Authenticode, como versão de teste (D-24).
#
# Hospedagem (D-15): binários no GitHub Releases de um repositório só de releases; os scripts no
# domínio da plataforma. ADVISOR_RELEASE_REPO=<dono>/<repo> grava nos instaladores
# https://github.com/<dono>/<repo>/releases; os instaladores baixam de
# <base>/download/v<versão>/<arquivo> ou <base>/latest/download/<arquivo>. DOWNLOAD_URL troca a
# base inteira (outro servidor no mesmo formato): só https://host[:porta][/caminho], sem usuário,
# query ou caracteres especiais. Sem nenhum dos dois, os instaladores exigem --download-url /
# -DownloadUrl. Sem -ldflags "-s -w" (ADR-0006 §5: binário Go sem símbolos tem mais falso positivo
# de antivírus).
set -euo pipefail
cmd="${1:-}"
version="${VERSION:?informe VERSION (semver)}"
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+([-+][0-9A-Za-z.-]+)?$ ]] || { echo "VERSION inválida: $version" >&2; exit 2; }
agent_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# shellcheck source=release-targets.sh
. "$agent_dir/installer/release-targets.sh"
targets="$(advisor_release_targets)" || exit 2

# Base de download gravada nos instaladores (vazia: exigem --download-url). Vai para dentro dos
# dois instaladores (sed e aspas de shell/PowerShell), por isso a forma estrita.
resolve_download_url() {
  local url="${DOWNLOAD_URL:-}" repo="${ADVISOR_RELEASE_REPO:-}"
  if [[ -n "$repo" ]]; then
    [[ -z "$url" ]] || { echo "use ADVISOR_RELEASE_REPO ou DOWNLOAD_URL, não os dois" >&2; return 1; }
    # Regras de nome do GitHub: dono com letras, dígitos e hífen; repositório também com ponto e _.
    if ! [[ "$repo" =~ ^[A-Za-z0-9][A-Za-z0-9-]{0,38}/[A-Za-z0-9._-]{1,100}$ ]] || [[ "$repo" == */. || "$repo" == */.. ]]; then
      echo "ADVISOR_RELEASE_REPO inválido (use <dono>/<repo>): $repo" >&2
      return 1
    fi
    url="https://github.com/$repo/releases"
  fi
  if [[ -n "$url" ]] && ! [[ "$url" =~ ^https://[A-Za-z0-9.-]+(:[0-9]+)?(/[A-Za-z0-9._~/-]*)?$ ]]; then
    echo "DOWNLOAD_URL inválida (use https://host[:porta][/caminho]): $url" >&2
    return 1
  fi
  printf '%s' "$url"
}

case "$cmd" in
  build)
    dist="${2:?informe o diretório de saída do build}"
    download_url="$(resolve_download_url)" || exit 2
    mkdir -p "$dist" && dist="$(cd "$dist" && pwd)"
    cd "$agent_dir"
    export CGO_ENABLED=0
    for bin in $(advisor_release_binaries "$targets"); do
      target="${bin#advisor-agent_}" target="${target%.exe}"
      GOOS="${target%_*}" GOARCH="${target#*_}" go build -trimpath -ldflags "-X main.version=$version" \
        -o "$dist/$bin" ./cmd/advisor-agent
    done
    for f in $(advisor_release_installers "$targets"); do
      [[ -f "installer/$f" ]] || continue
      sed -e "s|__ADVISOR_DOWNLOAD_URL__|$download_url|" -e "s|__ADVISOR_RELEASE_VERSION__|$version|" "installer/$f" >"$dist/$f"
    done
    # Versão desta release (P-31, requisito 3): coberta pelo SHA256SUMS assinado; os instaladores
    # recusam um RELEASE mais antigo que a versão embutida neles acima.
    printf 'version=%s\n' "$version" >"$dist/RELEASE"
    chmod 0755 "$dist/install.sh"
    echo "build pronto em $dist (versão $version, sistemas: $targets); próximo passo: scripts/signing/sign-release.sh $dist" >&2
    ;;
  layout)
    dev=0
    if [[ "${2:-}" == --dev ]]; then dev=1; shift; fi
    dist="${2:?informe o diretório do build}" out="${3:?informe o diretório de saída}"
    # Sem SHA256SUMS o dist não passou pela assinatura: nada é publicado.
    [[ -f "$dist/SHA256SUMS" ]] || { echo "$dist sem SHA256SUMS: rode scripts/signing/sign-release.sh antes" >&2; exit 1; }
    # Dist de desenvolvimento (sem assinatura) nunca vira árvore de publicação por engano.
    if [[ -f "$dist/DEV-UNSIGNED.txt" && $dev -ne 1 ]]; then
      echo "$dist é um build de desenvolvimento (DEV-UNSIGNED.txt, sem assinatura): layout recusado; use --dev só na VM de testes" >&2
      exit 1
    fi
    advisor_release_check_dist "$targets" "$dist" || exit 1
    # Assets do release: arquivos planos (o GitHub Releases não tem diretórios).
    if [[ -n "$(find "$dist" -mindepth 1 -not -type f -print -quit)" ]]; then
      echo "$dist tem subdiretórios ou links: os assets do release precisam ser arquivos planos" >&2
      exit 1
    fi
    rm -rf "${out:?}/releases/download/v$version" "$out/releases/latest"
    mkdir -p "$out/releases/download/v$version" "$out/releases/latest/download"
    cp "$dist"/* "$out/releases/download/v$version/"
    cp "$dist"/* "$out/releases/latest/download/"
    # Instaladores para o AGENT_INSTALLER_DIR da API. Numa release só Linux, um install.ps1 de uma
    # versão anterior na saída é removido: a API não pode servir um Windows que não é desta versão.
    if [[ "$targets" == linux ]]; then rm -f "$out/install.ps1"; fi
    for f in $(advisor_release_installers "$targets") install.sh.asc; do
      if [[ -f "$dist/$f" ]]; then cp "$dist/$f" "$out/"; fi
    done
    echo "árvore de distribuição em $out:" >&2
    (cd "$out" && find . -type f | sort) >&2
    ;;
  download-url)
    # A base que o build gravaria e as URLs desta versão (conferência antes de publicar).
    url="$(resolve_download_url)" || exit 2
    [[ -n "$url" ]] || { echo "sem ADVISOR_RELEASE_REPO nem DOWNLOAD_URL" >&2; exit 2; }
    printf '%s\n%s/download/v%s/SHA256SUMS\n%s/latest/download/SHA256SUMS\n' "$url" "$url" "$version" "$url"
    ;;
  *)
    echo "uso: build-release.sh build <dist> | layout [--dev] <dist> <saída> | download-url" >&2
    exit 2
    ;;
esac
