#!/usr/bin/env bash
# Mostra os últimos e-mails "enviados" no ambiente de testes e os links deles (confirmação de
# cadastro, convite, redefinição de senha). Enquanto o provedor de e-mail não é escolhido (P-08),
# o worker grava cada mensagem num arquivo (outbox) em vez de entregar: este script lê esse outbox.
#
# Uso (na raiz do repositório, na VM):
#   bash scripts/vm/email-links.sh                       # últimos 5 e-mails
#   bash scripts/vm/email-links.sh voce@exemplo.com      # últimos 5 para esse endereço
#   bash scripts/vm/email-links.sh voce@exemplo.com 1    # só o mais recente
#
# Os links são de uso único e expiram (confirmação 24 h, convite 7 dias, senha 1 h).
set -euo pipefail
cd "$(dirname "$0")/../.."

COMPOSE=(docker compose -f infrastructure/docker/compose.dev.yml --env-file infrastructure/docker/.env)
FILTER="${1:-}"
LIMIT="${2:-5}"
[[ "$LIMIT" =~ ^[0-9]+$ ]] || { echo "o segundo argumento deve ser um número" >&2; exit 2; }

# O node do próprio contêiner do worker lê o JSON; nenhum dado sai da VM.
"${COMPOSE[@]}" exec -T -e FILTER="$FILTER" -e LIMIT="$LIMIT" worker node -e '
const fs = require("node:fs");
const dir = "/var/lib/advisor/email-outbox";
const filter = (process.env.FILTER || "").trim().toLowerCase();
const limit = Number(process.env.LIMIT) || 5;
let files = [];
try { files = fs.readdirSync(dir).filter((f) => f.endsWith(".json")).sort().reverse(); } catch {}
const out = [];
for (const f of files) {
  if (out.length >= limit) break;
  const m = JSON.parse(fs.readFileSync(`${dir}/${f}`, "utf8"));
  if (filter && String(m.to).toLowerCase() !== filter) continue;
  const body = `${m.text || ""} ${m.html || ""}`;
  const links = [...new Set(body.match(/https?:\/\/[^\s"<>]+token=[A-Za-z0-9_-]+/g) || [])];
  out.push({ m, links });
}
if (!out.length) {
  console.log(filter ? `nenhum e-mail para ${filter} no outbox` : "outbox vazio");
  process.exit(0);
}
for (const { m, links } of out) {
  console.log(`${m.sentAt}  para: ${m.to}`);
  console.log(`  assunto: ${m.subject}`);
  for (const l of links) console.log(`  link:    ${l}`);
  console.log("");
}
'
