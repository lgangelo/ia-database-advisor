#!/usr/bin/env bash
# Assinatura ADV1-HMAC-SHA256 (DECISIONS T-31) em bash + openssl, para o vm-test.sh falar com o
# Agent Gateway como o agente Go faria. Conferida contra packages/contracts/fixtures/agent/hmac.
#
#   agent_signature <segredo-base64url> <MÉTODO> <alvo> <timestamp> <nonce> <arquivo-do-corpo>
#
# O corpo vai por arquivo (bytes exatos; vazio = /dev/null). Saída: assinatura em base64url.

b64url_to_hex() {
  local s="${1//-/+}"
  s="${s//_//}"
  while (( ${#s} % 4 )); do s+='='; done
  printf '%s' "$s" | openssl base64 -d -A | od -An -v -tx1 | tr -d ' \n'
}

agent_signature() {
  local secret="$1" method="$2" target="$3" ts="$4" nonce="$5" body="$6" hash canon
  hash="$(openssl dgst -sha256 -r <"$body" | cut -d' ' -f1)"
  canon="$(printf 'ADV1-HMAC-SHA256\n%s\n%s\n%s\n%s\n%s' "${method^^}" "$target" "$ts" "$nonce" "$hash")"
  printf '%s' "$canon" | openssl dgst -sha256 -mac HMAC -macopt "hexkey:$(b64url_to_hex "$secret")" -binary |
    openssl base64 -A | tr '+/' '-_' | tr -d '='
}

# Execução direta: confere os vetores do contrato (bash scripts/vm/agent-sign.sh --self-test).
if [[ "${BASH_SOURCE[0]}" == "$0" && "${1:-}" == "--self-test" ]]; then
  set -euo pipefail
  root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
  node -e '
    const v = require(process.argv[1]);
    for (const c of v.vectors) console.log([v.secret, c.method, c.target, c.timestamp, c.nonce, c.bodyBase64, c.signature].join("|"));
  ' "$root/packages/contracts/fixtures/agent/hmac/v1-vectors.json" |
    while IFS="|" read -r secret method target ts nonce body64 expected; do
      tmp="$(mktemp)"; printf '%s' "$body64" | openssl base64 -d -A >"$tmp"
      got="$(agent_signature "$secret" "$method" "$target" "$ts" "$nonce" "$tmp")"; rm -f "$tmp"
      [[ "$got" == "$expected" ]] || { echo "vetor $method $target: esperado $expected, obtido $got"; exit 1; }
    done
  echo "assinatura bash confere com os vetores do contrato"
fi
