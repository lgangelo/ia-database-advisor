#!/usr/bin/env bash
# Usado por enable-installer.test.mjs: release só Linux com chave descartável e go falso, depois o
# assemble do enable-installer.sh; imprime IGUAL se o install.sh remontado for idêntico ao assinado.
set -euo pipefail
ROOT="$1"; cd "$ROOT"
tmp="$(mktemp -d)"
trap 'gpgconf --kill gpg-agent >/dev/null 2>&1 || true; rm -rf -- "${tmp:?}" "${GNUPGHOME:?}"' EXIT
export GNUPGHOME; GNUPGHOME="$(mktemp -d)"
gpg --batch --pinentry-mode loopback --passphrase '' --quick-gen-key 'Teste <t@exemplo.test>' ed25519 sign 1d 2>/dev/null
fpr="$(gpg --batch --with-colons --list-secret-keys | awk -F: '$1 == "fpr" { print $10; exit }')"
mkdir "$tmp/bin"
printf '%s\n' '#!/usr/bin/env bash' 'while [[ $# -gt 0 ]]; do [[ $1 == -o ]] && { echo bin >"$2"; shift; }; shift; done' >"$tmp/bin/go"
chmod +x "$tmp/bin/go"
PATH="$tmp/bin:$PATH" VERSION=0.2.0 ADVISOR_RELEASE_REPO=lgangelo/agent-advisor-releases ADVISOR_RELEASE_TARGETS=linux \
  bash agent/installer/build-release.sh build "$tmp/dist" 2>/dev/null
ADVISOR_GPG_KEY_FPR="$fpr" ADVISOR_RELEASE_TARGETS=linux bash scripts/signing/sign-release.sh "$tmp/dist" 2>/dev/null
# Só as funções do enable-installer.sh; "git show <commit>:<arquivo>" lê a árvore de trabalho.
eval "$(sed -n '/^assemble() {/,/^}/p' scripts/vm/enable-installer.sh)"
git() { if [[ "$3" == show ]]; then cat "$ROOT/${4#*:}"; else command git "$@"; fi; }
RELEASES=https://github.com/lgangelo/agent-advisor-releases/releases FPR="$fpr" TMP="$tmp" VERSION=0.2.0
assemble WORKTREE "$tmp/dist/release-key.gpg.b64" >"$tmp/montado.sh"
cmp "$tmp/montado.sh" "$tmp/dist/install.sh" && echo IGUAL
