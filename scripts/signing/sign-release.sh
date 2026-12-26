#!/usr/bin/env bash
# Assina e verifica os artefatos de uma versão do agente (P-25, P-26, ADR-0006).
#
#   bash scripts/signing/sign-release.sh <diretório-dist>
#
# O diretório tem os artefatos já compilados (ex.: advisor-agent_linux_amd64,
# advisor-agent_windows_amd64.exe, install.sh, install.ps1). Tudo é feito no lugar.
#
# Variáveis (nada de segredo vai para o repositório; tudo chega pelo ambiente do CI):
#
#   ADVISOR_SIGNING_MODE              required (padrão) | dev
#       required: sem configuração de assinatura, FALHA. Nada sai sem assinatura.
#       dev:      MODO DE DESENVOLVIMENTO explícito, para a VM de testes. Não assina nada, grava
#                 DEV-UNSIGNED.txt no dist e gera instaladores que avisam em letras grandes, só
#                 instalam de file://, localhost ou *.localhost e exigem a mesma trava abaixo.
#   ADVISOR_ALLOW_DEV_SIGNING         1 = permite o modo dev (sem ela, dev é erro). Os instaladores
#                                     de um build dev também só rodam com ela no ambiente.
#   ADVISOR_RELEASE                   1 = publicação de versão; recusa o modo dev.
#
#   Windows (Authenticode, P-25) — o provedor é plugável (certificado OV em HSM de nuvem da CA,
#   Azure Key Vault, token USB num runner próprio…). O comando recebe o caminho do arquivo como
#   último argumento; use um script wrapper se precisar de aspas.
#   ADVISOR_AUTHENTICODE_SIGN_CMD     assina no lugar um .exe ou .ps1 (com carimbo de tempo RFC 3161)
#   ADVISOR_AUTHENTICODE_VERIFY_CMD   verificação completa (cadeia, carimbo, identidade)
#   ADVISOR_AUTHENTICODE_PUBLISHER    Subject exato do certificado (ex.: "CN=Empresa Ltda, O=Empresa Ltda, L=…, S=…, C=BR");
#                                     fixado no install.ps1, que recusa qualquer outro editor
#                                     (e certificado sem EKU de assinatura de código)
#   ADVISOR_AUTHENTICODE_THUMBPRINT   opcional: thumbprint SHA-1 (40 hex) do certificado, fixado
#   ADVISOR_AUTHENTICODE_ISSUER       opcional: Issuer exato da AC emissora, fixado
#
#   Linux (OpenPGP, P-26)
#   ADVISOR_GPG_KEY_FPR               fingerprint (40 hex) da chave primária de release (a que vai
#                                     fixada no install.sh). A primária só certifica, fora do CI
#                                     (D-16); o GNUPGHOME do CI tem só a subchave de assinatura.
#   ADVISOR_GPG_SIGNING_SUBKEY        opcional: fingerprint (40 hex) da subchave que assina; tem de
#                                     pertencer a ADVISOR_GPG_KEY_FPR. Sem ela, o gpg escolhe a
#                                     subchave de assinatura válida mais recente dessa chave.
#
#   ADVISOR_REQUIRE_VERSION_INFO      1 = falha se o .exe não tiver recurso de versão (VERSIONINFO)
#
#   ADVISOR_RELEASE_TARGETS           all (padrão) | linux | windows-teste (agent/installer/release-targets.sh).
#                                     linux: recusa qualquer artefato Windows no dist, antes de
#                                     tocar em arquivos (release só Linux sem certificado, P-25).
#                                     windows-teste: o Windows sai SEM Authenticode, como versão de
#                                     teste (D-24): o SHA-256 do .exe vai gravado no install.ps1.
#                                     A assinatura OpenPGP continua obrigatória nos três.
#
# Entrada obrigatória: RELEASE ("version=<semver>", do build-release.sh), com a mesma versão
# embutida nos instaladores (P-31, requisito 3); ele entra no SHA256SUMS assinado.
#
# Saída no dist: SHA256SUMS (+ .asc), install.sh.asc, release-key.gpg.b64 (chave pública
# embutida no install.sh), artefatos Windows assinados. O resultado é conferido com o MESMO código
# de verificação que vai dentro do install.sh (verify-release.sh) antes de terminar.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=verify-release.sh
. "$HERE/verify-release.sh"
# shellcheck source=../../agent/installer/release-targets.sh
. "$HERE/../../agent/installer/release-targets.sh"

die() { printf 'sign-release: ERRO: %s\n' "$*" >&2; exit 1; }
log() { printf 'sign-release: %s\n' "$*" >&2; }

[[ $# -eq 1 ]] || die 'uso: sign-release.sh <diretório-dist>'
DIST="$(cd "$1" && pwd)" || die "diretório inexistente: $1"
MODE="${ADVISOR_SIGNING_MODE:-required}"
TARGETS="$(advisor_release_targets)" || die "ADVISOR_RELEASE_TARGETS inválido"

case "$MODE" in
  required) ;;
  dev)
    # Trava explícita: sem ela, pedir dev é erro (nunca cai em dev por engano de ambiente).
    [[ "${ADVISOR_ALLOW_DEV_SIGNING:-}" == 1 ]] || die 'ADVISOR_SIGNING_MODE=dev exige ADVISOR_ALLOW_DEV_SIGNING=1 (só na VM de testes)'
    [[ "${ADVISOR_RELEASE:-0}" != 1 ]] || die 'ADVISOR_RELEASE=1 com ADVISOR_SIGNING_MODE=dev: versão publicada nunca sai sem assinatura'
    advisor_dev_banner
    ;;
  *) die "ADVISOR_SIGNING_MODE desconhecido: '$MODE' (use required ou dev)" ;;
esac

shopt -s nullglob
if [[ "$TARGETS" == linux ]]; then
  advisor_release_no_windows "$DIST" || die "release só Linux: tire os artefatos Windows do dist (nada foi alterado)"
  [[ -f "$DIST/install.sh" ]] || die "release só Linux sem install.sh"
fi
# Versão (P-31, requisito 3): o RELEASE do build entra no SHA256SUMS assinado, e os instaladores
# precisam ter embutida a MESMA versão (é a mínima que eles aceitam). Antes de tocar em arquivos.
RELEASE_VERSION="$(advisor_release_file_version "$DIST/RELEASE")" ||
  die "RELEASE ausente ou inválido no dist (uma linha version=<semver>, gravada pelo build-release.sh); nada foi alterado"
if [[ -f "$DIST/install.sh" ]] && ! grep -qxF "ADVISOR_RELEASE_VERSION='$RELEASE_VERSION'" "$DIST/install.sh"; then
  die "install.sh não tem embutida a versão do RELEASE ($RELEASE_VERSION): refaça o build; nada foi alterado"
fi
# Sem -q: com pipefail, o grep que sai na primeira linha achada derruba o tr (SIGPIPE) e a
# versão certa pareceria ausente, às vezes.
if [[ -f "$DIST/install.ps1" ]] && ! tr -d '\r' <"$DIST/install.ps1" | grep -xF "\$AdvisorReleaseVersion = '$RELEASE_VERSION'" >/dev/null; then
  die "install.ps1 não tem embutida a versão do RELEASE ($RELEASE_VERSION): refaça o build; nada foi alterado"
fi
cd "$DIST"
# Arquivos de assinatura/listas de uma execução anterior não entram de novo.
rm -f SHA256SUMS SHA256SUMS.asc install.sh.asc release-key.gpg.b64 DEV-UNSIGNED.txt

ARTIFACTS=()
for f in *; do [[ -f "$f" ]] && ARTIFACTS+=("$f"); done
[[ ${#ARTIFACTS[@]} -gt 0 ]] || die "nenhum artefato em $DIST"

WINDOWS=()
for f in "${ARTIFACTS[@]}"; do
  case "${f,,}" in
    *.exe | *.ps1 | *.dll) WINDOWS+=("$f") ;;
    *.msi | *.deb | *.rpm)
      # Pacotes chegam com o E09-21; assinar .rpm (rpmsign) e o repositório APT ainda não existe aqui.
      [[ "$MODE" == dev ]] || die "$f: assinatura de pacotes .msi/.deb/.rpm ainda não implementada (E09-21)"
      ;;
  esac
done

# --- 1. Configuração exigida (falha antes de tocar em qualquer arquivo) ---------------------
if [[ "$MODE" == required ]]; then
  FPR="$(printf '%s' "${ADVISOR_GPG_KEY_FPR:-}" | tr -d ' ' | tr '[:lower:]' '[:upper:]')"
  [[ "$FPR" =~ ^[0-9A-F]{40}$ ]] || die 'ADVISOR_GPG_KEY_FPR ausente ou inválido (40 dígitos hex)'
  command -v gpg >/dev/null || die 'gpg não encontrado'
  if [[ "$TARGETS" == windows-teste ]]; then
    [[ -f advisor-agent_windows_amd64.exe && -f install.ps1 ]] || die 'windows-teste sem advisor-agent_windows_amd64.exe ou install.ps1'
    [[ -z "${ADVISOR_AUTHENTICODE_SIGN_CMD:-}" ]] || die 'há assinador Authenticode configurado: use ADVISOR_RELEASE_TARGETS=all, não windows-teste'
  elif [[ ${#WINDOWS[@]} -gt 0 ]]; then
    [[ -n "${ADVISOR_AUTHENTICODE_SIGN_CMD:-}" ]] || die 'ADVISOR_AUTHENTICODE_SIGN_CMD ausente: há artefatos Windows e o certificado Authenticode não está configurado (P-25)'
    [[ -n "${ADVISOR_AUTHENTICODE_VERIFY_CMD:-}" ]] || die 'ADVISOR_AUTHENTICODE_VERIFY_CMD ausente: assinatura Windows sem verificação completa não é aceita'
    [[ -n "${ADVISOR_AUTHENTICODE_PUBLISHER:-}" ]] || die 'ADVISOR_AUTHENTICODE_PUBLISHER ausente: o install.ps1 precisa do editor fixado'
    [[ "$ADVISOR_AUTHENTICODE_PUBLISHER" != *"'"* ]] || die 'ADVISOR_AUTHENTICODE_PUBLISHER não pode conter aspas simples'
    THUMBPRINT="$(printf '%s' "${ADVISOR_AUTHENTICODE_THUMBPRINT:-}" | tr -d ' ' | tr '[:lower:]' '[:upper:]')"
    [[ -z "$THUMBPRINT" || "$THUMBPRINT" =~ ^[0-9A-F]{40}$ ]] || die 'ADVISOR_AUTHENTICODE_THUMBPRINT inválido (40 dígitos hex)'
    [[ "${ADVISOR_AUTHENTICODE_ISSUER:-}" != *"'"* ]] || die 'ADVISOR_AUTHENTICODE_ISSUER não pode conter aspas simples'
  fi
  KEY_B64="$(gpg --batch --export "$FPR" | base64 | tr -d '\n')"
  [[ -n "$KEY_B64" ]] || die "chave pública $FPR não encontrada no GNUPGHOME"
  # Sem "!" no fingerprint da primária: ela só certifica, e "FPR!" obrigaria o gpg a usá-la.
  SIGNER="$FPR"
  SUBKEY="$(printf '%s' "${ADVISOR_GPG_SIGNING_SUBKEY:-}" | tr -d ' ' | tr '[:lower:]' '[:upper:]')"
  if [[ -n "$SUBKEY" ]]; then
    [[ "$SUBKEY" =~ ^[0-9A-F]{40}$ ]] || die 'ADVISOR_GPG_SIGNING_SUBKEY inválido (40 dígitos hex)'
    gpg --batch --with-colons --list-keys "$FPR" |
      awk -F: -v k="$SUBKEY" '$1 == "fpr" && $10 == k { f = 1 } END { exit !f }' ||
      die "ADVISOR_GPG_SIGNING_SUBKEY $SUBKEY não é subchave de $FPR"
    SIGNER="$SUBKEY!"
  fi
else
  FPR=''
  KEY_B64=''
fi

# --- 2. Verificação embutida nos instaladores (antes de assinar e de calcular hashes) --------
# Contrato com o install.sh / install.ps1 (E09-19, E09-20): linhas com os marcadores abaixo são
# substituídas; a linha "# @advisor-verify-release@" vira o código de verificação.
embed() { # embed <instalador> <biblioteca> <linhas-de-constantes…>
  local target="$1" lib="$2" tmp
  shift 2
  grep -q '@advisor-verify-release@' "$target" || {
    [[ "$MODE" == dev ]] && { log "AVISO: $target sem o marcador @advisor-verify-release@; não verifica nada"; return 0; }
    die "$target não tem o marcador '# @advisor-verify-release@': o instalador não verificaria a assinatura"
  }
  tmp="$(mktemp)"
  awk -v lib="$lib" '
    BEGIN {
      while ((getline line < lib) > 0) { if (line ~ /@fim-embutivel@/) break; code = code line "\n" }
      for (i = 1; i < ARGC; i++) { split(ARGV[i], kv, "\t"); repl[kv[1]] = kv[2]; ARGV[i] = "" }
      ARGV[1] = "-"; ARGC = 2
    }
    /^[[:space:]]*# @advisor-verify-release@[[:space:]]*$/ { printf "%s", code; next }
    {
      for (m in repl) if (index($0, "# " m) > 0) { print repl[m] "  # " m; seen[m] = 1; next }
      print
    }
    END { for (m in repl) if (!(m in seen)) { print "marcador ausente: " m > "/dev/stderr"; exit 3 } }
  ' "$@" <"$target" >"$tmp" || { rm -f "$tmp"; die "$target: marcadores de configuração da verificação ausentes"; }
  # Preserva o modo do arquivo (install.sh executável).
  cat "$tmp" >"$target"
  rm -f "$tmp"
}

TAB=$'\t'
if [[ -f install.sh ]]; then
  embed install.sh "$HERE/verify-release.sh" \
    "@advisor-signing-mode@${TAB}ADVISOR_RELEASE_SIGNING='$MODE'" \
    "@advisor-release-key@${TAB}ADVISOR_RELEASE_KEY_B64='$KEY_B64'" \
    "@advisor-release-fpr@${TAB}ADVISOR_RELEASE_FPR='$FPR'"
fi
if [[ -f install.ps1 ]]; then
  # Versão de teste (D-24): o install.ps1 só aceita este .exe. Nada altera o .exe depois daqui.
  PS1_MODE="$MODE" EXE_SHA=''
  if [[ "$MODE" == required && "$TARGETS" == windows-teste ]]; then
    PS1_MODE=teste
    EXE_SHA="$(advisor_sha256 advisor-agent_windows_amd64.exe)"
  fi
  embed install.ps1 "$HERE/verify-release.ps1" \
    "@advisor-signing-mode@${TAB}\$AdvisorReleaseSigning = '$PS1_MODE'" \
    "@advisor-exe-sha256@${TAB}\$AdvisorExeSha256 = '$EXE_SHA'" \
    "@advisor-authenticode-publisher@${TAB}\$AdvisorPublisher = '${ADVISOR_AUTHENTICODE_PUBLISHER:-}'" \
    "@advisor-authenticode-thumbprint@${TAB}\$AdvisorPublisherThumbprint = '${THUMBPRINT:-}'" \
    "@advisor-authenticode-issuer@${TAB}\$AdvisorPublisherIssuer = '${ADVISOR_AUTHENTICODE_ISSUER:-}'"
fi

# --- 3. Authenticode (Windows) -------------------------------------------------------------
CHECK_ARGS=()
[[ "${ADVISOR_REQUIRE_VERSION_INFO:-0}" == 1 ]] && CHECK_ARGS+=(--require-version-info)
if [[ ${#WINDOWS[@]} -gt 0 ]]; then
  if [[ "$MODE" == required && "$TARGETS" != windows-teste ]]; then
    read -r -a SIGN_CMD <<<"$ADVISOR_AUTHENTICODE_SIGN_CMD"
    read -r -a VERIFY_CMD <<<"$ADVISOR_AUTHENTICODE_VERIFY_CMD"
    for f in "${WINDOWS[@]}"; do
      log "Authenticode: assinando $f"
      "${SIGN_CMD[@]}" "$DIST/$f" || die "falha ao assinar $f"
    done
    node "$HERE/artifact-check.mjs" --require-signature "${CHECK_ARGS[@]}" "${WINDOWS[@]}" || die 'artefato Windows sem assinatura ou empacotado'
    for f in "${WINDOWS[@]}"; do
      "${VERIFY_CMD[@]}" "$DIST/$f" || die "verificação Authenticode falhou: $f"
    done
  else
    node "$HERE/artifact-check.mjs" "${CHECK_ARGS[@]}" "${WINDOWS[@]}" || die 'artefato Windows inválido ou empacotado'
  fi
fi

# --- 4. Checksums e assinatura OpenPGP ------------------------------------------------------
for f in "${ARTIFACTS[@]}"; do
  printf '%s  %s\n' "$(advisor_sha256 "$f")" "$f"
done | LC_ALL=C sort -k2 >SHA256SUMS

if [[ "$MODE" == required ]]; then
  gpg --batch --yes --local-user "$SIGNER" --armor --detach-sign --output SHA256SUMS.asc SHA256SUMS
  if [[ -f install.sh ]]; then
    # Para quem baixa o install.sh antes de rodar (ambientes restritos): gpg --verify install.sh.asc install.sh
    gpg --batch --yes --local-user "$SIGNER" --armor --detach-sign --output install.sh.asc install.sh
  fi
  printf '%s\n' "$KEY_B64" >release-key.gpg.b64
else
  cat >DEV-UNSIGNED.txt <<'EOF'
BUILD DE DESENVOLVIMENTO — NADA AQUI ESTÁ ASSINADO.
Gerado com ADVISOR_SIGNING_MODE=dev para a VM de testes. Não distribua a clientes.
EOF
fi

# --- 5. Autoverificação com o mesmo código do instalador -------------------------------------
advisor_verify_release "$MODE" "$KEY_B64" "$FPR" "$DIST" "${ARTIFACTS[@]}" || die 'o resultado não passou na verificação do instalador'
if [[ "$MODE" == required && -f install.sh ]]; then
  KR="$(mktemp)"
  printf '%s' "$KEY_B64" | base64 -d >"$KR"
  gpgv --keyring "$KR" install.sh.asc install.sh 2>/dev/null || { rm -f "$KR"; die 'install.sh.asc não confere'; }
  rm -f "$KR"
fi

if [[ "$MODE" == required ]]; then
  [[ "$TARGETS" != windows-teste ]] || log 'AVISO: Windows SEM Authenticode (versão de teste, D-24)'
  log "pronto: versão $RELEASE_VERSION, ${#ARTIFACTS[@]} artefato(s) assinados e verificados (OpenPGP $FPR)"
else
  log "pronto (MODO DE DESENVOLVIMENTO): ${#ARTIFACTS[@]} artefato(s) SEM assinatura"
fi
