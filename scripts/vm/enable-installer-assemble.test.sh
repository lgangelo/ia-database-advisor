#!/usr/bin/env bash
# Usado por enable-installer.test.mjs: release com Windows de teste, chave descartável e go falso, depois o
# assemble do enable-installer.sh; imprime IGUAL se o install.sh e o install.ps1 remontados forem idênticos aos assinados.
set -euo pipefail
ROOT="$1"; cd "$ROOT"
tmp="$(mktemp -d)"
trap 'gpgconf --kill gpg-agent >/dev/null 2>&1 || true; rm -rf -- "${tmp:?}" "${GNUPGHOME:?}"' EXIT
export GNUPGHOME; GNUPGHOME="$(mktemp -d)"
gpg --batch --pinentry-mode loopback --passphrase '' --quick-gen-key 'Teste <t@exemplo.test>' ed25519 sign 1d 2>/dev/null
fpr="$(gpg --batch --with-colons --list-secret-keys | awk -F: '$1 == "fpr" { print $10; exit }')"
mkdir "$tmp/bin"
# PE32+ mínimo, sem seções: o sign-release.sh confere a estrutura do .exe (artifact-check.mjs).
export FAKE_EXE="$tmp/fake.exe"
node -e '
  const b = Buffer.alloc(1024);
  b.writeUInt16LE(0x5a4d, 0); b.writeUInt32LE(0x40, 0x3c); b.writeUInt32LE(0x4550, 0x40);
  b.writeUInt16LE(0x8664, 0x44); b.writeUInt16LE(240, 0x54); b.writeUInt16LE(0x20b, 0x58); b.writeUInt32LE(16, 0xc4);
  process.stdout.write(b);' >"$FAKE_EXE"
printf '%s\n' '#!/usr/bin/env bash' 'while [[ $# -gt 0 ]]; do [[ $1 == -o ]] && { cat "$FAKE_EXE" >"$2"; shift; }; shift; done' >"$tmp/bin/go"
chmod +x "$tmp/bin/go"
PATH="$tmp/bin:$PATH" VERSION=0.2.0 ADVISOR_RELEASE_REPO=lgangelo/agent-advisor-releases ADVISOR_RELEASE_TARGETS=windows-teste \
  bash agent/installer/build-release.sh build "$tmp/dist" 2>/dev/null
ADVISOR_GPG_KEY_FPR="$fpr" ADVISOR_RELEASE_TARGETS=windows-teste bash scripts/signing/sign-release.sh "$tmp/dist" 2>/dev/null
# Só as funções do enable-installer.sh; "git show <commit>:<arquivo>" lê a árvore de trabalho.
eval "$(sed -n -e '/^assemble() {/,/^}/p' -e '/^assemble_ps1() {/,/^}/p' scripts/vm/enable-installer.sh)"
# Como no repositório: o git guarda os .ps1 com LF.
git() { if [[ "$3" == show ]]; then tr -d '\r' <"$ROOT/${4#*:}"; else command git "$@"; fi; }
RELEASES=https://github.com/lgangelo/agent-advisor-releases/releases FPR="$fpr" TMP="$tmp" VERSION=0.2.0
assemble WORKTREE "$tmp/dist/release-key.gpg.b64" >"$tmp/montado.sh"
cmp "$tmp/montado.sh" "$tmp/dist/install.sh"
cp "$tmp/dist/SHA256SUMS" "$tmp/SHA256SUMS"
assemble_ps1 WORKTREE >"$tmp/montado.ps1"
cmp "$tmp/montado.ps1" "$tmp/dist/install.ps1" && echo IGUAL
