#!/usr/bin/env bash
# Verificação de assinatura e checksum dos artefatos do agente, do lado do instalador Linux
# (P-26, ADR-0006). Este arquivo é a FONTE ÚNICA da verificação: o sign-release.sh o embute no
# install.sh publicado (no lugar da linha `# @advisor-verify-release@`) e o usa para conferir o
# próprio resultado, então o instalador e o build verificam exatamente do mesmo jeito.
#
#   advisor_verify_release <modo> <chave-base64> <fingerprint> <diretório> <arquivo>...
#
#   modo          required  → assinatura OpenPGP do SHA256SUMS obrigatória (FALHA FECHADO);
#                 dev       → MODO DE DESENVOLVIMENTO: assinatura NÃO verificada, aviso visível;
#                             o checksum continua obrigatório. Só vale com
#                             ADVISOR_ALLOW_DEV_SIGNING=1 no ambiente; sem ela, FALHA.
#   chave-base64  keyring OpenPGP binário (gpg --export) em base64, embutido no instalador.
#   fingerprint   fingerprint (40 hex) da chave primária de release, fixado no instalador.
#   diretório     onde estão SHA256SUMS, SHA256SUMS.asc e os arquivos baixados.
#
# Saída: 0 se tudo confere; diferente de 0 com a mensagem em pt-BR no stderr. Não usa rede.
# Depende só de coreutils (base64, sha256sum ou shasum) e de gpgv (ou gpg), presentes por padrão
# em Debian/Ubuntu e RHEL/Rocky.

advisor_verify_die() {
  printf 'ERRO na verificação de integridade: %s\n' "$*" >&2
  return 1
}

advisor_sha256() { # imprime o SHA-256 (hex minúsculo) do arquivo
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum -- "$1" | cut -d' ' -f1
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 -- "$1" | cut -d' ' -f1
  else
    openssl dgst -sha256 -r -- "$1" | cut -d' ' -f1
  fi
}

advisor_dev_banner() {
  {
    echo '################################################################################'
    echo '#  MODO DE DESENVOLVIMENTO: a assinatura dos arquivos NÃO foi verificada.        #'
    echo '#  Use só na VM de testes. Em clientes a verificação é obrigatória.              #'
    echo '################################################################################'
  } >&2
}

advisor_verify_release() {
  local mode="$1" key_b64="$2" fpr="$3" dir="$4"
  shift 4 || { advisor_verify_die 'uso: advisor_verify_release <modo> <chave> <fingerprint> <dir> <arquivo>...'; return 1; }
  [[ $# -gt 0 ]] || { advisor_verify_die 'nenhum arquivo para verificar'; return 1; }
  local sums="$dir/SHA256SUMS"

  case "$mode" in
    required) ;;
    dev)
      # O modo dev exige a trava explícita também na instalação: um pacote de desenvolvimento
      # que escape da VM de testes não instala em cliente.
      [[ "${ADVISOR_ALLOW_DEV_SIGNING:-}" == 1 ]] || {
        advisor_verify_die 'pacote de desenvolvimento (sem assinatura): só instala com ADVISOR_ALLOW_DEV_SIGNING=1, na VM de testes; nada foi instalado'
        return 1
      }
      advisor_dev_banner
      ;;
    *) advisor_verify_die "modo de assinatura desconhecido: '$mode' (use required ou dev)"; return 1 ;;
  esac

  [[ -f "$sums" ]] || { advisor_verify_die "lista de checksums ausente: $sums"; return 1; }

  if [[ "$mode" == required ]]; then
    fpr="$(printf '%s' "$fpr" | tr -d ' ' | tr '[:lower:]' '[:upper:]')"
    [[ -n "$key_b64" && "$fpr" =~ ^[0-9A-F]{40}$ ]] || {
      advisor_verify_die 'este instalador não tem a chave pública de release configurada; nada foi instalado'
      return 1
    }
    [[ -f "$sums.asc" ]] || { advisor_verify_die "assinatura ausente: $sums.asc"; return 1; }

    local gpgv_cmd=()
    if command -v gpgv >/dev/null 2>&1; then
      gpgv_cmd=(gpgv)
    elif command -v gpg >/dev/null 2>&1; then
      gpgv_cmd=(gpg --batch --no-default-keyring --no-auto-key-retrieve --verify)
    else
      advisor_verify_die 'gpgv não encontrado; instale "gnupg2" (RHEL/Rocky) ou "gpgv" (Debian/Ubuntu)'
      return 1
    fi

    local tmp rc=0 status
    tmp="$(mktemp -d)" || { advisor_verify_die 'não foi possível criar diretório temporário'; return 1; }
    if ! printf '%s' "$key_b64" | base64 -d >"$tmp/release.gpg" 2>/dev/null || [[ ! -s "$tmp/release.gpg" ]]; then
      rm -rf "$tmp"
      advisor_verify_die 'chave pública de release embutida está corrompida'
      return 1
    fi
    # --keyring com caminho explícito; nenhum chaveiro do sistema ou do usuário é consultado.
    status="$("${gpgv_cmd[@]}" --status-fd 1 --keyring "$tmp/release.gpg" "$sums.asc" "$sums" 2>"$tmp/err")" || rc=$?
    if [[ $rc -ne 0 ]] || ! printf '%s\n' "$status" | grep -q '^\[GNUPG:\] GOODSIG '; then
      sed 's/^/  gpgv: /' "$tmp/err" >&2
      rm -rf "$tmp"
      advisor_verify_die 'assinatura do SHA256SUMS inválida ou de outra chave; nada foi instalado'
      return 1
    fi
    rm -rf "$tmp"
    # VALIDSIG <fpr-da-subchave> ... <fpr-da-primária>: uma das duas tem de ser a fixada.
    if ! printf '%s\n' "$status" | awk -v f="$fpr" '
        $1 == "[GNUPG:]" && $2 == "VALIDSIG" && (toupper($3) == f || toupper($NF) == f) { ok = 1 }
        END { exit ok ? 0 : 1 }'; then
      advisor_verify_die "SHA256SUMS assinado por chave diferente da fixada ($fpr)"
      return 1
    fi
  fi

  local f name expected actual
  for f in "$@"; do
    name="${f##*/}"
    [[ -f "$dir/$name" ]] || { advisor_verify_die "arquivo ausente: $dir/$name"; return 1; }
    # Linha exata "<hash>  <nome>" (ou "<hash> *<nome>"); nome com caracteres de regex não casa por engano.
    expected="$(awk -v n="$name" '($2 == n || $2 == "*" n) && length($1) == 64 { print tolower($1); exit }' "$sums")"
    [[ -n "$expected" ]] || { advisor_verify_die "$name não consta do SHA256SUMS"; return 1; }
    actual="$(advisor_sha256 "$dir/$name")"
    [[ "$actual" == "$expected" ]] || {
      advisor_verify_die "checksum de $name não confere (esperado $expected, obtido $actual)"
      return 1
    }
  done

  if [[ "$mode" == required ]]; then
    echo "assinatura e checksums conferidos (chave $fpr)" >&2
  else
    echo 'checksums conferidos; assinatura NÃO verificada (modo de desenvolvimento)' >&2
  fi
}

# @fim-embutivel@ — o sign-release.sh embute no install.sh só o que vem ANTES desta linha.

# Execução direta (testes e verificação manual):
#   bash scripts/signing/verify-release.sh <modo> <arquivo-da-chave-base64|-> <fingerprint> <dir> <arquivo>...
if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
  set -uo pipefail
  [[ $# -ge 5 ]] || {
    echo 'uso: verify-release.sh <required|dev> <arquivo-chave-base64|-> <fingerprint|-> <dir> <arquivo>...' >&2
    exit 2
  }
  mode="$1" keyfile="$2" fpr="$3"
  shift 3
  key=''
  [[ "$keyfile" == - ]] || key="$(tr -d '\r\n' <"$keyfile")"
  [[ "$fpr" != - ]] || fpr=''
  advisor_verify_release "$mode" "$key" "$fpr" "$@"
fi
