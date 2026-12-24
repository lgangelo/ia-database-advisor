# shellcheck shell=bash
# Etapas já aprovadas do vm-test.sh (biblioteca: carregada com ".", não roda sozinha).
#
# Uma etapa isolada só é reaproveitada se já PASSOU com exatamente as mesmas entradas: o conteúdo
# commitado dos arquivos de que ela depende, o código da própria etapa e as versões das imagens.
# Falha invalida o registro anterior. O registro vale 7 dias, porque algumas imagens de terceiros usam
# tag móvel (2017-latest, 26ai Free) e o PostgreSQL da VM também é atualizado.
# Só entram etapas que não dependem do que está no ar. Subida da stack, migrations e fluxos ponta a
# ponta rodam sempre: eles conferem o deploy desta rodada.
TC_DIR="${VM_TEST_STATE:-${XDG_STATE_HOME:-$HOME/.local/state}/advisor-vm-test}"
TC_MAX_AGE_SEC=$((7 * 24 * 3600))
TC_REUSED=0

# tc_key "<função e auxiliares>" <caminhos...> — "." é o repositório inteiro. Fora dele, documentação
# (.md) não conta. Sai com erro, sem chave, se algum caminho ou função não existir.
tc_key() {
  local fns="$1" p files code
  shift
  for p in "$@"; do
    [[ "$p" == . ]] || git cat-file -e "HEAD:$p" 2>/dev/null || return 1
  done
  if [[ "$1" == . ]]; then
    files="$(git ls-tree -r --full-tree HEAD)" || return 1
  else
    files="$(git ls-tree -r --full-tree HEAD -- "$@")" || return 1
    files="$(grep -v '\.md$' <<<"$files")"
  fi
  [[ -n "$files" ]] || return 1
  # shellcheck disable=SC2086 # lista de nomes de função
  code="$(declare -f $fns)" || return 1
  printf '%s\n' v1 "$code" "${GO_IMAGE:-} ${NODE_IMAGE:-} ${ORA_IMAGE:-} ${PNPM_VERSION:-}" "$files" |
    sha256sum | cut -d' ' -f1
}

# tc_passed <função> <chave> — 0 se a etapa já passou com esta chave; imprime "<commit> <idade em s>".
tc_passed() {
  local key commit when age
  [[ "${TC_ENABLED:-1}" == 1 && -n "$2" && -f "$TC_DIR/$1" ]] || return 1
  read -r key commit when <"$TC_DIR/$1" || return 1
  [[ "$key" == "$2" && "$when" =~ ^[0-9]+$ ]] || return 1
  age=$(($(date +%s) - when))
  ((age >= 0 && age < TC_MAX_AGE_SEC)) || return 1
  echo "$commit $age"
}

# tc_record <função> <chave> <0 = passou> — só o que passou vale; o resto fica marcado como "falhou".
tc_record() {
  mkdir -p "$TC_DIR" || return 0
  if [[ "$3" == 0 && -n "$2" ]]; then
    echo "$2 $(git rev-parse --short HEAD) $(date +%s)" >"$TC_DIR/$1"
  else
    echo falhou >"$TC_DIR/$1"
  fi
}
