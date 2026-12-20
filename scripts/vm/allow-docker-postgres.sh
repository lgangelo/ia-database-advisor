#!/usr/bin/env bash
# Libera o PostgreSQL instalado na VM para os contêineres do compose (API e migrations),
# que o alcançam em host.docker.internal (= gateway da bridge docker0, ex.: 172.17.0.1).
# Não expõe nada para fora da VM: escuta só em localhost + IP da docker0, e o pg_hba aceita
# só as redes privadas do Docker (172.16.0.0/12), só os papéis e bancos do Advisor, com senha.
# Idempotente e aditivo: não remove endereços nem regras existentes; só reinicia o PostgreSQL
# se precisar acrescentar o IP da docker0 ao listen_addresses (caso contrário, só recarrega).
# Uso (na VM, como root): bash scripts/vm/allow-docker-postgres.sh
set -euo pipefail

GATEWAY="$(docker network inspect bridge -f '{{(index .IPAM.Config 0).Gateway}}')"
[[ -n "$GATEWAY" ]] || { echo "não achei o gateway da bridge docker0"; exit 1; }
PSQL=(sudo -u postgres psql -v ON_ERROR_STOP=1 -Atq)
HBA="$("${PSQL[@]}" -c 'show hba_file')"
CURRENT="$("${PSQL[@]}" -c 'show listen_addresses')"
# advisor_staging: compose de staging (E01-25). Uma regra antiga sem ele continua no arquivo (só acrescentamos).
RULE="host    advisor_dev,advisor_test,advisor_staging    advisor_app,advisor_migrator    172.16.0.0/12    scram-sha-256"

echo "docker0: $GATEWAY | listen_addresses atual: $CURRENT | pg_hba: $HBA"

# Descobre o serviço ANTES de mudar qualquer coisa ("--plain" evita o "●" de unidades com falha).
SERVICE="$(systemctl list-units --type=service --all --no-legend --plain 'postgresql*' | awk 'NF {print $1; exit}')"
[[ -n "$SERVICE" ]] || { echo "serviço postgresql*.service não encontrado no systemd" >&2; exit 1; }

restart=0
# Só ACRESCENTA o IP da docker0; nunca remove o que já existe (outros apps podem depender).
# "*" e "0.0.0.0" já cobrem a docker0: nada a mudar, nada a reiniciar.
list=",${CURRENT// /},"
if [[ "$list" != *",*,"* && "$list" != *",0.0.0.0,"* && "$list" != *",${GATEWAY},"* ]]; then
  NEW="${CURRENT// /}"
  NEW="${NEW:+$NEW,}${GATEWAY}"
  "${PSQL[@]}" -c "ALTER SYSTEM SET listen_addresses = '${NEW}'"
  restart=1
fi
if ! grep -qF "$RULE" "$HBA"; then
  cp -a "$HBA" "$HBA.bak.$(date +%Y%m%d%H%M%S)"
  printf '\n# Advisor: contêineres do docker compose (scripts/vm/allow-docker-postgres.sh)\n%s\n' "$RULE" >>"$HBA"
fi

if [[ "$restart" == 1 ]]; then
  echo "reiniciando $SERVICE (listen_addresses mudou)"
  systemctl restart "$SERVICE"
else
  "${PSQL[@]}" -c 'SELECT pg_reload_conf()' >/dev/null
fi
"${PSQL[@]}" -c 'show listen_addresses'
echo "ok: PostgreSQL acessível pelos contêineres em host.docker.internal:5432"
