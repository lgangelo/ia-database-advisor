#!/usr/bin/env bash
# Liga na plataforma da VM o instalador da última versão publicada do agente (D-15): Linux e, se a versão tiver, Windows de teste (D-24).
# Uso, como root, na raiz do repositório (nada para baixar ou copiar à mão):
#   bash scripts/vm/enable-installer.sh
#   bash scripts/vm/enable-installer.sh --check   # só confere, não muda nada
#
# O install.sh (e o install.ps1) não fica no GitHub Releases (D-15: script e binários em servidores diferentes). Aqui ele é
# remontado a partir deste repositório, como no build da release, e só é aceito se o SHA-256 for o que
# está no SHA256SUMS da versão, assinado pela chave de release. Depois vai para
# /srv/advisor/agent-installer, a opção é ligada no .env e só a api é recriada. Se ela não subir, desliga.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
KEY="$ROOT/docs/signing/advisor-release-key.asc"
FPR=38F367793516B15AAF863674AA7BEA30770DAE9E # primária (D-21); troque junto com a chave
RELEASES=https://github.com/lgangelo/agent-advisor-releases/releases
DEST="${ADVISOR_INSTALLER_DEST:-/srv/advisor/agent-installer}"
ENV_FILE="$ROOT/infrastructure/docker/.env"
COMPOSE=(docker compose -f "$ROOT/infrastructure/docker/compose.dev.yml" --env-file "$ENV_FILE")

die() { echo "ERRO: $*" >&2; exit 1; }

# verify_signature <arquivo> <assinatura>: assinatura válida, de uma subchave da primária fixada.
verify_signature() {
  local home status
  home="$(mktemp -d)"
  chmod 700 "$home"
  GNUPGHOME="$home" gpg --batch --quiet --import "$KEY" 2>/dev/null || die "não consegui ler $KEY"
  status="$(GNUPGHOME="$home" gpg --batch --status-fd 1 --verify "$2" "$1" 2>/dev/null)" || status=""
  GNUPGHOME="$home" gpgconf --kill all >/dev/null 2>&1 || true
  rm -rf -- "${home:?}"
  # O último campo de VALIDSIG é o fingerprint da primária.
  awk -v f="$FPR" '$2 == "VALIDSIG" && $NF == f { ok = 1 } END { exit !ok }' <<<"$status"
}

# assemble <commit> <arquivo com a chave em base64>: o install.sh da release feita daquele commit, igual
# ao que build-release.sh (URL e versão) e sign-release.sh (verificação embutida) geram. A versão vem do
# RELEASE publicado (P-31, requisito 3); versões anteriores a ele (0.1.0) não têm RELEASE nem o marcador.
assemble() {
  local key_b64
  key_b64="$(tr -d '\r\n' <"$2")"
  git -C "$ROOT" show "$1:scripts/signing/verify-release.sh" >"$TMP/lib.sh" 2>/dev/null || return 1
  git -C "$ROOT" show "$1:agent/installer/install.sh" 2>/dev/null |
    sed -e "s|__ADVISOR_DOWNLOAD_URL__|$RELEASES|" -e "s|__ADVISOR_RELEASE_VERSION__|${VERSION:-__ADVISOR_RELEASE_VERSION__}|" |
    awk -v lib="$TMP/lib.sh" -v key="$key_b64" -v fpr="$FPR" '
      BEGIN { while ((getline line < lib) > 0) { if (line ~ /@fim-embutivel@/) break; code = code line "\n" } }
      /^[[:space:]]*# @advisor-verify-release@[[:space:]]*$/ { printf "%s", code; next }
      index($0, "# @advisor-signing-mode@") { print "ADVISOR_RELEASE_SIGNING=\047required\047  # @advisor-signing-mode@"; next }
      index($0, "# @advisor-release-key@") { print "ADVISOR_RELEASE_KEY_B64=\047" key "\047  # @advisor-release-key@"; next }
      index($0, "# @advisor-release-fpr@") { print "ADVISOR_RELEASE_FPR=\047" fpr "\047  # @advisor-release-fpr@"; next }
      { print }'
}

# assemble_ps1 <commit>: o mesmo para o install.ps1 de uma versão de teste (windows-teste). Os .ps1 saem do
# checkout com CRLF (.gitattributes); as linhas de constantes que o sign-release.sh troca saem com LF.
assemble_ps1() {
  local exe
  exe="$(awk '$2 == "advisor-agent_windows_amd64.exe" { print $1 }' "$TMP/SHA256SUMS")"
  git -C "$ROOT" show "$1:scripts/signing/verify-release.ps1" 2>/dev/null | sed 's/$/\r/' >"$TMP/lib.ps1" || return 1
  git -C "$ROOT" show "$1:agent/installer/install.ps1" 2>/dev/null |
    sed -e "s|__ADVISOR_DOWNLOAD_URL__|$RELEASES|" -e "s|__ADVISOR_RELEASE_VERSION__|$VERSION|" -e 's/$/\r/' |
    awk -v lib="$TMP/lib.ps1" -v exe="$exe" '
      function konst(nome, valor, marca) { print "$" nome " = \047" valor "\047  # " marca }
      BEGIN { while ((getline line < lib) > 0) { if (line ~ /@fim-embutivel@/) break; code = code line "\n" } }
      /^[[:space:]]*# @advisor-verify-release@[[:space:]]*$/ { printf "%s", code; next }
      index($0, "# @advisor-signing-mode@") { konst("AdvisorReleaseSigning", "teste", "@advisor-signing-mode@"); next }
      index($0, "# @advisor-exe-sha256@") { konst("AdvisorExeSha256", exe, "@advisor-exe-sha256@"); next }
      index($0, "# @advisor-authenticode-publisher@") { konst("AdvisorPublisher", "", "@advisor-authenticode-publisher@"); next }
      index($0, "# @advisor-authenticode-thumbprint@") { konst("AdvisorPublisherThumbprint", "", "@advisor-authenticode-thumbprint@"); next }
      index($0, "# @advisor-authenticode-issuer@") { konst("AdvisorPublisherIssuer", "", "@advisor-authenticode-issuer@"); next }
      { print }'
}

# find_signed <arquivo> <função> <fontes…>: acha o commit cujo resultado é o arquivo assinado (a main
# pode ter andado depois da release) e deixa o arquivo em $TMP.
find_signed() {
  local file="$1" fn="$2" want commit; shift 2
  want="$(awk -v f="$file" '$2 == f { print $1 }' "$TMP/SHA256SUMS")"
  [[ "$want" =~ ^[0-9a-f]{64}$ ]] || die "o SHA256SUMS da versão não traz o $file"
  while read -r commit; do
    "$fn" "$commit" "$TMP/release-key.gpg.b64" >"$TMP/$file" || continue
    if [[ "$(sha256sum "$TMP/$file" | cut -d' ' -f1)" == "$want" ]]; then
      echo "$file idêntico ao assinado (código de ${commit:0:7})."
      return 0
    fi
  done < <(git -C "$ROOT" log -30 --format=%H -- "$@")
  die "nenhum commit recente gera o $file assinado: rode git pull e tente de novo"
}

set_env() { # set_env <NOME> <valor>
  sed -i -e "/^$1=/d" -e '$a\' "$ENV_FILE" # o segundo -e garante a quebra de linha no fim
  echo "$1=$2" >>"$ENV_FILE"
}

CHECK=0
if [[ "${1:-}" == --check ]]; then CHECK=1; shift; fi
[[ $# -eq 0 ]] || die "uso: bash scripts/vm/enable-installer.sh [--check]"
for c in gpg curl git sha256sum; do command -v "$c" >/dev/null || die "$c não encontrado"; done

TMP="$(mktemp -d)"
trap 'rm -rf -- "${TMP:?}"' EXIT
for f in SHA256SUMS SHA256SUMS.asc release-key.gpg.b64; do
  curl -fsSL --proto '=https' --proto-redir '=https' -o "$TMP/$f" "$RELEASES/latest/download/$f" ||
    die "não consegui baixar $f de $RELEASES (há versão publicada?)"
done
verify_signature "$TMP/SHA256SUMS" "$TMP/SHA256SUMS.asc" ||
  die "a assinatura da versão publicada não confere com a chave de release"
# RELEASE (versão assinada), quando a versão publicada tiver: confere pelo SHA256SUMS já verificado.
VERSION=""
if awk '$2 == "RELEASE" { f = 1 } END { exit !f }' "$TMP/SHA256SUMS"; then
  curl -fsSL --proto '=https' --proto-redir '=https' -o "$TMP/RELEASE" "$RELEASES/latest/download/RELEASE" ||
    die "não consegui baixar RELEASE de $RELEASES"
  [[ "$(sha256sum "$TMP/RELEASE" | cut -d' ' -f1)" == "$(awk '$2 == "RELEASE" { print $1 }' "$TMP/SHA256SUMS")" ]] ||
    die "o RELEASE baixado não confere com o SHA256SUMS assinado"
  VERSION="$(sed -n 's/^version=\([0-9A-Za-z.+-]*\)$/\1/p' "$TMP/RELEASE")"
  [[ -n "$VERSION" ]] || die "RELEASE em formato inválido"
  echo "Versão publicada: $VERSION."
fi
echo "Assinatura da versão publicada confere (chave $FPR)."
find_signed install.sh assemble agent/installer/install.sh scripts/signing/verify-release.sh
TARGETS=linux
if awk '$2 == "install.ps1" { f = 1 } END { exit !f }' "$TMP/SHA256SUMS"; then
  find_signed install.ps1 assemble_ps1 agent/installer/install.ps1 scripts/signing/verify-release.ps1
  TARGETS=windows-teste
fi
[[ $CHECK -eq 0 ]] || exit 0

[[ $(id -u) -eq 0 ]] || die "rode como root"
[[ -f "$ENV_FILE" ]] || die "falta $ENV_FILE"
install -d -m 0755 "$DEST"
install -m 0644 "$TMP/install.sh" "$DEST/install.sh"
if [[ "$TARGETS" != linux ]]; then install -m 0644 "$TMP/install.ps1" "$DEST/install.ps1"; fi

# Quem chama (o vm-test.sh) pode ter exportado o .env antigo, e no compose o ambiente vence o arquivo.
unset AGENT_INSTALLER_HOST_DIR AGENT_INSTALLER_TARGETS AGENT_INSTALLER_AVAILABLE
set_env AGENT_INSTALLER_HOST_DIR "$DEST"
set_env AGENT_INSTALLER_TARGETS "$TARGETS"
set_env AGENT_INSTALLER_AVAILABLE true
echo "Recriando a api..."
if ! "${COMPOSE[@]}" up -d --no-deps --wait --wait-timeout 180 api; then
  "${COMPOSE[@]}" logs --tail 20 api || true
  set_env AGENT_INSTALLER_AVAILABLE false
  "${COMPOSE[@]}" up -d --no-deps --wait --wait-timeout 180 api || true
  die "a api não subiu com o instalador ligado; desliguei de novo. O motivo está no log acima"
fi

APP_URL="$(sed -n 's/^APP_PUBLIC_URL=//p' "$ENV_FILE" | tail -1)"
APP_URL="${APP_URL:-http://app.localhost}"
# O Traefik leva alguns segundos para enxergar o contêiner recriado; até lá responde 404.
served=0
for _ in {1..30}; do
  if curl -fsSL --max-time 10 "$APP_URL/agent/install.sh" -o "$TMP/servido.sh" 2>/dev/null &&
    cmp -s "$TMP/servido.sh" "$DEST/install.sh"; then served=1; break; fi
  sleep 2
done
[[ $served -eq 1 ]] || die "a api subiu, mas $APP_URL/agent/install.sh não entrega o arquivo esperado"
echo "Pronto: $APP_URL/agent/install.sh está no ar."
if [[ "$TARGETS" != linux ]]; then
  curl -fsSL --max-time 10 "$APP_URL/agent/install.ps1" -o "$TMP/servido.ps1" && cmp -s "$TMP/servido.ps1" "$DEST/install.ps1" ||
    die "$APP_URL/agent/install.ps1 não entrega o arquivo esperado"
  echo "Pronto: $APP_URL/agent/install.ps1 está no ar (Windows, versão de teste sem certificado)."
fi
echo "Agora gere um comando NOVO no app (cada um vale 15 min) e cole aqui no servidor."
