#!/usr/bin/env bash
# Publica um build ASSINADO do agente no GitHub Releases do repositório só de releases (D-15).
#
# SÓ o responsável pela release ou o CI rodam este script (conta com 2FA; ver
# docs/RELEASE_AGENT.md). Ele não assina nada: recebe a árvore que saiu de
# scripts/signing/sign-release.sh e confere tudo antes de enviar.
#
#   ADVISOR_RELEASE=1 VERSION=0.1.0 ADVISOR_RELEASE_REPO=<dono>/<repo> \
#   ADVISOR_GPG_KEY_FPR=<fingerprint publicado> bash scripts/release/publish-github.sh <dist>
#
# Recusa (nada é enviado):
#   - sem ADVISOR_RELEASE=1;
#   - dist de desenvolvimento (DEV-UNSIGNED.txt) ou instalador em modo dev;
#   - dist com subdiretórios ou links (os assets do Releases são planos);
#   - faltando binário, SHA256SUMS ou SHA256SUMS.asc;
#   - assinatura OpenPGP que não confere com o fingerprint informado (o mesmo código de
#     verificação do install.sh, scripts/signing/verify-release.sh);
#   - instaladores gravados com outra URL de download (build feito para outro repositório);
#   - tag v<versão> já publicada (uma versão nunca é substituída).
#
# Vão para o release só os binários, SHA256SUMS, SHA256SUMS.asc e release-key.gpg.b64. Os scripts
# install.sh/install.ps1 vão para o domínio da plataforma (AGENT_INSTALLER_DIR da API), não para
# o servidor dos binários (P-31, requisito 1).
#
# ADVISOR_RELEASE_TARGETS=linux publica uma release só Linux (sem .exe nem install.ps1; recusa o
# dist se houver qualquer artefato Windows). windows-teste publica o Windows sem Authenticode, como
# versão de teste (D-24). Padrão: all, que exige o Windows assinado.
#
# ADVISOR_PUBLISH_DRY_RUN=1 faz todas as conferências e só imprime o comando do gh (testes e
# ensaio antes da primeira publicação).
set -euo pipefail

die() {
  printf 'publish-github: %s\n' "$*" >&2
  exit 1
}

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=../signing/verify-release.sh
. "$here/../signing/verify-release.sh"
# shellcheck source=../../agent/installer/release-targets.sh
. "$here/../../agent/installer/release-targets.sh"
targets="$(advisor_release_targets)" || die 'nada foi publicado'

[[ "${ADVISOR_RELEASE:-0}" == 1 ]] ||
  die 'publicação exige ADVISOR_RELEASE=1 (só o responsável pela release ou o CI); nada foi publicado'

dist="${1:?uso: publish-github.sh <dist>}"
[[ -d "$dist" ]] || die "$dist não é um diretório"
dist="$(cd "$dist" && pwd)"

version="${VERSION:?informe VERSION (semver)}"
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$ ]] ||
  die "VERSION inválida: $version (semver; sem +metadados, que o nome da tag não carrega bem)"

repo="${ADVISOR_RELEASE_REPO:?informe ADVISOR_RELEASE_REPO (<dono>/<repo> do repositório de releases)}"
if ! [[ "$repo" =~ ^[A-Za-z0-9][A-Za-z0-9-]{0,38}/[A-Za-z0-9._-]{1,100}$ ]] || [[ "$repo" == */. || "$repo" == */.. ]]; then
  die "ADVISOR_RELEASE_REPO inválido: $repo"
fi

fpr="${ADVISOR_GPG_KEY_FPR:-}"
fpr="${fpr// /}"
[[ "$fpr" =~ ^[0-9A-Fa-f]{40}$ ]] ||
  die 'informe ADVISOR_GPG_KEY_FPR: o fingerprint da chave de release (40 hex), o mesmo publicado fora do servidor de download'

# --- o que está no dist ----------------------------------------------------------------------
[[ ! -e "$dist/DEV-UNSIGNED.txt" ]] ||
  die "$dist é um build de desenvolvimento (DEV-UNSIGNED.txt, sem assinatura): nunca é publicado"
if [[ -n "$(find "$dist" -mindepth 1 -not -type f -print -quit)" ]]; then
  die "$dist tem subdiretórios ou links: os assets do release precisam ser arquivos planos"
fi
grep -q "^ADVISOR_RELEASE_SIGNING='required'" "$dist/install.sh" 2>/dev/null ||
  die 'install.sh do dist não está em modo required (build de desenvolvimento ou dist incompleto)'

mapfile -t binaries < <(advisor_release_binaries "$targets")
assets=("${binaries[@]}" RELEASE SHA256SUMS SHA256SUMS.asc release-key.gpg.b64)
for f in "${assets[@]}"; do
  [[ -f "$dist/$f" ]] || die "faltando no dist: $f"
done
advisor_release_check_dist "$targets" "$dist" || die "dist não confere com ADVISOR_RELEASE_TARGETS=$targets; nada foi publicado"

# A URL gravada nos instaladores precisa ser a deste repositório.
url="https://github.com/$repo/releases"
grep -qxF "DEFAULT_DOWNLOAD_URL=\"$url\"" "$dist/install.sh" ||
  die "install.sh foi gerado para outra URL de download (esperado $url): refaça o build com ADVISOR_RELEASE_REPO=$repo"
if [[ "$targets" != linux ]]; then
  tr -d '\r' <"$dist/install.ps1" | grep -xF "\$DefaultDownloadUrl = '$url'" >/dev/null ||
    die "install.ps1 foi gerado para outra URL de download (esperado $url)"
  # O modo do install.ps1 é o desta release; em teste, o SHA-256 gravado nele é o do .exe que sai.
  ps1_mode=required
  if [[ "$targets" == windows-teste ]]; then
    ps1_mode=teste
    tr -d '\r' <"$dist/install.ps1" |
      grep -F "\$AdvisorExeSha256 = '$(advisor_sha256 "$dist/advisor-agent_windows_amd64.exe")'" >/dev/null ||
      die 'install.ps1 não tem gravado o SHA-256 do .exe deste dist'
  fi
  tr -d '\r' <"$dist/install.ps1" | grep -F "\$AdvisorReleaseSigning = '$ps1_mode'" >/dev/null ||
    die "install.ps1 não está em modo $ps1_mode (ADVISOR_RELEASE_TARGETS=$targets)"
fi

# Assinatura e checksums: o mesmo código que roda dentro do install.sh, com o fingerprint
# informado por quem publica (e não o que veio no dist).
key_b64="$(tr -d '\r\n' <"$dist/release-key.gpg.b64")"
advisor_verify_release required "$key_b64" "$fpr" "$dist" "${binaries[@]}" RELEASE ||
  die 'verificação da assinatura ou dos checksums falhou; nada foi publicado'
# A versão assinada (RELEASE) e a embutida no install.sh são as desta tag (P-31, requisito 3).
[[ "$(advisor_release_file_version "$dist/RELEASE")" == "$version" ]] ||
  die "RELEASE do dist não é da versão $version: refaça o build com VERSION=$version; nada foi publicado"
grep -qxF "ADVISOR_RELEASE_VERSION='$version'" "$dist/install.sh" ||
  die "install.sh do dist não foi gerado para a versão $version; nada foi publicado"

# --- publicação ------------------------------------------------------------------------------
tag="v$version"
notes_os=""
[[ "$targets" == linux ]] && notes_os=" Só Linux: o Windows ainda não foi publicado."
[[ "$targets" == windows-teste ]] && notes_os=" Windows: versão de teste, sem certificado de assinatura de código."
args=(release create "$tag" --repo "$repo" --title "Agente $version"
  --notes "Agente do AI Database Advisor $version.$notes_os Confira o SHA256SUMS.asc com a chave de fingerprint $fpr (publicado fora deste repositório).")
if [[ "$version" == *-* ]]; then args+=(--prerelease --latest=false); else args+=(--latest); fi
for f in "${assets[@]}"; do args+=("$dist/$f"); done

if [[ "${ADVISOR_PUBLISH_DRY_RUN:-0}" == 1 ]]; then
  printf 'ensaio (ADVISOR_PUBLISH_DRY_RUN=1), nada publicado:\ngh'
  printf ' %q' "${args[@]}"
  printf '\n'
  exit 0
fi

command -v gh >/dev/null || die 'gh (GitHub CLI) não encontrado'
gh auth status >/dev/null 2>&1 || die 'gh sem login: gh auth login (conta com 2FA)'
if gh release view "$tag" --repo "$repo" >/dev/null 2>&1; then
  die "o release $tag já existe em $repo: versões publicadas não são substituídas (publique uma versão nova)"
fi
gh "${args[@]}"
echo "publicado: https://github.com/$repo/releases/tag/$tag" >&2
