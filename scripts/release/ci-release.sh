#!/usr/bin/env bash
# Passos do workflow de release do agente (.github/workflows/release-agent.yml, E09-16).
# Ficam aqui, e não no YAML, para rodarem nos testes (scripts/release-workflow.test.mjs).
#
#   versao                     VERSION é semver publicável
#   ambiente                   stdin = JSON do Environment (API do GitHub): exige revisor
#                              obrigatório e branch de deploy restrita
#   selar <dir>                grava <dir>/BUILD-SHA256SUMS dos arquivos de <dir>/dist e imprime o
#                              SHA-256 dessa lista (viaja como output do job, fora do artefato)
#   conferir <dir> <sha256>    a lista é a do job de build e o dist é exatamente o que ela descreve
#   conferir-binarios <dir>    depois da assinatura: os binários continuam os mesmos do build
#   importar-chave             ADVISOR_GPG_SUBKEY no GNUPGHOME temporário; recusa a mestra
#   limpar-chave               apaga o GNUPGHOME temporário
#
# Nunca imprime segredo e nunca abre diálogo (gpg sempre com --batch e loopback).
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=../signing/verify-release.sh
. "$here/../signing/verify-release.sh"

die() {
  printf 'ci-release: ERRO: %s\n' "$*" >&2
  exit 1
}

listar() { # <dir>: "sha256  dist/arquivo" de cada arquivo, em ordem fixa
  local f
  [[ -d "$1/dist" ]] || die "$1/dist não existe"
  [[ -z "$(find "$1/dist" -mindepth 1 -not -type f -print -quit)" ]] ||
    die 'o dist tem subdiretórios ou links'
  for f in "$1"/dist/*; do
    [[ -f "$f" ]] || die 'o dist está vazio'
    [[ "${f##*/}" =~ ^[A-Za-z0-9._-]+$ ]] || die 'nome de arquivo inesperado no dist'
    printf '%s  dist/%s\n' "$(advisor_sha256 "$f")" "${f##*/}"
  done | LC_ALL=C sort -k2
}

limpar_chave() {
  # Só apaga a pasta criada por importar-chave, nunca um chaveiro de usuário.
  [[ -n "${GNUPGHOME:-}" && -f "$GNUPGHOME/.advisor-ci" ]] || return 0
  gpgconf --kill gpg-agent >/dev/null 2>&1 || true
  rm -rf -- "$GNUPGHOME"
}

importar_chave() {
  local fpr="${ADVISOR_GPG_KEY_FPR:-}" sub="${ADVISOR_GPG_SIGNING_SUBKEY:-}" lista resumo
  [[ -n "${ADVISOR_GPG_SUBKEY:-}" ]] || die 'segredo ADVISOR_GPG_SUBKEY ausente no Environment release'
  [[ -n "${ADVISOR_GPG_SUBKEY_PASSPHRASE:-}" ]] ||
    die 'segredo ADVISOR_GPG_SUBKEY_PASSPHRASE ausente no Environment release'
  [[ "$fpr" =~ ^[0-9A-F]{40}$ ]] ||
    die 'variável ADVISOR_GPG_KEY_FPR ausente ou inválida (40 caracteres 0-9 e A-F, maiúsculos, sem espaços)'
  [[ -z "$sub" || "$sub" =~ ^[0-9A-F]{40}$ ]] ||
    die 'variável ADVISOR_GPG_SIGNING_SUBKEY inválida (40 caracteres 0-9 e A-F, maiúsculos, sem espaços)'
  [[ -n "${GNUPGHOME:-}" ]] || die 'GNUPGHOME não definido'
  [[ ! -e "$GNUPGHOME" ]] || die "GNUPGHOME já existe: a chave só entra numa pasta nova"

  umask 077
  mkdir -- "$GNUPGHOME"
  : >"$GNUPGHOME/.advisor-ci"
  trap limpar_chave EXIT # qualquer falha daqui em diante apaga a pasta
  printf '%s\n' "$ADVISOR_GPG_SUBKEY_PASSPHRASE" >"$GNUPGHOME/senha"
  printf 'pinentry-mode loopback\npassphrase-file %s\n' "$GNUPGHOME/senha" >"$GNUPGHOME/gpg.conf"
  printf '%s\n' "$ADVISOR_GPG_SUBKEY" | gpg --batch --quiet --import 2>/dev/null ||
    die 'ADVISOR_GPG_SUBKEY não pôde ser importado: cole o ci-subchave.asc inteiro, com as linhas BEGIN e END'

  lista="$(gpg --batch --with-colons --fingerprint --fingerprint --list-secret-keys 2>/dev/null)" ||
    die 'o arquivo importado não tem chave secreta'
  # "sec" = mestra; campo 15 "#" = segredo ausente. "ssb" = subchave; campo 2 = validade.
  resumo="$(awk -F: '
    $1 == "sec" { mestras++; if ($15 != "#") mestra_presente = 1; alvo = "sec" }
    $1 == "ssb" {
      alvo = ""
      if ($15 != "#") { subs++; validade = $2; usos = $12; expira = $7; alvo = "ssb" }
    }
    $1 == "fpr" && alvo == "sec" { fpr = $10; alvo = "" }
    $1 == "fpr" && alvo == "ssb" { sub_fpr = $10; alvo = "" }
    END {
      print mestras + 0, mestra_presente + 0, subs + 0, fpr ? fpr : "-", sub_fpr ? sub_fpr : "-", \
        validade ? validade : "-", usos ? usos : "-", expira ? expira : 0
    }' <<<"$lista")"
  local mestras presente subs tem_fpr tem_sub validade usos expira
  read -r mestras presente subs tem_fpr tem_sub validade usos expira <<<"$resumo"

  [[ "$presente" == 0 ]] ||
    die 'a chave MESTRA veio junto em ADVISOR_GPG_SUBKEY. Apague o segredo agora: ele devia ter só a subchave (docs/signing/chave-openpgp.md §4). Trate a mestra como exposta (§8)'
  [[ "$mestras" == 1 ]] || die "esperada uma chave em ADVISOR_GPG_SUBKEY, vieram $mestras"
  [[ "$tem_fpr" == "$fpr" ]] || die "a chave importada ($tem_fpr) não é a de ADVISOR_GPG_KEY_FPR ($fpr)"
  [[ "$subs" == 1 ]] || die "esperada uma subchave secreta em ADVISOR_GPG_SUBKEY, vieram $subs"
  [[ -z "$sub" || "$sub" == "$tem_sub" ]] ||
    die "a subchave importada ($tem_sub) não é a de ADVISOR_GPG_SIGNING_SUBKEY ($sub)"
  [[ "$validade" != [redi] ]] || die 'a subchave está expirada, revogada ou desativada (rotação: §7 do roteiro)'
  [[ "$usos" == *s* ]] || die 'a subchave não é de assinatura'
  if [[ "$expira" != 0 ]] && ((expira - $(date +%s) < 30 * 86400)); then
    echo '::warning::a subchave de assinatura expira em menos de 30 dias: faça a rotação (docs/signing/chave-openpgp.md §7)'
  fi

  # Prova que a senha abre a subchave antes de tocar no dist.
  gpg --batch --quiet --local-user "$tem_sub!" --armor --detach-sign --output "$GNUPGHOME/teste.asc" \
    "$GNUPGHOME/.advisor-ci" 2>/dev/null ||
    die 'a subchave não assina: confira ADVISOR_GPG_SUBKEY_PASSPHRASE (senha da subchave do CI, não a da mestra)'
  rm -f -- "$GNUPGHOME/teste.asc"
  trap - EXIT
  echo "subchave $tem_sub importada; mestra $fpr ausente (sec#), como deve ser"
}

cmd="${1:-}"
[[ $# -eq 0 ]] || shift
case "$cmd" in
  versao)
    [[ "${VERSION:-}" =~ ^(0|[1-9][0-9]{0,5})\.(0|[1-9][0-9]{0,5})\.(0|[1-9][0-9]{0,5})(-[0-9A-Za-z][0-9A-Za-z.-]{0,40})?$ ]] ||
      die 'versão inválida: use semver sem "v" e sem "+", por exemplo 0.1.0 ou 0.2.0-rc.1'
    ;;
  ambiente)
    node -e '
      const e = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
      const falha = (m) => { console.error("ci-release: ERRO: " + m); process.exit(1); };
      const revisores = (e.protection_rules ?? [])
        .filter((r) => r.type === "required_reviewers")
        .flatMap((r) => r.reviewers ?? []);
      if (e.name !== "release") falha("resposta não é do Environment release");
      if (revisores.length === 0) falha("Environment release sem revisor obrigatório (Required reviewers)");
      if (!e.deployment_branch_policy) falha("Environment release aceita qualquer branch: restrinja à main");
    '
    ;;
  selar)
    dir="${1:?informe o diretório}"
    listar "$dir" >"$dir/BUILD-SHA256SUMS"
    advisor_sha256 "$dir/BUILD-SHA256SUMS"
    ;;
  conferir)
    dir="${1:?informe o diretório}" esperado="${2:-}"
    [[ "$esperado" =~ ^[0-9a-f]{64}$ ]] || die 'SHA-256 da lista do build ausente'
    [[ -f "$dir/BUILD-SHA256SUMS" ]] || die 'BUILD-SHA256SUMS ausente no artefato'
    [[ "$(advisor_sha256 "$dir/BUILD-SHA256SUMS")" == "$esperado" ]] ||
      die 'a lista de hashes não é a que o job de build gerou'
    atual="$(listar "$dir")"
    [[ "$atual" == "$(cat "$dir/BUILD-SHA256SUMS")" ]] ||
      die 'o dist é diferente do que o job de build testou'
    ;;
  conferir-binarios)
    dir="${1:?informe o diretório}" n=0
    while read -r hash arquivo; do
      # Sem Authenticode (windows-teste), o .exe também sai igual ao do build.
      [[ "$arquivo" == dist/advisor-agent_linux_* ||
        ("${ADVISOR_RELEASE_TARGETS:-}" == windows-teste && "$arquivo" == dist/advisor-agent_windows_*) ]] || continue
      [[ -f "$dir/$arquivo" && "$(advisor_sha256 "$dir/$arquivo")" == "$hash" ]] ||
        die "$arquivo mudou depois do build"
      grep -qxF "$hash  ${arquivo#dist/}" "$dir/dist/SHA256SUMS" ||
        die "$arquivo não está no SHA256SUMS assinado com o hash do build"
      n=$((n + 1))
    done <"$dir/BUILD-SHA256SUMS"
    ((n > 0)) || die 'nenhum binário Linux na lista do build'
    ;;
  importar-chave) importar_chave ;;
  limpar-chave) limpar_chave ;;
  *) die 'uso: ci-release.sh versao | ambiente | selar | conferir | conferir-binarios | importar-chave | limpar-chave' ;;
esac
