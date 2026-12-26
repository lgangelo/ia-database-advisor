#!/usr/bin/env bash
# Liga os alertas por Telegram na plataforma da VM: pede o token do bot, confere com o Telegram e grava.
# Uso, como root, na raiz do repositório:
#   bash scripts/vm/enable-telegram.sh          # pede o token sem mostrar na tela
#   bash scripts/vm/enable-telegram.sh --off    # desliga e apaga o token do .env
#
# O token é segredo: não aceita por argumento (ficaria no histórico), não aparece na tela nem na lista de
# processos e fica só no .env, legível só pelo dono. Se os serviços não subirem, o .env volta ao que era.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
ENV_FILE="${ADVISOR_ENV_FILE:-$ROOT/infrastructure/docker/.env}"
COMPOSE=(docker compose -f "$ROOT/infrastructure/docker/compose.dev.yml" --env-file "$ENV_FILE")

die() { echo "ERRO: $*" >&2; exit 1; }
set_env() { # set_env <NOME> <valor>; valor vazio só apaga
  sed -i -e "/^$1=/d" -e '$a\' "$ENV_FILE" # o segundo -e garante a quebra de linha no fim
  if [[ -n "$2" ]]; then echo "$1=$2" >>"$ENV_FILE"; fi
}

OFF=0
if [[ "${1:-}" == --off ]]; then OFF=1; shift; fi
[[ $# -eq 0 ]] || die "uso: bash scripts/vm/enable-telegram.sh [--off] (o token é pedido depois, nunca no comando)"
[[ -w "$ENV_FILE" ]] || die "não consigo escrever em $ENV_FILE: rode como root, na raiz do repositório"

TOKEN="" BOT=""
if [[ $OFF -eq 0 ]]; then
  echo "No Telegram, abra uma conversa com @BotFather, envie /newbot e siga as perguntas."
  echo "No fim ele mostra o token do bot. Cole aqui (não aparece na tela) e tecle Enter:"
  read -rs TOKEN
  TOKEN="${TOKEN//[[:space:]]/}"
  [[ "$TOKEN" =~ ^[0-9]+:[A-Za-z0-9_-]{30,}$ ]] || die "isso não parece um token do BotFather (formato 123456:ABC...)"
  # Endereço pela entrada padrão: na linha de comando o token apareceria na lista de processos.
  reply="$(printf 'url = "https://api.telegram.org/bot%s/getMe"\n' "$TOKEN" |
    curl -sS --proto '=https' --max-time 20 -K - 2>/dev/null)" ||
    die "não consegui falar com api.telegram.org: confira a saída HTTPS deste servidor"
  [[ "$reply" == *'"ok":true'* ]] || die "o Telegram recusou o token: confira com o @BotFather"
  BOT="$(sed -n 's/.*"username":"\([A-Za-z0-9_]*\)".*/\1/p' <<<"$reply")"
  [[ -n "$BOT" ]] || die "o Telegram não informou o nome do bot"
  echo "Token confere: bot @$BOT."
fi

BACKUP="$(mktemp)" # criado já com permissão só do dono
trap 'rm -f -- "$BACKUP"' EXIT
cat "$ENV_FILE" >"$BACKUP"
set_env TELEGRAM_BOT_USERNAME "$BOT"
set_env TELEGRAM_BOT_TOKEN "$TOKEN"
chmod 600 "$ENV_FILE"
# No compose, variável exportada por quem chama venceria o arquivo.
unset TELEGRAM_BOT_USERNAME TELEGRAM_BOT_TOKEN
echo "Reiniciando a api e o worker..."
if ! "${COMPOSE[@]}" up -d --no-deps --wait --wait-timeout 180 api worker; then
  "${COMPOSE[@]}" logs --tail 20 api worker || true
  cat "$BACKUP" >"$ENV_FILE"
  "${COMPOSE[@]}" up -d --no-deps --wait --wait-timeout 180 api worker || true
  die "os serviços não subiram; voltei à configuração anterior. O motivo está no log acima"
fi
if [[ $OFF -eq 1 ]]; then
  echo "Pronto: alertas por Telegram desligados."
else
  echo "Pronto. No app, entre em Alertas, clique em Conectar Telegram, abra o link e toque em Iniciar."
fi
