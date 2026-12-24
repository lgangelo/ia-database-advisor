#!/usr/bin/env bash
# Agente do AI Database Advisor rodando de verdade na VM de testes (D-09), como serviço systemd,
# monitorando o PostgreSQL da própria VM. Só para a VM de testes: enquanto não há release assinada
# (P-26), o pacote é compilado aqui, em modo de desenvolvimento (sem assinatura OpenPGP).
#
# Uso, como root, na raiz do repositório:
#   bash scripts/vm/agent.sh install   compila o agente, pede o comando gerado no app e instala
#   bash scripts/vm/agent.sh db        pede o "db add" gerado no app e cadastra o PostgreSQL da VM
#   bash scripts/vm/agent.sh status    serviço, bancos cadastrados e últimas linhas do log
#   bash scripts/vm/agent.sh remove    desinstala e apaga configuração, credenciais e buffer
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/../.."
GO_IMAGE="${GO_IMAGE:-golang:1.27.5-bookworm}"
NODE_IMAGE="${NODE_IMAGE:-node:26}"
ENV_FILE=infrastructure/docker/.env
BIN=/opt/advisor-agent/bin/advisor-agent
UUID='[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'

die() { printf 'ERRO: %s\n' "$*" >&2; exit 1; }

build_package() { # build_package <dir>: <dir>/out no formato de release, a partir do commit atual
  local rel="$1" version
  version="0.0.0-vm.g$(git rev-parse --short=12 HEAD)"
  mkdir -p "$rel/dist" "$rel/out"
  echo "==> compilando o agente ($version); leva alguns minutos"
  git archive --format=tar HEAD agent | docker run --rm -i -v "$rel/dist:/dist" -e VERSION="$version" \
    -e CGO_ENABLED=0 -e GOFLAGS=-mod=readonly -e GOTOOLCHAIN=local "$GO_IMAGE" bash -euo pipefail -c '
    mkdir /repo && cd /repo && tar -x
    bash agent/installer/build-release.sh build /dist' >"$rel/build.log" 2>&1 ||
    { tail -n 30 "$rel/build.log" >&2; die "build do agente falhou"; }
  git archive --format=tar HEAD scripts/signing agent/installer | docker run --rm -i -e VERSION="$version" \
    -v "$rel/dist:/dist" -v "$rel/out:/out" "$NODE_IMAGE" bash -euo pipefail -c '
    mkdir /repo && cd /repo && tar -x
    ADVISOR_SIGNING_MODE=dev ADVISOR_ALLOW_DEV_SIGNING=1 bash scripts/signing/sign-release.sh /dist
    bash agent/installer/build-release.sh layout --dev /dist /out' >"$rel/sign.log" 2>&1 ||
    { tail -n 30 "$rel/sign.log" >&2; die "empacotamento do agente falhou"; }
}

cmd_install() {
  command -v docker >/dev/null || die "docker não encontrado"
  local rel line token url
  rel="$(mktemp -d)"
  # shellcheck disable=SC2064
  trap "rm -rf '$rel'" EXIT
  build_package "$rel"
  # O token vale 15 minutos: só é pedido depois do build. Vai por entrada padrão, não pela linha de comando.
  echo
  echo "No app: Servidores → Cadastrar servidor (Linux) → Copiar comando."
  echo "Cole aqui o comando inteiro (ele não será executado, só lido) e tecle Enter:"
  IFS= read -r line
  token="$(grep -oE 'aet_[A-Za-z0-9_-]{43}' <<<"$line" | head -n1 || true)"
  url="$(sed -nE 's/.*--url (https?:\/\/[^ ]+).*/\1/p' <<<"$line")"
  [[ -n "$token" && -n "$url" ]] || die "não achei --token e --url no texto colado; copie o comando de Linux no app"
  printf '%s\n' "$token" | ADVISOR_ALLOW_DEV_SIGNING=1 bash "$rel/out/install.sh" --token-stdin \
    --url "$url" --download-url "file://$rel/out/releases"
}

cmd_db() {
  [[ -x "$BIN" ]] || die "agente não instalado; rode antes: bash scripts/vm/agent.sh install"
  [[ -f "$ENV_FILE" ]] || die "$ENV_FILE não existe"
  set -a; . "$ENV_FILE"; set +a
  [[ -n "${ADVISOR_MONITOR_PASSWORD:-}" ]] ||
    die "ADVISOR_MONITOR_PASSWORD não está em $ENV_FILE; rode antes o scripts/vm-test.sh, que cria o papel advisor_monitor"
  local line ref
  echo "No app: Primeiros passos → copie o comando \"db add\" do banco."
  echo "Cole aqui (ele não será executado, só lido) e tecle Enter:"
  IFS= read -r line
  ref="$(grep -oE "$UUID" <<<"$line" | head -n1 || true)"
  [[ -n "$ref" ]] || die "não achei o id do banco (-instance-ref) no texto colado"
  printf '%s\n' "$ADVISOR_MONITOR_PASSWORD" | "$BIN" db add -engine postgresql -instance-ref "$ref" \
    -name "PostgreSQL da VM" -host "${PGHOST:-127.0.0.1}" -port "${PGPORT:-5432}" \
    -database "${ADVISOR_MONITOR_DATABASE:-advisor_dev}" -user advisor_monitor -password-stdin
  systemctl restart advisor-agent
  echo "==> serviço reiniciado; o painel do banco recebe dados em 1 a 2 minutos"
}

cmd_status() {
  [[ -x "$BIN" ]] || die "agente não instalado"
  "$BIN" -version 2>/dev/null || true
  echo "serviço: $(systemctl is-active advisor-agent || true)"
  "$BIN" db list || true
  journalctl -u advisor-agent -n 20 --no-pager -o cat || true
}

cmd_remove() {
  [[ -f agent/installer/install.sh ]] || die "rode na raiz do repositório"
  bash agent/installer/install.sh --uninstall --purge
  echo "No app, revogue o agente em Servidores."
}

[[ $EUID -eq 0 || "${1:-}" == "" || "${1:-}" == -h ]] || die "rode como root"
case "${1:-}" in
  install | db | status | remove) "cmd_$1" ;;
  *) sed -n '2,11p' "${BASH_SOURCE[0]}"; exit 2 ;;
esac
