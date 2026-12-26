# Sistemas de uma release do agente (ADVISOR_RELEASE_TARGETS). Incluído (source) por
# build-release.sh, scripts/signing/sign-release.sh e scripts/release/publish-github.sh.
#
#   all   (padrão) Linux e Windows. Falha fechado: faltando um artefato Windows, layout e
#         publicação recusam; artefato Windows só é assinado com Authenticode (P-25).
#   linux release só Linux, enquanto não há certificado Authenticode. O build não gera .exe nem
#         install.ps1, e assinatura, layout e publicação recusam qualquer artefato Windows: nada
#         do Windows sai sem assinatura. A assinatura OpenPGP continua obrigatória.
#   windows-teste  Linux e Windows, com o Windows SEM certificado Authenticode (D-24): versão de
#         teste. O SHA-256 do .exe vai gravado no install.ps1, e os dois constam do SHA256SUMS
#         assinado com OpenPGP. O instalador e o app avisam que é teste.

# advisor_release_targets: imprime all, linux ou windows-teste; recusa outro valor.
advisor_release_targets() {
  local t="${ADVISOR_RELEASE_TARGETS:-all}"
  case "$t" in
    all | linux | windows-teste) printf '%s' "$t" ;;
    *)
      printf 'ADVISOR_RELEASE_TARGETS inválido: %s (use all, linux ou windows-teste)\n' "$t" >&2
      return 1
      ;;
  esac
}

# advisor_release_binaries <targets>: binários do agente na release.
advisor_release_binaries() {
  printf '%s\n' advisor-agent_linux_amd64 advisor-agent_linux_arm64
  if [[ "$1" != linux ]]; then printf '%s\n' advisor-agent_windows_amd64.exe; fi
}

# advisor_release_installers <targets>: instaladores servidos pela plataforma.
advisor_release_installers() {
  printf '%s\n' install.sh
  if [[ "$1" != linux ]]; then printf '%s\n' install.ps1; fi
}

# advisor_release_no_windows <dist>: falha se houver artefato Windows (release só Linux).
advisor_release_no_windows() {
  local f
  for f in "$1"/*; do
    case "${f,,}" in
      *.exe | *.ps1 | *.dll | *.msi)
        printf 'release só Linux (ADVISOR_RELEASE_TARGETS=linux) com artefato Windows: %s; o Windows só sai assinado com Authenticode (P-25)\n' "${f##*/}" >&2
        return 1
        ;;
    esac
  done
}

# advisor_release_check_dist <targets> <dist>: o dist tem os binários e instaladores dos sistemas
# pedidos, o RELEASE (versão, P-31) e, numa release só Linux, nenhum artefato Windows.
advisor_release_check_dist() {
  local targets="$1" dist="$2" f
  for f in $(advisor_release_binaries "$targets") $(advisor_release_installers "$targets") RELEASE; do
    [[ -f "$dist/$f" ]] || {
      printf 'faltando no dist (ADVISOR_RELEASE_TARGETS=%s): %s\n' "$targets" "$f" >&2
      return 1
    }
  done
  if [[ "$targets" == linux ]]; then advisor_release_no_windows "$dist"; fi
}
