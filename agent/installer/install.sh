#!/usr/bin/env bash
# Instalador do agente do AI Database Advisor para Linux (E09-19).
#
# Uso (comando gerado no app, em "Servidores e agentes"):
#   curl -fsSL <base>/install.sh | sudo bash -s -- --token aet_… --url https://app.exemplo.com.br
#
# O que faz, nesta ordem:
#   1. baixa o binário da arquitetura da máquina, o RELEASE (versão), o SHA256SUMS e a assinatura
#      SHA256SUMS.asc;
#   2. confere a assinatura OpenPGP com a chave de release EMBUTIDA neste script e o SHA-256 do
#      binário e do RELEASE (P-26, ADR-0006); recusa um RELEASE mais antigo que a versão com que
#      este script foi gerado (P-31, requisito 3) ou, com --version, diferente da pedida. Falha fechado: o install.sh do repositório não tem a chave nem o
#      código de verificação (o build os embute com scripts/signing/sign-release.sh) e recusa
#      instalar. Build de desenvolvimento (ADVISOR_SIGNING_MODE=dev) confere só o checksum,
#      mostra a faixa "MODO DE DESENVOLVIMENTO", só instala de file://, localhost ou
#      *.localhost e exige ADVISOR_ALLOW_DEV_SIGNING=1 no ambiente (no build e aqui);
#   3. cria o usuário de sistema advisor-agent (sem login, sem shell);
#   4. instala /opt/advisor-agent/bin/advisor-agent, /etc/advisor-agent/agent.json e
#      /var/lib/advisor-agent (0700, do usuário do agente);
#   5. faz o enroll com o token de uso único, como o usuário do agente (a credencial fica em
#      /var/lib/advisor-agent/identity.json, 0600);
#   6. instala e inicia o serviço systemd advisor-agent.service.
#
# Opções:
#   --token aet_…              token de uso único gerado no app (obrigatório na 1ª instalação)
#   --token-stdin              lê o token da entrada padrão (automação: sudo bash install.sh
#                              --token-stdin --url … < arquivo-do-token). Não serve com
#                              "curl | bash", em que a entrada padrão é o próprio script.
#   --url URL                  endereço da plataforma (https; http só para localhost/*.localhost)
#   --version V                versão do agente (padrão: latest)
#   --download-url URL         onde estão os binários, no formato do GitHub Releases
#                              (https://github.com/<dono>/<repo>/releases; padrão: gravado no build)
#   --no-start                 instala e registra, mas não inicia o serviço. Obrigatório numa
#                              máquina sem systemd ativo (sem ele, o instalador recusa antes de tudo)
#   --uninstall                para e remove o serviço, o binário e o usuário (mantém
#                              /etc/advisor-agent e /var/lib/advisor-agent, salvo com --purge)
#   --purge                    com --uninstall: remove também configuração, credencial e buffer
#
# O token também pode vir de ADVISOR_AGENT_ENROLLMENT_TOKEN ou de --token-stdin. Ele nunca é
# gravado em disco nem aparece no log; vai para o enroll por variável de ambiente. Atenção: no
# comando de uma linha gerado no app (--token …), ele fica visível na lista de processos
# enquanto o instalador roda e pode ir para o log do sudo e o histórico do shell. Por isso é de
# uso único e vale 15 minutos; quem automatiza deve preferir --token-stdin.
set -euo pipefail
umask 077

# Trocado pelo build do pacote (agent/installer/build-release.sh); vazio = exige --download-url.
DEFAULT_DOWNLOAD_URL="__ADVISOR_DOWNLOAD_URL__"
# Versão com que este instalador foi gerado (build-release.sh): a mínima aceita (P-31, requisito 3).
# O RELEASE baixado, coberto pela assinatura, não pode ser mais antigo que ela.
ADVISOR_RELEASE_VERSION='__ADVISOR_RELEASE_VERSION__'

# Verificação de assinatura (ADR-0006 §4): o scripts/signing/sign-release.sh troca as três linhas
# de constantes e põe o código de verificação no lugar do marcador. Não há opção para desligar:
# o modo vem do build, nunca da linha de comando; o ambiente só pode TRAVAR (build de
# desenvolvimento exige ADVISOR_ALLOW_DEV_SIGNING=1).
ADVISOR_RELEASE_SIGNING='required'  # @advisor-signing-mode@
ADVISOR_RELEASE_KEY_B64=''          # @advisor-release-key@
ADVISOR_RELEASE_FPR=''              # @advisor-release-fpr@
# @advisor-verify-release@

SERVICE=advisor-agent
SVC_USER=advisor-agent
PREFIX=/opt/advisor-agent
BIN="$PREFIX/bin/advisor-agent"
ETC=/etc/advisor-agent
CONFIG="$ETC/agent.json"
DATA=/var/lib/advisor-agent
BACKUPS=/var/lib/advisor-agent-backups
UNIT=/etc/systemd/system/advisor-agent.service

say() { printf '==> %s\n' "$*"; }
warn() { printf 'AVISO: %s\n' "$*" >&2; }
die() {
  printf 'ERRO: %s\n' "$*" >&2
  exit 1
}

token="${ADVISOR_AGENT_ENROLLMENT_TOKEN:-}"
url=""
version="latest"
download_url=""
no_start=0
uninstall=0
purge=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --token) token="${2:-}"; shift 2 ;;
    --token-stdin) IFS= read -r token || true; token="${token%$'\r'}"; shift ;;
    --url) url="${2:-}"; shift 2 ;;
    --version) version="${2:-}"; shift 2 ;;
    --download-url) download_url="${2:-}"; shift 2 ;;
    --no-start) no_start=1; shift ;;
    --uninstall) uninstall=1; shift ;;
    --purge) purge=1; shift ;;
    -h | --help)
      sed -n '2,43p' "$0" 2>/dev/null || echo "veja o cabeçalho de install.sh"
      exit 0
      ;;
    *) die "opção desconhecida: $1" ;;
  esac
done

[[ "$(uname -s)" == Linux ]] || die "este instalador é para Linux; no Windows use install.ps1"
[[ $EUID -eq 0 ]] || die "rode como root (sudo)"

# Alguma linha do cron ainda chama o agente antes do backup?
cron_uses_agent() {
  grep -rqsE 'advisor-agent["'\'']? +backup +run' /etc/crontab /etc/cron.d /var/spool/cron
}
# Backup agendado com "advisor-agent backup run <rotina> --" não pode parar porque o agente saiu:
# no lugar do binário fica um script que só roda o comando.
keep_backup_command() {
  install -d -m 0755 -o root -g root "$PREFIX" "$PREFIX/bin"
  cat >"$BIN" <<'EOF'
#!/bin/sh
# O AI Database Advisor foi removido deste servidor. Este arquivo só mantém funcionando os backups
# do cron que usam "advisor-agent backup run <rotina> -- <comando>". Tire esse trecho das linhas do
# cron e apague /opt/advisor-agent.
if [ "$1" != backup ] || [ "$2" != run ]; then
  echo "o agente do AI Database Advisor foi removido deste servidor" >&2
  exit 1
fi
shift 2
[ "$1" = -- ] || shift
[ "$1" != -- ] || shift
exec "$@"
EOF
  chmod 0755 "$BIN"
}

have_systemd() { [[ -d /run/systemd/system ]] && command -v systemctl >/dev/null; }

if [[ $uninstall -eq 1 ]]; then
  if [[ -f "$UNIT" ]]; then
    have_systemd && { systemctl disable --now "$SERVICE" >/dev/null 2>&1 || true; }
    rm -f "$UNIT"
    have_systemd && systemctl daemon-reload
  fi
  rm -rf "$PREFIX"
  if cron_uses_agent; then
    keep_backup_command
    warn "há backup no cron com 'advisor-agent backup run'. Ele continua rodando por $BIN, agora um script simples. Tire esse trecho das linhas do cron e depois apague $PREFIX"
  fi
  if [[ $purge -eq 1 ]]; then
    rm -rf "$ETC" "$DATA" "$BACKUPS"
    say "configuração, credencial e buffer removidos"
  else
    # O usuário vai embora; um usuário criado depois pode receber o mesmo UID e herdaria a
    # credencial. Os dados mantidos ficam com root até a próxima instalação.
    for d in "$ETC" "$DATA"; do [[ -e "$d" ]] && chown -R -h root:root "$d"; done
    say "mantidos: $ETC e $DATA, agora de root (use --purge para remover)"
  fi
  if id "$SVC_USER" >/dev/null 2>&1; then userdel "$SVC_USER" || warn "não foi possível remover o usuário $SVC_USER"; fi
  say "agente removido"
  exit 0
fi

# --- validação -------------------------------------------------------------------------------
# Sem systemd ativo (contêiner, WSL sem systemd, outro init) o serviço não sobe: falha aqui, antes de
# baixar, criar o usuário ou gastar o token. Com --no-start instala mesmo assim (a unit fica gravada
# para quando houver systemd) e o agente pode ser rodado por outro supervisor.
if ! have_systemd; then
  [[ $no_start -eq 1 ]] ||
    die "systemd não está ativo nesta máquina; o agente roda como serviço systemd. Para só instalar e registrar (sem iniciar o serviço), use --no-start"
  warn "systemd não está ativo: a unit será gravada em $UNIT, mas o serviço não será registrado nem iniciado"
fi
case "$(uname -m)" in
  x86_64 | amd64) arch=amd64 ;;
  aarch64 | arm64) arch=arm64 ;;
  *) die "arquitetura não suportada: $(uname -m) (suportadas: x86_64, aarch64)" ;;
esac
for c in curl install useradd runuser; do
  command -v "$c" >/dev/null || die "comando necessário não encontrado: $c"
done
[[ "$version" =~ ^(latest|[0-9]+\.[0-9]+\.[0-9]+([-+][0-9A-Za-z.-]+)?)$ ]] || die "versão inválida: $version"

if [[ -z "$download_url" ]]; then
  download_url="$DEFAULT_DOWNLOAD_URL"
  [[ -n "$download_url" && "$download_url" != __*__ ]] || die "pacote sem endereço de download; informe --download-url"
fi
download_url="${download_url%/}"

# https sempre; http só para a própria máquina; file:// para instalação sem rede (pacote local).
# O host só aceita letras, dígitos, ponto e hífen: nada de usuário@, ?query ou #fragmento que
# fariam "evil.com#.localhost" parecer local.
url_host() { # url_host <url>: imprime o host; falha se a URL não for http(s) bem formada
  [[ "$1" =~ ^https?://([A-Za-z0-9.-]+)(:[0-9]{1,5})?(/[A-Za-z0-9._~%/-]*)?$ ]] || return 1
  printf '%s' "${BASH_REMATCH[1]}"
}
url_ok() {
  local host
  host="$(url_host "$1")" || return 1
  [[ "$1" == https://* || "$host" == localhost || "$host" == *.localhost || "$host" == 127.0.0.1 ]]
}
[[ "$download_url" == file://* ]] || url_ok "$download_url" || die "--download-url precisa ser https (ou file://)"
# Build de desenvolvimento (sem assinatura) só instala da própria máquina, nunca de um servidor.
if [[ "$ADVISOR_RELEASE_SIGNING" == dev && "$download_url" != file://* ]]; then
  dev_host="$(url_host "$download_url")" || dev_host=""
  [[ "$dev_host" == localhost || "$dev_host" == *.localhost ]] ||
    die "pacote de desenvolvimento (sem assinatura) só instala de file://, localhost ou *.localhost"
fi

identity_exists=0
[[ -f "$DATA/identity.json" ]] && identity_exists=1
if [[ $identity_exists -eq 0 ]]; then
  [[ -n "$token" ]] || die "informe --token (gerado no app, em Servidores e agentes)"
fi
if [[ -n "$token" ]]; then
  [[ "$token" =~ ^aet_[A-Za-z0-9_-]{43}$ ]] || die "token em formato inválido; copie o comando de novo no app"
fi
if [[ -n "$url" ]]; then
  url="${url%/}"
  url_ok "$url" || die "--url precisa ser https (http só para localhost)"
elif [[ ! -f "$CONFIG" ]]; then
  die "informe --url (endereço da plataforma)"
fi

# --- download e verificação ------------------------------------------------------------------
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
# Mesmo formato do GitHub Releases (D-15), com <base> = https://github.com/<dono>/<repo>/releases:
# <base>/download/v<versão>/<arquivo> ou <base>/latest/download/<arquivo>. O GitHub redireciona
# para objects/release-assets.githubusercontent.com; -L segue até 5 vezes e só para https.
if [[ "$version" == latest ]]; then release_path="latest/download"; else release_path="download/v$version"; fi
fetch() { # fetch <arquivo> <destino>
  curl -fsSL --proto '=https,http,file' --proto-redir =https --max-redirs 5 --retry 3 -o "$2" "$download_url/$release_path/$1"
}
name="advisor-agent_linux_${arch}"
say "baixando o agente ($version, linux/$arch)"
fetch SHA256SUMS "$tmp/SHA256SUMS" || die "não foi possível baixar SHA256SUMS de $download_url"
fetch "$name" "$tmp/$name" || die "não foi possível baixar $name"
fetch RELEASE "$tmp/RELEASE" || die "não foi possível baixar RELEASE (versão assinada) de $download_url"

# Em modo required a falta do .asc é detectada pela verificação, com mensagem própria.
fetch SHA256SUMS.asc "$tmp/SHA256SUMS.asc" 2>/dev/null || rm -f "$tmp/SHA256SUMS.asc"

declare -F advisor_verify_release >/dev/null ||
  die "este install.sh não passou pelo build de distribuição (sem chave nem verificação de assinatura); nada foi instalado. Use o comando gerado no app"
advisor_verify_release "$ADVISOR_RELEASE_SIGNING" "$ADVISOR_RELEASE_KEY_B64" "$ADVISOR_RELEASE_FPR" "$tmp" "$name" RELEASE ||
  die "verificação de integridade falhou; nada foi instalado"
advisor_verify_min_version "$tmp" "$ADVISOR_RELEASE_VERSION" "$version" ||
  die "versão recusada; nada foi instalado"

# --- usuário, arquivos e configuração --------------------------------------------------------
if ! id "$SVC_USER" >/dev/null 2>&1; then
  nologin="$(command -v nologin || echo /sbin/nologin)"
  useradd --system --no-create-home --home-dir "$DATA" --shell "$nologin" \
    --comment "AI Database Advisor agent" "$SVC_USER"
  say "usuário de sistema $SVC_USER criado"
fi

install -d -m 0755 -o root -g root "$PREFIX" "$PREFIX/bin"
install -m 0755 -o root -g root "$tmp/$name" "$BIN.new"
mv -f "$BIN.new" "$BIN"
install -d -m 0750 -o root -g "$SVC_USER" "$ETC"
install -d -m 0700 -o "$SVC_USER" -g "$SVC_USER" "$DATA"
# Reinstalação depois de --uninstall sem --purge: os dados voltam para o usuário do agente
# (-h: um link simbólico em $DATA não leva o chown para fora dela).
chown -R -h "$SVC_USER:$SVC_USER" "$DATA"

json_escape() { local s="$1"; s="${s//\\/\\\\}"; printf '%s' "${s//\"/\\\"}"; }
if [[ ! -f "$CONFIG" ]]; then
  printf '{\n  "platformUrl": "%s",\n  "dataDir": "%s"\n}\n' "$(json_escape "$url")" "$DATA" >"$tmp/agent.json"
  install -m 0640 -o root -g "$SVC_USER" "$tmp/agent.json" "$CONFIG"
  say "configuração criada em $CONFIG"
elif [[ -n "$url" ]] && ! grep -qF "\"$(json_escape "$url")\"" "$CONFIG"; then
  die "$CONFIG já existe com outro platformUrl; ajuste o arquivo ou rode --uninstall --purge antes"
fi
chown -h root:"$SVC_USER" "$CONFIG" && chmod 0640 "$CONFIG"
"$BIN" -check-config -config "$CONFIG" >/dev/null

# --- enroll ----------------------------------------------------------------------------------
if [[ -n "$token" ]]; then
  say "registrando o agente na plataforma"
  # runuser sem --login mantém o ambiente: o token não entra na linha de comando de ninguém.
  ADVISOR_AGENT_ENROLLMENT_TOKEN="$token" runuser -u "$SVC_USER" -- "$BIN" enroll -config "$CONFIG" ||
    die "enroll falhou (token expirado ou já usado? gere um comando novo no app)"
  token=""
else
  say "credencial existente mantida ($DATA/identity.json)"
fi

# --- serviço ---------------------------------------------------------------------------------
cat >"$tmp/unit" <<EOF
[Unit]
Description=AI Database Advisor - agente local
Wants=network-online.target
After=network-online.target

[Service]
Type=simple
User=$SVC_USER
Group=$SVC_USER
ExecStart=$BIN -config $CONFIG
Restart=on-failure
RestartSec=10
# 2 = configuração inválida, 3 = sem credencial: reiniciar não resolve.
RestartPreventExitStatus=2 3
TimeoutStopSec=30
KillSignal=SIGTERM
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
PrivateDevices=yes
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectControlGroups=yes
RestrictSUIDSGID=yes
LockPersonality=yes
ProtectProc=invisible
ProtectClock=yes
ProtectHostname=yes
RestrictNamespaces=yes
SystemCallArchitectures=native
SystemCallFilter=@system-service
RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX
CapabilityBoundingSet=
ReadWritePaths=$DATA
UMask=0077

[Install]
WantedBy=multi-user.target
EOF
install -d -m 0755 -o root -g root "$(dirname "$UNIT")"
install -m 0644 -o root -g root "$tmp/unit" "$UNIT"

if [[ $no_start -eq 0 ]] && have_systemd; then
  systemctl daemon-reload
  systemctl enable "$SERVICE" >/dev/null 2>&1
  systemctl restart "$SERVICE"
  sleep 2
  systemctl is-active --quiet "$SERVICE" || die "o serviço não ficou ativo; veja: journalctl -u $SERVICE"
  say "serviço $SERVICE ativo. Logs: journalctl -u $SERVICE -f"
else
  have_systemd || warn "systemd não está ativo: o serviço foi gravado em $UNIT, mas não iniciado"
  say "para iniciar: systemctl daemon-reload && systemctl enable --now $SERVICE"
fi
say "instalação concluída. O servidor aparece como online no app em até 1 minuto."
