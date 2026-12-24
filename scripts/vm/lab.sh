#!/usr/bin/env bash
# Laboratório de monitoramento na VM de testes (D-09): um PostgreSQL 17 isolado em contêiner, com
# problemas provocados, para ver o agente, o painel e as regras de diagnóstico com dados reais.
# Nunca toca no PostgreSQL da VM (compartilhado com outro app): só no contêiner advisor-lab-pg.
#
# Uso, como root, na raiz do repositório:
#   bash scripts/vm/lab.sh up               sobe o contêiner e cria o advisor_monitor pelo script de GRANT
#   bash scripts/vm/lab.sh db               pede o "db add" gerado no app e cadastra o laboratório no agente
#   bash scripts/vm/lab.sh run <cenário>    provoca um problema em segundo plano, com duração limitada
#   bash scripts/vm/lab.sh stop             interrompe o cenário em andamento e limpa o que ele criou
#   bash scripts/vm/lab.sh status           contêiner, recursos, conexões e cenário em andamento
#   bash scripts/vm/lab.sh down             remove o contêiner, o volume e os arquivos do laboratório
#   bash scripts/vm/lab.sh cenarios         lista os cenários, a regra esperada e quanto esperar
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/../.."
SELF="$(pwd)/scripts/vm/lab.sh"

# --- o que é do laboratório (nada disso é usado pelo vm-test, que usa advisor-*-test-* e as portas
# 14331, 14332, 15210 e 15432; o teste scripts/vm-lab.test.mjs confere) ---
LAB_NAME=advisor-lab-pg
LAB_VOLUME=advisor-lab-pgdata
LAB_IMAGE="${LAB_IMAGE:-postgres:17}"
LAB_PORT="${LAB_PORT:-25432}"
LAB_DIR="${LAB_DIR:-/var/lib/advisor-lab}" # fora do git, 0700; senhas em arquivos 0600
LAB_DB=advisor_lab
LAB_APP=lab_app               # papel comum do "cliente": dono das tabelas dos cenários
LAB_MONITOR=advisor_monitor   # criado pelo script de GRANT da versão, como no cliente
LAB_MAX_CONNECTIONS=20        # 17 utilizáveis por login comum (3 reservadas ao superusuário)
LAB_MEMORY_MB=512
LAB_CPUS=1
LAB_MIN_AVAILABLE_MB="${LAB_MIN_AVAILABLE_MB:-900}" # 512 do contêiner + folga para a plataforma
LAB_MIN_DISK_MB=2048
LAB_INTERVAL=15s              # intervalo local do agente; a config remota do app prevalece (T-95)
BIN=/opt/advisor-agent/bin/advisor-agent
UUID='[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'

# Cenários: duração (s), regra(s) esperada(s), severidade e quando o achado aparece. Limiares
# conferidos em packages/diagnostics/src/rules (worker avalia a cada 60 s; ciclo lento do agente: 5 min).
declare -A LAB_DURATION=(
  [locks]=720 [deadlocks]=360 [conexoes]=480 [indice]=900
  [estatisticas]=3000 [queda]=180 [regressao]=2400
)
LAB_REGRESSAO_SWITCH=1500 # a consulta fica lenta aos 25 min (baseline com 4+ coletas lentas)
LAB_DEADLOCK_EVERY=20      # 1 deadlock a cada 20 s = 3/min (DB-003 HIGH só acima de 5/min)
declare -A LAB_EXPECT=(
  [locks]="DB-002 (sessões bloqueadas): MEDIUM em ~6 min, HIGH depois de 10 min de bloqueio contínuo.
DB-006 (waits elevados): MEDIUM em ~6-7 min (4 sessões esperando por lock; HIGH só com 8)."
  [deadlocks]="DB-003 (deadlocks): MEDIUM em ~2-3 min (deadlocks em 2+ coletas; 3/min, abaixo dos 5/min do HIGH)."
  [conexoes]="DB-004 (conexões perto do limite): HIGH em ~6 min (16 de 17 utilizáveis = 94%, acima de 85% por 5 min).
Não chega ao CRITICAL (95%) de propósito: uma vaga fica livre para o agente reconectar."
  [indice]="DB-008 (índice faltando / seq scan): LOW em ~10-15 min (60+ seq scans de 200 mil linhas entre duas coletas lentas)."
  [estatisticas]="DB-009 (estatísticas desatualizadas): MEDIUM em ~35-45 min (200% das linhas modificadas sem ANALYZE por 30 min)."
  [queda]="DB-001 (instância inacessível): CRITICAL em ~2 min (db_up = 0 por 1 min com 2+ amostras).
Pode aparecer também a DB-010 (falha de coleta)."
  [regressao]="DB-007 (regressão de consulta): HIGH em ~35-40 min (a consulta fica ~1000× mais lenta aos 25 min;
precisa de 3+ coletas lentas de baseline e 2 já lentas)."
)
LAB_SCENARIOS="locks deadlocks conexoes indice estatisticas queda regressao"

die() { printf 'ERRO: %s\n' "$*" >&2; exit 1; }
say() { printf '==> %s\n' "$*"; }
exists() { docker container inspect "$LAB_NAME" >/dev/null 2>&1; }
running() { [[ "$(docker container inspect -f '{{.State.Running}}' "$LAB_NAME" 2>/dev/null)" == true ]]; }
available_mb() { awk '/^MemAvailable:/ {print int($2/1024)}' /proc/meminfo; }

# SQL pela entrada padrão, dentro do contêiner, pelo socket local (trust): nenhuma senha em uso.
sql_admin() { docker exec -i "$LAB_NAME" psql -X -q -v ON_ERROR_STOP=1 -U postgres -d "$LAB_DB" "$@"; }
sql_app() { docker exec -i -e PGAPPNAME=advisor_lab_setup "$LAB_NAME" psql -X -q -v ON_ERROR_STOP=1 -U "$LAB_APP" -d "$LAB_DB" "$@"; }
# Processo de carga dentro do contêiner, solto (docker exec -d), sempre com timeout e marcado com
# ADVISOR_LAB_RUN=1 para a limpeza achar; as sessões levam application_name advisor_lab_<cenário>.
bg() { # bg <cenário> <segundos> <comando bash>
  docker exec -d -e ADVISOR_LAB_RUN=1 -e "PGAPPNAME=advisor_lab_$1" -e PGUSER="$LAB_APP" -e PGDATABASE="$LAB_DB" \
    "$LAB_NAME" timeout "$2" bash -c "$3"
}

wait_ready() {
  for _ in $(seq 1 60); do
    # Pela TCP do contêiner: o servidor temporário do initdb só escuta no socket e não conta.
    docker exec "$LAB_NAME" pg_isready -q -h 127.0.0.1 -U postgres -d postgres 2>/dev/null && return 0
    sleep 2
  done
  return 1
}

port_busy() { ss -Hltn "sport = :$LAB_PORT" 2>/dev/null | grep -q .; }

cmd_up() {
  command -v docker >/dev/null || die "docker não encontrado"
  install -d -m 700 "$LAB_DIR"
  if exists; then
    running || { docker start "$LAB_NAME" >/dev/null; wait_ready || die "o contêiner $LAB_NAME não ficou pronto"; }
    say "laboratório já existe; contêiner no ar em 127.0.0.1:$LAB_PORT"
    return 0
  fi
  local avail disk
  avail="$(available_mb)"
  ((avail >= LAB_MIN_AVAILABLE_MB)) ||
    die "memória disponível: ${avail} MB; o laboratório precisa de ${LAB_MIN_AVAILABLE_MB} MB (${LAB_MEMORY_MB} MB do contêiner + folga para a plataforma). Pare algo antes ou ajuste LAB_MIN_AVAILABLE_MB."
  disk="$(df -Pm "$(docker info -f '{{.DockerRootDir}}')" | awk 'NR==2 {print $4}')"
  ((disk >= LAB_MIN_DISK_MB)) || die "disco livre para o Docker: ${disk} MB; o laboratório precisa de ${LAB_MIN_DISK_MB} MB"
  port_busy && die "a porta 127.0.0.1:$LAB_PORT já está em uso; escolha outra com LAB_PORT=<porta>"
  say "memória disponível: ${avail} MB; disco livre: ${disk} MB"

  # Senhas geradas aqui, só em arquivos 0600: a do superusuário vai ao docker por --env-file (nunca
  # pela linha de comando) e não é usada depois (o laboratório usa o socket local); a do monitor vai
  # ao psql pela entrada padrão.
  umask 077
  [[ -s "$LAB_DIR/monitor.pw" ]] || openssl rand -hex 24 >"$LAB_DIR/monitor.pw"
  printf 'POSTGRES_PASSWORD=%s\n' "$(openssl rand -hex 24)" >"$LAB_DIR/postgres.env"
  chmod 600 "$LAB_DIR/monitor.pw" "$LAB_DIR/postgres.env"

  say "subindo $LAB_IMAGE ($LAB_NAME, ${LAB_MEMORY_MB} MB, ${LAB_CPUS} CPU, 127.0.0.1:$LAB_PORT)"
  docker volume create --label advisor.lab=1 "$LAB_VOLUME" >/dev/null
  docker run -d --name "$LAB_NAME" --label advisor.lab=1 --env-file "$LAB_DIR/postgres.env" \
    -e POSTGRES_DB="$LAB_DB" -p "127.0.0.1:$LAB_PORT:5432" -v "$LAB_VOLUME:/var/lib/postgresql/data" \
    --memory "${LAB_MEMORY_MB}m" --memory-swap "${LAB_MEMORY_MB}m" --cpus "$LAB_CPUS" --pids-limit 256 \
    --shm-size 128m --log-opt max-size=10m --log-opt max-file=2 --restart unless-stopped \
    "$LAB_IMAGE" -c max_connections="$LAB_MAX_CONNECTIONS" -c shared_buffers=96MB -c work_mem=4MB \
    -c maintenance_work_mem=32MB -c effective_cache_size=256MB -c max_wal_size=256MB \
    -c temp_file_limit=256MB -c max_parallel_workers_per_gather=0 \
    -c shared_preload_libraries=pg_stat_statements -c pg_stat_statements.track=top >/dev/null
  wait_ready || { docker logs --tail 30 "$LAB_NAME" >&2; die "o PostgreSQL do laboratório não ficou pronto"; }

  say "criando o papel do cliente ($LAB_APP) e o pg_stat_statements em $LAB_DB"
  sql_admin <<SQL
SELECT 'CREATE ROLE $LAB_APP LOGIN' WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '$LAB_APP') \gexec
GRANT CREATE, USAGE ON SCHEMA public TO $LAB_APP;
CREATE EXTENSION IF NOT EXISTS pg_stat_statements;
SQL
  say "criando $LAB_MONITOR pelo script de GRANT do PostgreSQL 17 (agent/scripts/grants/postgresql)"
  # \set com a senha (hex, sem aspas) pela entrada padrão, depois o script: nada na linha de comando.
  { printf '\\set ADVISOR_PASSWORD %s\n' "$(cat "$LAB_DIR/monitor.pw")"
    cat agent/scripts/grants/postgresql/postgresql-17.sql
  } | docker exec -i "$LAB_NAME" psql -X -q -v ON_ERROR_STOP=1 -U postgres -d "$LAB_DB" \
    -v ADVISOR_LOGIN="$LAB_MONITOR" -v ADVISOR_DATABASE="$LAB_DB" >/dev/null
  sql_admin -tA -c "SELECT 'advisor_monitor: connection limit ' || rolconnlimit || ', superusuário ' || rolsuper FROM pg_roles WHERE rolname = '$LAB_MONITOR'"
  say "pronto. Próximo passo: no app, cadastre um banco PostgreSQL \"Laboratório\" e rode: bash scripts/vm/lab.sh db"
}

cmd_db() {
  [[ -x "$BIN" ]] || die "agente não instalado; rode antes: bash scripts/vm/agent.sh install"
  running || die "laboratório fora do ar; rode antes: bash scripts/vm/lab.sh up"
  [[ -s "$LAB_DIR/monitor.pw" ]] || die "$LAB_DIR/monitor.pw não existe; rode: bash scripts/vm/lab.sh up"
  local line ref
  echo "No app: cadastre um banco PostgreSQL para o laboratório (intervalo de coleta de 15 s, se puder)"
  echo "e copie o comando \"db add\" dele em Primeiros passos."
  echo "Cole aqui (ele não será executado, só lido) e tecle Enter:"
  IFS= read -r line
  ref="$(grep -oE "$UUID" <<<"$line" | head -n1 || true)"
  [[ -n "$ref" ]] || die "não achei o id do banco (-instance-ref) no texto colado"
  "$BIN" db add -engine postgresql -instance-ref "$ref" -name "Laboratório PostgreSQL" -host 127.0.0.1 \
    -port "$LAB_PORT" -database "$LAB_DB" -user "$LAB_MONITOR" -password-stdin -interval "$LAB_INTERVAL" \
    <"$LAB_DIR/monitor.pw"
  printf '%s\n' "$ref" >"$LAB_DIR/instance-ref"
  systemctl restart advisor-agent
  say "serviço reiniciado; o painel do laboratório recebe dados em 1 a 2 minutos"
}

# --- cenários ---
cleanup_sessions() { # derruba tudo que os cenários abriram; idempotente
  running || return 0
  docker exec "$LAB_NAME" bash -c '
    for p in /proc/[0-9]*; do
      tr "\0" "\n" <"$p/environ" 2>/dev/null | grep -qx ADVISOR_LAB_RUN=1 && kill "${p#/proc/}" 2>/dev/null
    done; true' || true
  sql_admin -c "SELECT count(pg_terminate_backend(pid)) FROM pg_stat_activity
                 WHERE application_name LIKE 'advisor\_lab\_%' AND application_name <> 'advisor_lab_setup'" >/dev/null || true
}
cleanup_scenario() { # cleanup_scenario <cenário>: desfaz o que o cenário criou
  local s="$1"
  if [[ $s == queda ]] && exists && ! running; then
    say "religando o contêiner"; docker start "$LAB_NAME" >/dev/null; wait_ready || true
  fi
  cleanup_sessions
  running || return 0
  case "$s" in
    locks) sql_app -c "DROP TABLE IF EXISTS lab_lock" ;;
    deadlocks) sql_app -c "DROP TABLE IF EXISTS lab_dl" ;;
    indice) sql_app -c "DROP TABLE IF EXISTS lab_scan" ;;
    estatisticas) sql_app -c "DROP TABLE IF EXISTS lab_stats" ;;
    regressao) sql_app -c "DROP FUNCTION IF EXISTS lab_reg_q(int); DROP TABLE IF EXISTS lab_reg" ;;
  esac >/dev/null 2>&1 || true
}

scenario_locks() {
  sql_app -c "CREATE TABLE IF NOT EXISTS lab_lock (id int)"
  local d="${LAB_DURATION[locks]}"
  # Uma sessão segura um lock exclusivo, ociosa na transação; 4 sessões ficam esperando por ele.
  bg locks $((d + 60)) "{ echo 'BEGIN; LOCK TABLE lab_lock IN ACCESS EXCLUSIVE MODE;'; sleep $d; echo 'COMMIT;'; } | psql -X -q"
  sleep 2
  for _ in 1 2 3 4; do bg locks $((d + 60)) "psql -X -q -c 'SELECT count(*) FROM lab_lock'"; done
  sleep "$d"
}
scenario_deadlocks() {
  sql_app <<'SQL'
DROP TABLE IF EXISTS lab_dl;
CREATE TABLE lab_dl (id int PRIMARY KEY, v int NOT NULL);
INSERT INTO lab_dl VALUES (1, 0), (2, 0);
SQL
  local n=$((LAB_DURATION[deadlocks] / LAB_DEADLOCK_EVERY)) a b
  a="BEGIN; UPDATE lab_dl SET v = v + 1 WHERE id = 1; SELECT pg_sleep(1); UPDATE lab_dl SET v = v + 1 WHERE id = 2; COMMIT;"
  b="BEGIN; UPDATE lab_dl SET v = v + 1 WHERE id = 2; SELECT pg_sleep(1); UPDATE lab_dl SET v = v + 1 WHERE id = 1; COMMIT;"
  for ((i = 0; i < n; i++)); do
    bg deadlocks 30 "psql -X -q -c '$a' >/dev/null 2>&1"
    bg deadlocks 30 "psql -X -q -c '$b' >/dev/null 2>&1"
    sleep "$LAB_DEADLOCK_EVERY"
  done
}
scenario_conexoes() {
  local d="${LAB_DURATION[conexoes]}" usable current n
  usable="$(sql_admin -tA -c "SELECT current_setting('max_connections')::int - current_setting('superuser_reserved_connections')::int - coalesce(current_setting('reserved_connections', true), '0')::int")"
  current="$(sql_admin -tA -c "SELECT count(*) FROM pg_stat_activity WHERE backend_type = 'client backend' AND pid <> pg_backend_pid()")"
  n=$((usable - 1 - current)) # total final: utilizáveis − 1 (uma vaga livre para o agente)
  ((n > 0)) || die "já há $current conexões de $usable utilizáveis; nada a abrir"
  say "abrindo $n conexões ociosas ($current já abertas; alvo $((usable - 1)) de $usable)"
  for ((i = 0; i < n; i++)); do bg conexoes $((d + 60)) "sleep $d | psql -X -q"; done
  sleep "$d"
}
scenario_indice() {
  sql_app <<'SQL'
DROP TABLE IF EXISTS lab_scan;
CREATE TABLE lab_scan AS SELECT g AS id, g % 1000 AS k, md5(g::text) AS pad FROM generate_series(1, 200000) g;
ALTER TABLE lab_scan ADD PRIMARY KEY (id);
ANALYZE lab_scan;
SQL
  local d="${LAB_DURATION[indice]}"
  # Filtro por k, sem índice: seq scan de 200 mil linhas a cada 3 s, numa sessão só.
  bg indice $((d + 60)) "for i in \$(seq 1 $((d / 3))); do echo \"SELECT count(*) FROM lab_scan WHERE k = \$((i % 1000));\"; sleep 3; done | psql -X -q >/dev/null"
  sleep "$d"
}
scenario_estatisticas() {
  # autovacuum_enabled = false desliga também o autoanalyze desta tabela: as estatísticas envelhecem.
  sql_app <<'SQL'
DROP TABLE IF EXISTS lab_stats;
CREATE TABLE lab_stats (id int PRIMARY KEY, v int NOT NULL) WITH (autovacuum_enabled = false);
INSERT INTO lab_stats SELECT g, 0 FROM generate_series(1, 50000) g;
ANALYZE lab_stats;
UPDATE lab_stats SET v = v + 1;
UPDATE lab_stats SET v = v + 1;
SQL
  sleep "${LAB_DURATION[estatisticas]}"
}
scenario_queda() {
  say "parando o contêiner por ${LAB_DURATION[queda]} s"
  docker stop -t 20 "$LAB_NAME" >/dev/null
  sleep "${LAB_DURATION[queda]}"
  docker start "$LAB_NAME" >/dev/null
  wait_ready || die "o laboratório não voltou; rode: bash scripts/vm/lab.sh status"
  say "contêiner de volta"
}
scenario_regressao() {
  sql_app <<'SQL'
DROP FUNCTION IF EXISTS lab_reg_q(int);
DROP TABLE IF EXISTS lab_reg;
CREATE TABLE lab_reg AS SELECT g AS id, g % 1000 AS k FROM generate_series(1, 100000) g;
CREATE INDEX lab_reg_k ON lab_reg (k);
ANALYZE lab_reg;
CREATE FUNCTION lab_reg_q(p int) RETURNS bigint LANGUAGE plpgsql AS $$
BEGIN
  RETURN (SELECT count(*) FROM lab_reg WHERE k = p);
END $$;
SQL
  local d="${LAB_DURATION[regressao]}"
  # Sempre o mesmo texto ("SELECT lab_reg_q($1)" no pg_stat_statements), uma execução a cada 3 s.
  bg regressao $((d + 60)) "for i in \$(seq 1 $((d / 3))); do echo \"SELECT lab_reg_q(\$((i % 1000)));\"; sleep 3; done | psql -X -q >/dev/null"
  sleep "$LAB_REGRESSAO_SWITCH"
  say "a consulta fica lenta agora (pg_sleep de 300 ms dentro da função; mesmo query_id)"
  sql_app <<'SQL'
CREATE OR REPLACE FUNCTION lab_reg_q(p int) RETURNS bigint LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_sleep(0.3);
  RETURN (SELECT count(*) FROM lab_reg WHERE k = p);
END $$;
SQL
  sleep $((d - LAB_REGRESSAO_SWITCH))
}

runner() { # roda o cenário em primeiro plano; chamado por "run" em segundo plano
  RUN_SCENARIO="$1" # global: o trap de EXIT roda depois que a função já saiu
  local s="$1"
  trap 'cleanup_scenario "$RUN_SCENARIO"; rm -f "$LAB_DIR/run.pid" "$LAB_DIR/run.scenario"; say "cenário $RUN_SCENARIO encerrado e limpo"' EXIT
  trap 'exit 130' INT TERM HUP
  say "cenário $s: início $(date -Is), duração ${LAB_DURATION[$s]} s"
  "scenario_$s"
}

current_run() { # imprime o cenário em andamento, se o processo ainda existe
  [[ -f "$LAB_DIR/run.pid" ]] && kill -0 "$(cat "$LAB_DIR/run.pid")" 2>/dev/null && cat "$LAB_DIR/run.scenario"
}

cmd_run() {
  local s="${1:-}"
  running || die "laboratório fora do ar; rode antes: bash scripts/vm/lab.sh up"
  local cur; cur="$(current_run || true)"
  [[ -z "$cur" ]] || die "o cenário $cur está em andamento; espere ou rode: bash scripts/vm/lab.sh stop"
  date +%s >"$LAB_DIR/run.started"
  printf '%s\n' "$s" >"$LAB_DIR/run.scenario"
  setsid bash "$SELF" _runner "$s" >"$LAB_DIR/run.log" 2>&1 </dev/null &
  printf '%s\n' "$!" >"$LAB_DIR/run.pid"
  say "cenário $s em segundo plano por $((LAB_DURATION[$s] / 60)) min (log: $LAB_DIR/run.log)"
  echo
  echo "Esperado:"
  printf '%s\n' "${LAB_EXPECT[$s]}" | sed 's/^/  /'
  echo
  echo "Acompanhe: bash scripts/vm/lab.sh status · interromper: bash scripts/vm/lab.sh stop"
}

cmd_stop() {
  local s pid
  s="$(cat "$LAB_DIR/run.scenario" 2>/dev/null || true)"
  [[ -n "$s" ]] || { say "nenhum cenário em andamento"; return 0; }
  pid="$(cat "$LAB_DIR/run.pid" 2>/dev/null || true)"
  if [[ -n "$pid" ]] && kill -0 "$pid" 2>/dev/null; then
    kill -TERM -- "-$pid" 2>/dev/null || kill -TERM "$pid" 2>/dev/null || true
    for _ in $(seq 1 30); do kill -0 "$pid" 2>/dev/null || break; sleep 1; done
  fi
  cleanup_scenario "$s" # de novo, caso o processo tenha morrido sem limpar
  rm -f "$LAB_DIR/run.pid" "$LAB_DIR/run.scenario"
  say "cenário $s interrompido e limpo"
}

cmd_status() {
  if ! exists; then say "laboratório não existe (bash scripts/vm/lab.sh up)"; return 0; fi
  echo "contêiner: $LAB_NAME ($(docker container inspect -f '{{.State.Status}}' "$LAB_NAME")), 127.0.0.1:$LAB_PORT, banco $LAB_DB"
  if running; then
    docker stats --no-stream --format 'recursos: CPU {{.CPUPerc}}, memória {{.MemUsage}}' "$LAB_NAME"
    sql_admin -tA -c "SELECT 'conexões de cliente: ' || count(*) || ' de ' || current_setting('max_connections')
                        || ' (' || count(*) FILTER (WHERE usename = '$LAB_MONITOR') || ' do agente, limite 5 do papel)'
                        FROM pg_stat_activity WHERE backend_type = 'client backend'"
    sql_admin -tA -c "SELECT 'tamanho do banco: ' || pg_size_pretty(pg_database_size('$LAB_DB'))"
  fi
  echo "memória disponível na VM: $(available_mb) MB"
  local s started
  if s="$(current_run)"; then
    started="$(cat "$LAB_DIR/run.started")"
    echo "cenário: $s, faltam $(((started + LAB_DURATION[$s] - $(date +%s)) / 60)) min"
    printf '%s\n' "${LAB_EXPECT[$s]}" | sed 's/^/  /'
  else
    echo "cenário: nenhum em andamento"
  fi
  if [[ -s "$LAB_DIR/instance-ref" ]]; then echo "cadastrado no agente: $(cat "$LAB_DIR/instance-ref")"; fi
}

cmd_down() {
  echo "Vai remover: o contêiner $LAB_NAME, o volume $LAB_VOLUME (os dados do laboratório) e $LAB_DIR."
  echo "O PostgreSQL da VM e o resto do Docker não são tocados."
  local ans
  read -r -p "Digite \"apagar\" para confirmar: " ans
  [[ "$ans" == apagar ]] || die "cancelado"
  cmd_stop || true
  if [[ -s "$LAB_DIR/instance-ref" && -x "$BIN" ]]; then
    "$BIN" db remove -instance-ref "$(cat "$LAB_DIR/instance-ref")" || true
    systemctl restart advisor-agent || true
    echo "No app, remova também o banco do laboratório."
  fi
  docker rm -f "$LAB_NAME" >/dev/null 2>&1 || true
  docker volume rm "$LAB_VOLUME" >/dev/null 2>&1 || true
  rm -rf -- "$LAB_DIR"
  say "laboratório removido"
}

cmd_cenarios() {
  local s
  for s in $LAB_SCENARIOS; do
    printf '%s (%d min):\n' "$s" $((LAB_DURATION[$s] / 60))
    printf '%s\n' "${LAB_EXPECT[$s]}" | sed 's/^/  /'
  done
  echo "DB-005 (crescimento do banco) fica fora: pede 1 GiB de crescimento em 3 h, demais para a VM."
}

usage() { sed -n '2,14p' "$SELF"; exit 2; }

case "${1:-}" in
  cenarios) cmd_cenarios; exit 0 ;;
  run) [[ " $LAB_SCENARIOS " == *" ${2:-?} "* ]] || { echo "cenário desconhecido: ${2:-}" >&2; cmd_cenarios >&2; exit 2; } ;;
  up | db | stop | status | down | _runner) ;;
  *) usage ;;
esac
[[ $EUID -eq 0 ]] || die "rode como root"
case "$1" in
  run) cmd_run "$2" ;;
  _runner) runner "$2" ;;
  *) "cmd_$1" ;;
esac
