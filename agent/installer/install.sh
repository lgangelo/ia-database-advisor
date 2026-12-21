#!/usr/bin/env bash
# Instalador do agente do AI Database Advisor para Linux (E09-19).
#
# Uso (comando gerado no app, em "Servidores e agentes"):
#   curl -fsSL <base>/install.sh | sudo bash -s -- --token aet_… --url https://app.exemplo.com.br
#
# O que faz, nesta ordem:
#   1. baixa o binário da arquitetura da máquina, o SHA256SUMS e a assinatura SHA256SUMS.asc;
#   2. confere a assinatura OpenPGP com a chave de release EMBUTIDA neste script e o SHA-256 do
#      binário (P-26, ADR-0006). Falha fechado: o install.sh do repositório não tem a chave nem o
#      código de verificação (o build os embute com scripts/signing/sign-release.sh) e recusa
#      instalar. Build de desenvolvimento (ADVISOR_SIGNING_MODE=dev) confere só o checksum e
#      mostra a faixa "MODO DE DESENVOLVIMENTO";
#   3. cria o usuário de sistema advisor-agent (sem login, sem shell);
#   4. instala /opt/advisor-agent/bin/advisor-agent, /etc/advisor-agent/agent.json e
#      /var/lib/advisor-agent (0700, do usuário do agente);
#   5. faz o enroll com o token de uso único, como o usuário do agente (a credencial fica em
#      /var/lib/advisor-agent/identity.json, 0600);
#   6. instala e inicia o serviço systemd advisor-agent.service.
#
# Opções:
#   --token aet_…              token de uso único gerado no app (obrigatório na 1ª instalação)
#   --url URL                  endereço da plataforma (https; http só para localhost/*.localhost)
#   --version V                versão do agente (padrão: latest)
#   --download-url URL         onde estão os binários (padrão: gravado no build do pacote)
#   --no-start                 instala e registra, mas não inicia o serviço (ou máquina sem systemd)
#   --uninstall                para e remove o serviço, o binário e o usuário (mantém
#                              /etc/advisor-agent e /var/lib/advisor-agent, salvo com --purge)
#   --purge                    com --uninstall: remove também configuração, credencial e buffer
#
# O token também pode vir de ADVISOR_AGENT_ENROLLMENT_TOKEN. Ele nunca é gravado em disco nem
# aparece no log; vai para o enroll por variável de ambiente (fora da lista de processos).
set -euo pipefail
umask 077

# Trocado pelo build do pacote (agent/installer/build-release.sh); vazio = exige --download-url.
DEFAULT_DOWNLOAD_URL="__ADVISOR_DOWNLOAD_URL__"

# Verificação de assinatura (ADR-0006 §4): o scripts/signing/sign-release.sh troca as três linhas
# de constantes e põe o código de verificação no lugar do marcador. Não há opção para desligar:
# o modo vem do build, nunca do ambiente nem da linha de comando.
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
    --url) url="${2:-}"; shift 2 ;;
    --version) version="${2:-}"; shift 2 ;;
    --download-url) download_url="${2:-}"; shift 2 ;;
    --no-start) no_start=1; shift ;;
    --uninstall) uninstall=1; shift ;;
    --purge) purge=1; shift ;;
    -h | --help)
      sed -n '2,32p' "$0" 2>/dev/null || echo "veja o cabeçalho de install.sh"
      exit 0
      ;;
    *) die "opção desconhecida: $1" ;;
  esac
done

[[ "$(uname -s)" == Linux ]] || die "este instalador é para Linux; no Windows use install.ps1"
[[ $EUID -eq 0 ]] || die "rode como root (sudo)"

have_systemd() { [[ -d /run/systemd/system ]] && command -v systemctl >/dev/null; }

if [[ $uninstall -eq 1 ]]; then
  if have_systemd && [[ -f "$UNIT" ]]; then
    systemctl disable --now "$SERVICE" >/dev/null 2>&1 || true
    rm -f "$UNIT"
    systemctl daemon-reload
  fi
  rm -rf "$PREFIX"
  if [[ $purge -eq 1 ]]; then
    rm -rf "$ETC" "$DATA"
    say "configuração, credencial e buffer removidos"
  else
    say "mantidos: $ETC e $DATA (use --purge para remover)"
  fi
  if id "$SVC_USER" >/dev/null 2>&1; then userdel "$SVC_USER" || warn "não foi possível remover o usuário $SVC_USER"; fi
  say "agente removido"
  exit 0
fi

# --- validação -------------------------------------------------------------------------------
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
url_ok() {
  local u="$1" host
  case "$u" in
    https://*) return 0 ;;
    http://*)
      host="${u#http://}"; host="${host%%[/:]*}"
      [[ "$host" == localhost || "$host" == *.localhost || "$host" == 127.0.0.1 ]]
      ;;
    *) return 1 ;;
  esac
}
[[ "$download_url" == file://* ]] || url_ok "$download_url" || die "--download-url precisa ser https (ou file://)"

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
fetch() { # fetch <caminho relativo> <destino>
  curl -fsSL --proto '=https,http,file' --retry 3 -o "$2" "$download_url/$1"
}
name="advisor-agent_linux_${arch}"
say "baixando o agente ($version, linux/$arch)"
fetch "agent/$version/SHA256SUMS" "$tmp/SHA256SUMS" || die "não foi possível baixar SHA256SUMS de $download_url"
fetch "agent/$version/$name" "$tmp/$name" || die "não foi possível baixar $name"

# Em modo required a falta do .asc é detectada pela verificação, com mensagem própria.
fetch "agent/$version/SHA256SUMS.asc" "$tmp/SHA256SUMS.asc" 2>/dev/null || rm -f "$tmp/SHA256SUMS.asc"

declare -F advisor_verify_release >/dev/null ||
  die "este install.sh não passou pelo build de distribuição (sem chave nem verificação de assinatura); nada foi instalado. Use o comando gerado no app"
advisor_verify_release "$ADVISOR_RELEASE_SIGNING" "$ADVISOR_RELEASE_KEY_B64" "$ADVISOR_RELEASE_FPR" "$tmp" "$name" ||
  die "verificação de integridade falhou; nada foi instalado"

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

json_escape() { local s="$1"; s="${s//\\/\\\\}"; printf '%s' "${s//\"/\\\"}"; }
if [[ ! -f "$CONFIG" ]]; then
  printf '{\n  "platformUrl": "%s",\n  "dataDir": "%s"\n}\n' "$(json_escape "$url")" "$DATA" >"$tmp/agent.json"
  install -m 0640 -o root -g "$SVC_USER" "$tmp/agent.json" "$CONFIG"
  say "configuração criada em $CONFIG"
elif [[ -n "$url" ]] && ! grep -qF "\"$(json_escape "$url")\"" "$CONFIG"; then
  die "$CONFIG já existe com outro platformUrl; ajuste o arquivo ou rode --uninstall --purge antes"
fi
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
RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX
CapabilityBoundingSet=
ReadWritePaths=$DATA
UMask=0077

[Install]
WantedBy=multi-user.target
EOF
install -m 0644 -o root -g root "$tmp/unit" "$UNIT"

if [[ $no_start -eq 0 ]] && have_systemd; then
  systemctl daemon-reload
  systemctl enable "$SERVICE" >/dev/null 2>&1
  systemctl restart "$SERVICE"
  sleep 2
  systemctl is-active --quiet "$SERVICE" || die "o serviço não ficou ativo; veja: journalctl -u $SERVICE"
  say "serviço $SERVICE ativo. Logs: journalctl -u $SERVICE -f"
else
  have_systemd || warn "systemd não encontrado: o serviço foi gravado em $UNIT, mas não iniciado"
  say "para iniciar: systemctl daemon-reload && systemctl enable --now $SERVICE"
fi
say "instalação concluída. O servidor aparece como online no app em até 1 minuto."
