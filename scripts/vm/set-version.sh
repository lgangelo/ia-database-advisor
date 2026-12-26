#!/usr/bin/env bash
# Grava no .env a versão da plataforma e a imprime: número do package.json e commit (0.1.0+3ee4da4).
# O app mostra o número no rodapé do menu, e o commit ao passar o mouse.
# Uso: bash scripts/vm/set-version.sh <arquivo .env>
set -euo pipefail
root="$(dirname "${BASH_SOURCE[0]}")/../.."
number="$(sed -n 's/^  "version": "\([0-9]*\.[0-9]*\.[0-9]*\)",$/\1/p' "$root/package.json")"
[[ -n "$number" ]] || { echo "ERRO: package.json sem versão no formato 0.1.0" >&2; exit 1; }
version="$number+$(git -C "$root" log -1 --format=%h)"
sed -i -e '/^ADVISOR_VERSION=/d' -e '$a\' "$1" # o segundo -e garante a quebra de linha no fim
echo "ADVISOR_VERSION=$version" >>"$1"
echo "$version"
