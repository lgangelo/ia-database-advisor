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

# tc_ci_passed — 0 se o CI do GitHub (ci.yml: "pnpm verify", agente, assinatura e integração) passou neste exato
# commit, por push na main. Espera até 8 min se ainda estiver rodando. Na dúvida (sem rede, commit não
# enviado, CI vermelho), sai com 1 e a etapa roda aqui. Só lê a API pública; não envia nada.
tc_ci_passed() {
  local sha url json i
  [[ "${TC_ENABLED:-1}" == 1 ]] || return 1
  sha="$(git rev-parse HEAD)" || return 1
  url="$(git remote get-url origin 2>/dev/null)"
  [[ "$url" =~ ^(https://|git@)github\.com[:/]([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)$ ]] || return 1
  url="${TC_API:-https://api.github.com}/repos/${BASH_REMATCH[2]%.git}/actions/workflows/ci.yml/runs"
  for ((i = 0; i < 48; i++)); do
    json="$(curl -fsS --max-time 10 "$url?head_sha=$sha&branch=main&event=push&per_page=1" 2>/dev/null)" || return 1
    [[ "$json" == *"\"head_sha\": \"$sha\""* ]] || return 1
    [[ "$json" =~ \"conclusion\":\ \"success\" ]] && return 0
    [[ "$json" =~ \"conclusion\":\ null ]] || return 1
    sleep "${TC_CI_POLL_SEC:-10}"
  done
  return 1
}
