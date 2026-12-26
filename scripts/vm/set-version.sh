#!/usr/bin/env bash
# Grava no .env a versão do código (data e commit), que o app mostra no rodapé do menu, e a imprime.
# Uso: bash scripts/vm/set-version.sh <arquivo .env>
set -euo pipefail
version="$(git -C "$(dirname "${BASH_SOURCE[0]}")" log -1 --date=format:%Y.%m.%d --format=%cd-%h)"
sed -i -e '/^ADVISOR_VERSION=/d' -e '$a\' "$1" # o segundo -e garante a quebra de linha no fim
echo "ADVISOR_VERSION=$version" >>"$1"
echo "$version"
