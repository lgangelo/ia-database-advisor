#!/usr/bin/env bash
# Roda a validação completa na VM de testes (D-09) e imprime um resumo curto para colar no chat.
# Uso (na raiz do repositório, na VM):
#   bash scripts/vm-test.sh            # atualiza pelo git e roda tudo
#   bash scripts/vm-test.sh --no-pull  # não faz git pull
#   bash scripts/vm-test.sh --all      # roda também as etapas que já passaram com as mesmas entradas
#   bash scripts/vm-test.sh --no-cache # como --all, e baixa e compila tudo do zero (mais lento)
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
LOG="$(mktemp -t advisor-vm-test.XXXXXX.log)"
COMPOSE=(docker compose -f infrastructure/docker/compose.dev.yml --env-file infrastructure/docker/.env)
NODE_IMAGE="${NODE_IMAGE:-node:26}"
GO_IMAGE="${GO_IMAGE:-golang:1.27.5-bookworm}"
AGENT_INSTALL_IMAGE="${AGENT_INSTALL_IMAGE:-rockylinux/rockylinux:10.3}"
PNPM_VERSION="$(sed -n 's/.*"packageManager": "pnpm@\([^"]*\)".*/\1/p' package.json)"

# Entre etapas e rodadas só se reaproveitam downloads e compilação (Go e pnpm), em volumes próprios.
# Pular uma etapa inteira é outra coisa: só quando ela já passou com as mesmas entradas (vm/test-cache.sh).
# O passo da assinatura compila uma segunda vez num cache vazio: ele prova o build reprodutível.
# Para apagar: docker volume rm advisor-vmtest-gomod advisor-vmtest-gobuild advisor-vmtest-pnpm
# shellcheck source=vm/test-cache.sh
. "$ROOT/scripts/vm/test-cache.sh" || exit 1
TC_ENABLED=1
PULL=1
GO_MOD=(-v advisor-vmtest-gomod:/go/pkg/mod)
GO_CACHE=("${GO_MOD[@]}" -v advisor-vmtest-gobuild:/root/.cache/go-build)
PNPM_CACHE=(-v advisor-vmtest-pnpm:/root/.local/share/pnpm/store)
BUILD_NO_CACHE=() # --no-cache: camadas das imagens refeitas (os caches de build do BuildKit ficam)
for arg in "$@"; do
  case "$arg" in
    --no-pull) PULL=0 ;;
    --all) TC_ENABLED=0 ;;
    --no-cache) TC_ENABLED=0; GO_MOD=(); GO_CACHE=(); PNPM_CACHE=(); BUILD_NO_CACHE=(--no-cache) ;;
    *) echo "opção desconhecida: $arg (use --no-pull, --all ou --no-cache)" >&2; exit 2 ;;
  esac
done

declare -a RESULTS=()
declare -a AF=() # contexto do agent_flow para os passos de diagnósticos e revogação
FAILED=0

elapsed() { printf '%2dm%02ds' $(((SECONDS - $1) / 60)) $(((SECONDS - $1) % 60)); } # elapsed <início em SECONDS>

# Andamento na tela: o que começou agora e o resultado de cada passo assim que sai (o resumo repete tudo).
running() { echo "$(date +%H:%M:%S)  ...  ${1%% (*}"; }
result() { RESULTS+=("$1"); echo "$(date +%H:%M:%S)  $1"; }

step() { # step "<nome>" <comando...>
  local name="$1" t0=$SECONDS; shift
  STEP_RC=0
  running "$name"
  echo "===== $name =====" >>"$LOG"
  if "$@" >>"$LOG" 2>&1; then
    result "PASS  $(elapsed "$t0")  $name"
  else
    result "FAIL  $(elapsed "$t0")  $name"
    FAILED=1; STEP_RC=1
    echo "----- últimas linhas de: $name -----"
    tail -n 25 "$LOG"
    echo "------------------------------------"
  fi
}

reused() { # reused "<nome>" <função> "<auxiliares>" <caminhos...> — 0 se já passou; deixa a chave em STEP_KEY
  local name="$1" fn="$2" helpers="$3" hit; shift 3
  STEP_KEY="$(tc_key "$fn $helpers" "$@")" || { STEP_KEY=""; echo "aviso: sem chave para $fn; a etapa roda" >&2; }
  hit="$(tc_passed "$fn" "$STEP_KEY")" || return 1
  result "JA-OK         $name (passou em ${hit% *}, há $((${hit#* } / 3600)) h, com as mesmas entradas)"
  TC_REUSED=$((TC_REUSED + 1))
}
step_once() { # step_once "<nome>" <função> "<auxiliares>" <caminhos...> — pula se já passou igual
  reused "$@" && return 0
  step "$1" "$2"
  tc_record "$2" "$STEP_KEY" "$STEP_RC"
}

ci_once() { # ci_once <como step_once> — pula se o CI rodou os mesmos testes neste commit (.github/workflows/ci.yml)
  if ((CI_OK)); then
    result "CI-OK         $1 (o GitHub já rodou estes testes neste commit)"
    TC_REUSED=$((TC_REUSED + 1))
  else
    step_once "$@"
  fi
}

skip() { # skip "<nome>" "<motivo>" — aparece no resumo; não conta como falha nem como sucesso
  result "SKIP  $1 ($2)"
}

# --- verificações individuais ---
git_pull()      { git pull --ff-only; }
prereqs()       { command -v docker && docker compose version && command -v psql && command -v curl; }
env_file() {
  test -f infrastructure/docker/.env && grep -Eq '^REDIS_PASSWORD=.+' infrastructure/docker/.env || return 1
  # Segredo da API só de desenvolvimento: gerado na primeira vez, se ainda não existir.
  # Chave das credenciais dos agentes (Sprint 3): idem, 32 bytes em base64.
  if ! grep -Eq '^AGENT_CREDENTIAL_KEY=.{40,}' infrastructure/docker/.env; then
    sed -i '/^AGENT_CREDENTIAL_KEY=/d' infrastructure/docker/.env
    echo "AGENT_CREDENTIAL_KEY=$(openssl rand -base64 32)" >>infrastructure/docker/.env
    echo "AGENT_CREDENTIAL_KEY gerado e gravado em infrastructure/docker/.env"
  fi
  if ! grep -Eq '^JWT_SECRET=.{32,}' infrastructure/docker/.env; then
    sed -i '/^JWT_SECRET=/d' infrastructure/docker/.env
    echo "JWT_SECRET=$(openssl rand -hex 32)" >>infrastructure/docker/.env
    echo "JWT_SECRET gerado e gravado em infrastructure/docker/.env"
  fi
  echo "versão $(bash scripts/vm/set-version.sh infrastructure/docker/.env)" || return 1
  # Só o dono lê: o .env tem JWT_SECRET, AGENT_CREDENTIAL_KEY e as senhas do banco e do Redis.
  chmod 600 infrastructure/docker/.env
  if [ -f infrastructure/docker/.env.staging ]; then chmod 600 infrastructure/docker/.env.staging; fi
}
unit_tests()    {
  # Testa exatamente o que está commitado (git archive), dentro de um contêiner Node limpo.
  git archive --format=tar HEAD | docker run --rm -i "${PNPM_CACHE[@]}" "$NODE_IMAGE" bash -euo pipefail -c "
    mkdir /repo && cd /repo && tar -x
    npm i -g pnpm@${PNPM_VERSION} >/dev/null 2>&1
    pnpm install --frozen-lockfile
    pnpm verify"
}
agent_go_tests() {
  # Agente Go (E09-07..09, E09-24): o que está commitado em agent/, num contêiner golang de
  # versão fixa, sem CGO (SQLite em Go puro) e com go.sum só leitura. gofmt mostra o diff se
  # algo estiver fora do padrão; o build para Windows confere que o binário compila lá também.
  # As fixtures do contrato (E09-01) vão junto: o teste do payload decodifica cada uma.
  # O catálogo de métricas (E10-01) também: o coletor SQL Server confere o seu contra ele.
  git archive --format=tar HEAD agent packages/contracts/fixtures/agent packages/contracts/src/metrics/catalog.ts | docker run --rm -i "${GO_CACHE[@]}" \
    -e CGO_ENABLED=0 -e GOFLAGS=-mod=readonly -e GOTOOLCHAIN=local \
    "$GO_IMAGE" bash -euo pipefail -c '
    mkdir /repo && cd /repo && tar -x && cd agent
    go version
    if [ -n "$(gofmt -l .)" ]; then echo "gofmt: arquivos fora do padrão:"; gofmt -d . | head -n 80; exit 1; fi
    go mod verify
    go vet ./...
    GOOS=windows GOARCH=amd64 go vet ./...
    go vet -tags e2e ./e2e/
    go test -count=1 ./...
    # Limpeza do texto das consultas (D-25): 30 s de entradas aleatórias procurando valor que escape.
    go test -run=NONE -fuzz=FuzzClean -fuzztime=30s ./internal/sqltext
    go build -trimpath -o /tmp/advisor-agent ./cmd/advisor-agent && /tmp/advisor-agent -version
    GOOS=windows GOARCH=amd64 go build -trimpath -o /tmp/advisor-agent.exe ./cmd/advisor-agent
    echo "binários: $(du -h /tmp/advisor-agent | cut -f1) (linux), $(du -h /tmp/advisor-agent.exe | cut -f1) (windows)"'
}
signing_pipeline() {
  # Build reprodutível e pipeline em modo de desenvolvimento: scripts/signing/check-release-build.sh,
  # o mesmo que o CI roda. O dist sai pelo stdout; as mensagens, pelo stderr.
  local tmp rc=0; tmp="$(mktemp -d)"
  git archive --format=tar HEAD agent scripts/signing | docker run --rm -i "${GO_CACHE[@]}" "$GO_IMAGE" bash -euo pipefail -c '
    mkdir /repo && cd /repo && tar -x
    bash scripts/signing/check-release-build.sh build /out >&2
    tar -C /out/1 -cf - .' >"$tmp/dist.tar" || { rm -rf "$tmp"; return 1; }
  git archive --format=tar HEAD scripts/signing agent/installer/release-targets.sh | docker run --rm -i -v "$tmp/dist.tar:/dist.tar:ro" \
    "$NODE_IMAGE" bash -euo pipefail -c '
    mkdir /repo /dist && cd /repo && tar -x && tar -C /dist -xf /dist.tar
    bash scripts/signing/check-release-build.sh pipeline /dist' || rc=1
  rm -rf "$tmp"
  return $rc
}
sqlserver_collector() {
  # Coletor SQL Server (E09-10, E09-14, E09-22, E09-23) contra os contêineres oficiais Developer
  # da versão mais antiga e da mais nova suportadas (padrão provisório, P-27 / DECISIONS T-62).
  # Um de cada vez (cada um pede ~2 GB de RAM), só em 127.0.0.1, removido no fim. Para cada versão:
  #   1. o "cliente" (sa) cria um banco e liga o Query Store nele (o agente nunca liga), e deixa outros
  #      em EMERGENCY, RESTORING e OFFLINE (DB-016);
  #   2. o login de monitoramento é criado PELO SCRIPT DE GRANT da versão (agent/scripts/grants);
  #   3. "advisor-agent db add" com esse login: conexão, permissões e coleta de teste → exit 0;
  #   4. um login sem GRANT: "db add" sai com 3 e mostra o GRANT exato que falta;
  #   5. go test -tags integration: coleta real, catálogo, Query Store com carga, escrita recusada.
  local tag major port rc=0
  # Cada SQL Server pede ~2 GB de RAM. A stack do compose da rodada anterior ainda está no ar e, numa VM
  # pequena, o SQL Server 2025 não sobe (core dump na inicialização). Ela é parada aqui e recriada logo
  # depois, no passo "docker compose up --build"; o site público fica fora do ar só nesse intervalo.
  "${COMPOSE[@]}" stop >/dev/null 2>&1 || true
  echo "memória disponível antes do SQL Server: $(free -m | awk '/^Mem:/ {print $7}') MB"
  for spec in "2017-latest 14 14331" "2025-latest 17 14332"; do
    read -r tag major port <<<"$spec"
    sqlserver_collector_one "$tag" "$major" "$port" || rc=1
  done
  return $rc
}
sqlserver_collector_one() {
  local tag="$1" major="$2" port="$3"
  local name="advisor-mssql-test-$major" image="mcr.microsoft.com/mssql/server:$tag"
  local year; case "$major" in 14) year=2017;; 15) year=2019;; 16) year=2022;; *) year=2025;; esac
  local sa_pw mon_pw; sa_pw="Sa1!$(openssl rand -hex 12)"; mon_pw="Mon1!$(openssl rand -hex 12)"
  echo "== SQL Server $tag ($image) =="
  docker rm -f "$name" >/dev/null 2>&1 || true
  docker run -d --name "$name" -e ACCEPT_EULA=Y -e MSSQL_PID=Developer -e "MSSQL_SA_PASSWORD=$sa_pw" \
    -p "127.0.0.1:$port:1433" "$image" >/dev/null || return 1
  # sqlcmd: mssql-tools18 nas imagens novas (-C confia no certificado do contêiner), mssql-tools na 2017.
  local sqlcmd
  if docker exec "$name" test -x /opt/mssql-tools18/bin/sqlcmd 2>/dev/null; then sqlcmd="/opt/mssql-tools18/bin/sqlcmd -C"
  else sqlcmd="/opt/mssql-tools/bin/sqlcmd"; fi
  local ok=0
  for _ in $(seq 1 60); do
    if docker exec "$name" $sqlcmd -S localhost -U sa -P "$sa_pw" -b -Q "SELECT 1" >/dev/null 2>&1; then ok=1; break; fi
    sleep 2
  done
  if [[ $ok != 1 ]]; then
    echo "SQL Server $tag não subiu (memória disponível: $(free -m | awk '/^Mem:/ {print $7}') MB)"
    # Sem o ruído do coletor de dump da Microsoft (find/dmesg/journalctl): só o que o SQL Server disse.
    docker logs "$name" 2>&1 | grep -v -E '^(find|dmesg|timeout): ' | grep -v -E 'Capturing|Dump already|Moving logs|Not compressing' | tail -n 25
    docker rm -f "$name" >/dev/null
    return 1
  fi
  local rc=0
  {
    docker exec "$name" $sqlcmd -S localhost -U sa -P "$sa_pw" -b -Q "
      CREATE DATABASE advisor_qs;
      ALTER DATABASE advisor_qs SET QUERY_STORE = ON;
      ALTER DATABASE advisor_qs SET QUERY_STORE (OPERATION_MODE = READ_WRITE, QUERY_CAPTURE_MODE = ALL);
      CREATE DATABASE advisor_sembackup;
      ALTER DATABASE advisor_sembackup SET RECOVERY FULL;
      BACKUP DATABASE advisor_qs TO DISK = N'/var/opt/mssql/data/advisor_qs.bak';
      CREATE DATABASE advisor_emergencia;
      ALTER DATABASE advisor_emergencia SET EMERGENCY;
      CREATE DATABASE advisor_offline;
      ALTER DATABASE advisor_offline SET OFFLINE;
      CREATE DATABASE advisor_restaurando;
      ALTER DATABASE advisor_restaurando SET RECOVERY FULL;
      BACKUP DATABASE advisor_restaurando TO DISK = N'/var/opt/mssql/data/advisor_restaurando.bak';
      BACKUP LOG advisor_restaurando TO DISK = N'/var/opt/mssql/data/advisor_restaurando.trn' WITH NORECOVERY;
      CREATE LOGIN advisor_semgrant WITH PASSWORD = N'$mon_pw', CHECK_POLICY = OFF;" &&
    git show "HEAD:agent/scripts/grants/sqlserver/sqlserver-$year.sql" |
      docker exec -i "$name" bash -c "cat > /tmp/grant.sql" &&
    docker exec "$name" $sqlcmd -S localhost -U sa -P "$sa_pw" -b -i /tmp/grant.sql \
      -v ADVISOR_LOGIN=advisor_monitor "ADVISOR_PASSWORD=$mon_pw" &&
    echo "login advisor_monitor criado pelo script de GRANT da versão $major" &&
    git archive --format=tar HEAD agent packages/contracts/src/metrics/catalog.ts | docker run --rm -i "${GO_CACHE[@]}" --network host \
      -e CGO_ENABLED=0 -e GOFLAGS=-mod=readonly -e GOTOOLCHAIN=local \
      -e ADVISOR_MSSQL_HOST=127.0.0.1 -e "ADVISOR_MSSQL_PORT=$port" -e ADVISOR_MSSQL_USER=advisor_monitor \
      -e "ADVISOR_MSSQL_PASSWORD=$mon_pw" -e "ADVISOR_MSSQL_SA_PASSWORD=$sa_pw" -e ADVISOR_MSSQL_QS_DB=advisor_qs \
      -e "ADVISOR_MSSQL_MAJOR=$major" \
      -e ADVISOR_AGENT_PLATFORM_URL=https://localhost \
      "$GO_IMAGE" bash -euo pipefail -c '
      mkdir /repo && cd /repo && tar -x && cd agent
      # Diretório de dados novo e vazio, e o binário noutro lugar: nada colide com o que já estiver em /tmp.
      export ADVISOR_AGENT_DATA_DIR="$(mktemp -d)"
      bin="$(mktemp -d)/advisor-agent"
      go build -trimpath -o "$bin" ./cmd/advisor-agent
      ref=0b6f2c1e-6f7a-4c8e-9a51-3d2f4b5c6d7e
      echo "--- db add (login do script de GRANT)"
      printf "%s\n" "$ADVISOR_MSSQL_PASSWORD" | "$bin" db add -config /nao-existe.json -instance-ref $ref \
        -name vm-test -host 127.0.0.1 -port "$ADVISOR_MSSQL_PORT" -user advisor_monitor -password-stdin \
        -trust-server-certificate -interval 15s | tee /tmp/add.out
      grep -q "\[ok      \] sqlserver.query_store" /tmp/add.out
      grep -q "\[ok      \] sqlserver.backups" /tmp/add.out
      for c in performance system transaction_log volumes; do grep -q "\[ok      \] sqlserver.$c" /tmp/add.out; done
      "$bin" db list -config /nao-existe.json
      if grep -rqF "$ADVISOR_MSSQL_PASSWORD" /tmp/add.out "$ADVISOR_AGENT_DATA_DIR/databases.json"; then echo "ERRO: senha em texto"; exit 1; fi
      test "$(stat -c %a "$ADVISOR_AGENT_DATA_DIR/credentials.key")" = 600
      test "$(stat -c %a "$ADVISOR_AGENT_DATA_DIR/databases.json")" = 600
      echo "--- db add (login sem GRANT): deve sair com 3 e mostrar o GRANT"
      set +e
      printf "%s\n" "$ADVISOR_MSSQL_PASSWORD" | "$bin" db add -config /nao-existe.json \
        -instance-ref 11111111-2222-4333-8444-555555555555 -host 127.0.0.1 -port "$ADVISOR_MSSQL_PORT" \
        -user advisor_semgrant -password-stdin -trust-server-certificate > /tmp/semgrant.out
      code=$?
      set -e
      cat /tmp/semgrant.out
      test $code = 3
      grep -q "GRANT CONNECT ANY DATABASE TO \[advisor_semgrant\];" /tmp/semgrant.out
      echo "--- db setup (T-156): cria o login com o acesso do sa, coleta e grava; de novo, recusa"
      setup() { printf "%s\n" "$ADVISOR_MSSQL_SA_PASSWORD" | "$bin" db setup -config /nao-existe.json -engine sqlserver \
        -instance-ref 0193f6c2-7a1b-7c3d-8e4f-00000000000b -name vm-setup -host 127.0.0.1 -port "$ADVISOR_MSSQL_PORT" \
        -admin-password-stdin -yes -no-restart "$@" 2>&1; }
      setup | tee /tmp/setup.out
      grep -q "\[ok      \] sqlserver.backups" /tmp/setup.out
      "$bin" db test -config /nao-existe.json -instance-ref 0193f6c2-7a1b-7c3d-8e4f-00000000000b >/dev/null
      if grep -rqF "$ADVISOR_MSSQL_SA_PASSWORD" /tmp/setup.out "$ADVISOR_AGENT_DATA_DIR"; then echo "ERRO: senha do sa gravada"; exit 1; fi
      code=0; setup >/tmp/setup2.out || code=$?
      test $code = 2
      grep -q "já existe neste SQL Server" /tmp/setup2.out
      setup -reuse-role | grep "cadastrado"
      echo "--- coleta real (go test -tags integration)"
      go test -count=1 -tags integration -run Integration -v ./internal/collectors/sqlserver/'
  } || rc=1
  docker rm -f "$name" >/dev/null 2>&1 || true
  return $rc
}
# --- coletor Oracle (E09-12) ---
# Contêiner oficial gratuito Oracle AI Database 26ai Free (DECISIONS T-104): pull anônimo, sem login
# nem aceite. Pede ~2 GB de RAM: a stack do compose já foi parada no passo do SQL Server, cujos
# contêineres foram removidos; o Oracle sobe sozinho e é removido no fim. Sem a imagem (registro fora,
# rede, disco) ou se ele não ficar saudável, o passo vira SKIP explicado, não FAIL.
ORA_IMAGE="${ORA_IMAGE:-container-registry.oracle.com/database/free:latest}"
ORA_NAME=advisor-oracle-test
ORA_PORT=15210
# Aqui, e não em oracle_prepare: ela roda em $(...), e o valor se perderia no subprocesso.
ORA_SYS_PW="Sys1x$(openssl rand -hex 12)"
oracle_prepare() { # imprime no stdout só o motivo do SKIP; o resto vai para o log
  "${COMPOSE[@]}" stop >/dev/null 2>&1 || true
  docker rm -f "$ORA_NAME" >/dev/null 2>&1 || true
  echo "===== coletor Oracle: preparação =====" >>"$LOG"
  if ! timeout 1800 docker pull "$ORA_IMAGE" >>"$LOG" 2>&1; then
    echo "imagem $ORA_IMAGE indisponível: o pull anônimo falhou (rede, registro ou disco; detalhe no log)"
    return 1
  fi
  echo "memória disponível antes do Oracle: $(free -m | awk '/^Mem:/ {print $7}') MB" >>"$LOG"
  if ! docker run -d --name "$ORA_NAME" -e "ORACLE_PWD=$ORA_SYS_PW" -p "127.0.0.1:$ORA_PORT:1521" "$ORA_IMAGE" >>"$LOG" 2>&1; then
    echo "o contêiner $ORA_IMAGE não iniciou (detalhe no log)"
    return 1
  fi
  local health=""
  # Até 10 min: a primeira subida abre o CDB e a PDB FREEPDB1. Pronto = FREEPDB1 em READ WRITE,
  # consultado direto a cada 2 s (o healthcheck da imagem só atualiza no intervalo dele). O texto
  # vem concatenado para que o eco do comando numa mensagem de erro não conte como pronto.
  for _ in $(seq 1 300); do
    health="$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$ORA_NAME" 2>/dev/null)"
    [[ $health == healthy ]] && return 0
    [[ $health == exited || $health == dead ]] && break
    if docker exec "$ORA_NAME" bash -c "echo \"SELECT 'PDB' || '_OK' FROM v\\\$pdbs WHERE name = 'FREEPDB1' AND open_mode = 'READ WRITE';\" | sqlplus -S -L '/ as sysdba'" 2>/dev/null | grep PDB_OK >/dev/null; then
      return 0
    fi
    sleep 2
  done
  docker logs "$ORA_NAME" 2>&1 | tail -n 25 >>"$LOG"
  echo "o Oracle Free não ficou saudável em 10 min (estado: ${health:-?}; memória disponível: $(free -m | awk '/^Mem:/ {print $7}') MB; logs no log completo)"
  return 1
}
oracle_cleanup() { docker rm -f "$ORA_NAME" >/dev/null 2>&1 || true; }
# Backup do RMAN e rotinas de verdade para a coleta (T-171 a T-173): o banco passa a ARCHIVELOG, o RMAN
# faz nível 0, nível 1 e os arquivos de log, e a FREEPDB1 ganha uma rotina que dá certo, uma que falha,
# uma desativada e uma do DBMS_JOB. $1 = senha do dono das rotinas.
oracle_continuity() {
  docker exec -i "$ORA_NAME" sqlplus -S -L "/ as sysdba" >>"$LOG" 2>&1 <<SQL || return 1
WHENEVER SQLERROR EXIT SQL.SQLCODE
SHUTDOWN IMMEDIATE
STARTUP MOUNT
ALTER DATABASE ARCHIVELOG;
ALTER DATABASE OPEN;
WHENEVER SQLERROR CONTINUE
ALTER PLUGGABLE DATABASE ALL OPEN;
WHENEVER SQLERROR EXIT SQL.SQLCODE
ALTER SYSTEM REGISTER;
ALTER SESSION SET CONTAINER = FREEPDB1;
CREATE USER ADVISOR_ROTINAS IDENTIFIED BY "$1";
GRANT CREATE SESSION, CREATE JOB TO ADVISOR_ROTINAS;
EXIT
SQL
  local what
  for what in "INCREMENTAL LEVEL 0 DATABASE" "INCREMENTAL LEVEL 1 DATABASE" "ARCHIVELOG ALL"; do
    printf "BACKUP %s FORMAT '/tmp/advisor_%%U';\nEXIT;\n" "$what" |
      timeout 900 docker exec -i "$ORA_NAME" rman target / >>"$LOG" 2>&1 || { echo "RMAN falhou: $what (detalhe no log)"; return 1; }
  done
  # Bloco com sleep: espera as duas execuções (até 90 s). A senha vai pela entrada padrão.
  docker exec -i "$ORA_NAME" sqlplus -S /nolog >>"$LOG" 2>&1 <<SQL || return 1
WHENEVER SQLERROR EXIT SQL.SQLCODE
WHENEVER OSERROR EXIT FAILURE
CONNECT ADVISOR_ROTINAS/"$1"@//localhost:1521/FREEPDB1
DECLARE
  n NUMBER;
  PROCEDURE add_job(p_name VARCHAR2, p_block VARCHAR2, p_enabled BOOLEAN) IS
  BEGIN
    DBMS_SCHEDULER.CREATE_JOB(job_name => p_name, job_type => 'PLSQL_BLOCK', job_action => p_block,
      start_date => SYSTIMESTAMP, repeat_interval => 'FREQ=HOURLY', enabled => p_enabled, comments => 'teste');
  END;
BEGIN
  add_job('ADVISOR_CERTA', 'BEGIN NULL; END;', TRUE);
  add_job('ADVISOR_FALHA', 'BEGIN RAISE_APPLICATION_ERROR(-20001, ''falha de teste''); END;', TRUE);
  add_job('ADVISOR_PARADA', 'BEGIN NULL; END;', FALSE);
  DBMS_JOB.SUBMIT(n, 'NULL;', SYSDATE + 1, 'SYSDATE + 1');
  COMMIT;
  FOR i IN 1 .. 90 LOOP
    SELECT COUNT(DISTINCT job_name) INTO n FROM user_scheduler_job_run_details WHERE job_name IN ('ADVISOR_CERTA', 'ADVISOR_FALHA');
    EXIT WHEN n = 2;
    DBMS_SESSION.SLEEP(1);
  END LOOP;
  IF n < 2 THEN RAISE_APPLICATION_ERROR(-20002, 'as rotinas de teste não rodaram'); END IF;
END;
/
EXIT
SQL
  echo "backup do RMAN (nível 0, nível 1 e log) e 4 rotinas de teste prontos"
}
oracle_collector() {
  # 1. o usuário comum C##ADVISOR_MONITOR é criado PELO SCRIPT DE GRANT da 26ai, como SYSDBA no CDB$ROOT;
  # 2. "advisor-agent db add -engine oracle" com ele: versão, CDB/PDB, permissões, coleta de teste → exit 0;
  # 3. um usuário só com CREATE SESSION: "db add" sai com 3 e mostra o GRANT exato que falta;
  # 4. go test -tags integration: coleta real do root e da FREEPDB1, catálogo, escrita recusada, backup do
  #    RMAN e rotinas (oracle_continuity).
  local mon_pw ora_ip; mon_pw="Mon1x$(openssl rand -hex 12)"
  # Pelo IP do contêiner a conexão deixa de ser local: o db setup exige a criptografia nativa do Oracle.
  ora_ip="$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$ORA_NAME")"
  git show "HEAD:agent/scripts/grants/oracle/oracle-23.sql" | docker exec -i "$ORA_NAME" bash -c "cat > /tmp/grant.sql" || return 1
  # Sem acento na conferência: o SQL*Plus do contêiner troca "á" por "??" conforme o NLS_LANG.
  # A senha vai pela entrada padrão (o script a pede com ACCEPT … HIDE), nunca na linha de comando.
  local grant_out; grant_out="$(printf '%s\n' "$mon_pw" | docker exec -i -e NLS_LANG=.AL32UTF8 "$ORA_NAME" sqlplus -S -L "/ as sysdba" @/tmp/grant.sql C##ADVISOR_MONITOR)"
  echo "$grant_out"
  [[ "$grant_out" == *"C##ADVISOR_MONITOR pronto"* ]] || { echo "o script de GRANT não terminou com OK"; return 1; }
  docker exec -i "$ORA_NAME" sqlplus -S -L "/ as sysdba" >/dev/null <<SQL || return 1
WHENEVER SQLERROR EXIT SQL.SQLCODE
CREATE USER C##ADVISOR_SEMGRANT IDENTIFIED BY "$mon_pw" CONTAINER=ALL;
GRANT CREATE SESSION TO C##ADVISOR_SEMGRANT CONTAINER=ALL;
EXIT
SQL
  echo "usuários C##ADVISOR_MONITOR (script de GRANT) e C##ADVISOR_SEMGRANT (só CREATE SESSION) criados"
  oracle_continuity "$mon_pw" || { echo "não foi possível preparar o backup do RMAN e as rotinas (detalhe no log)"; return 1; }
  git archive --format=tar HEAD agent packages/contracts/src/metrics/catalog.ts | docker run --rm -i "${GO_CACHE[@]}" --network host \
    -e CGO_ENABLED=0 -e GOFLAGS=-mod=readonly -e GOTOOLCHAIN=local \
    -e ADVISOR_ORA_HOST=127.0.0.1 -e "ADVISOR_ORA_PORT=$ORA_PORT" -e ADVISOR_ORA_SERVICE=FREE \
    -e ADVISOR_ORA_USER=C##ADVISOR_MONITOR -e "ADVISOR_ORA_PASSWORD=$mon_pw" -e ADVISOR_ORA_MAJOR=23 \
    -e ADVISOR_ORA_PDB=FREEPDB1 -e ADVISOR_AGENT_PLATFORM_URL=https://localhost \
    -e "ADVISOR_ORA_SYS_PASSWORD=$ORA_SYS_PW" -e "ADVISOR_ORA_IP=$ora_ip" \
    "$GO_IMAGE" bash -euo pipefail -c '
    mkdir /repo && cd /repo && tar -x && cd agent
    export ADVISOR_AGENT_DATA_DIR="$(mktemp -d)"
    bin="$(mktemp -d)/advisor-agent"
    go build -trimpath -o "$bin" ./cmd/advisor-agent
    ref=5d1c3b2a-0f9e-4d8c-8b7a-6e5f4d3c2b1a
    echo "--- db add (usuário do script de GRANT)"
    printf "%s\n" "$ADVISOR_ORA_PASSWORD" | "$bin" db add -config /nao-existe.json -engine oracle -instance-ref $ref \
      -name vm-test -host 127.0.0.1 -port "$ADVISOR_ORA_PORT" -service FREE -user "$ADVISOR_ORA_USER" -password-stdin \
      -interval 15s | tee /tmp/add.out
    grep -q "Oracle 26ai" /tmp/add.out
    grep -q "FREEPDB1" /tmp/add.out
    grep -q "\[ok      \] oracle.query_stats" /tmp/add.out
    grep -q "\[ok      \] oracle.tablespaces" /tmp/add.out
    for id in rman standby routines; do grep -q "\[ok      \] oracle.$id" /tmp/add.out; done
    "$bin" db list -config /nao-existe.json | grep "127.0.0.1:$ADVISOR_ORA_PORT/FREE" >/dev/null
    if grep -rqF "$ADVISOR_ORA_PASSWORD" /tmp/add.out "$ADVISOR_AGENT_DATA_DIR/databases.json"; then echo "ERRO: senha em texto"; exit 1; fi
    test "$(stat -c %a "$ADVISOR_AGENT_DATA_DIR/databases.json")" = 600
    echo "--- db add (usuário sem GRANT): deve sair com 3 e mostrar o GRANT"
    set +e
    printf "%s\n" "$ADVISOR_ORA_PASSWORD" | "$bin" db add -config /nao-existe.json -engine oracle \
      -instance-ref 11111111-2222-4333-8444-5555555555c1 -host 127.0.0.1 -port "$ADVISOR_ORA_PORT" -service FREE \
      -user C##ADVISOR_SEMGRANT -password-stdin > /tmp/semgrant.out
    code=$?
    set -e
    cat /tmp/semgrant.out
    test $code = 3
    grep -qF "GRANT SELECT ON SYS.V_\$SESSION TO \"C##ADVISOR_SEMGRANT\"" /tmp/semgrant.out
    if grep -qF "$ADVISOR_ORA_PASSWORD" /tmp/semgrant.out; then echo "ERRO: senha em texto"; exit 1; fi
    echo "--- db setup (T-156): cria o usuário com o acesso do SYS, coleta e grava; de novo, recusa"
    setup() { printf "%s\n" "$ADVISOR_ORA_SYS_PASSWORD" | "$bin" db setup -config /nao-existe.json -engine oracle \
      -instance-ref 0193f6c2-7a1b-7c3d-8e4f-00000000000c -name vm-setup -admin-password-stdin -yes -no-restart "$@" 2>&1; }
    setup -host 127.0.0.1 -port "$ADVISOR_ORA_PORT" -service FREE | tee /tmp/setup.out
    grep -q "\[ok      \] oracle.tablespaces" /tmp/setup.out
    if grep -rqF "$ADVISOR_ORA_SYS_PASSWORD" /tmp/setup.out "$ADVISOR_AGENT_DATA_DIR"; then echo "ERRO: senha do SYS gravada"; exit 1; fi
    code=0; setup -host 127.0.0.1 -port "$ADVISOR_ORA_PORT" -service FREE >/tmp/setup2.out || code=$?
    test $code = 2
    grep -q "já existe neste Oracle" /tmp/setup2.out
    echo "--- db setup pela rede (criptografia nativa exigida) e entrando por uma PDB"
    setup -host "$ADVISOR_ORA_IP" -port 1521 -service FREEPDB1 -user C##ADVISOR_PDB | tee /tmp/setup3.out
    grep -q "contêiner FREEPDB1" /tmp/setup3.out
    echo "--- coleta real (go test -tags integration)"
    go test -count=1 -tags integration -run Integration -v ./internal/collectors/oracle/'
}
postgresql_collector() {
  # Coletor PostgreSQL (E09-13, D-14). Duas instâncias:
  #   1. o PostgreSQL da VM (17), compartilhado com outro app: papel advisor_monitor criado PELO
  #      SCRIPT DE GRANT da versão, "db add" e uma coleta de cada ciclo no banco advisor_dev —
  #      só leitura e nada que pese (sem carga, sem papel extra);
  #   2. o contêiner oficial postgres na versão mínima provisória (15, P-27 / DECISIONS T-67), com
  #      pg_stat_statements carregado pelo "cliente": GRANT por script, login sem GRANT (exit 3 com
  #      o GRANT exato) e coleta real com carga entre as leituras.
  local rc=0
  postgresql_collector_vm || rc=1
  postgresql_collector_container 15 15432 || rc=1
  return $rc
}
postgresql_collector_vm() {
  local envf=infrastructure/docker/.env
  set -a; . "$envf"; set +a
  if ! grep -Eq '^ADVISOR_MONITOR_PASSWORD=[0-9a-f]{32,}$' "$envf"; then
    sed -i '/^ADVISOR_MONITOR_PASSWORD=/d' "$envf"
    echo "ADVISOR_MONITOR_PASSWORD=$(openssl rand -hex 24)" >>"$envf"
    echo "ADVISOR_MONITOR_PASSWORD gerado e gravado em $envf"
    set -a; . "$envf"; set +a
  fi
  local host="${PGHOST:-127.0.0.1}" port="${PGPORT:-5432}" num major grant
  num="$(PGPASSWORD="$ADVISOR_MIGRATOR_PASSWORD" psql -h "$host" -p "$port" -U advisor_migrator -d advisor_dev \
    -X -Atc 'show server_version_num')" || return 1
  major=$((num / 10000))
  grant="agent/scripts/grants/postgresql/postgresql-$major.sql"
  echo "== PostgreSQL da VM: versão $major, banco advisor_dev =="
  [[ -f "$grant" ]] || { echo "sem script de GRANT para a versão $major"; return 1; }
  # A senha vai pela entrada do psql (\set), não pela linha de comando (visível no ps).
  if sudo -n -u postgres true 2>/dev/null; then
    { printf '\\set ADVISOR_PASSWORD %s\n' "$ADVISOR_MONITOR_PASSWORD"; git show "HEAD:$grant"; } |
      sudo -n -u postgres psql -X -q -v ON_ERROR_STOP=1 -v ADVISOR_LOGIN=advisor_monitor \
        -v ADVISOR_DATABASE=advisor_dev -f - ||
      { echo "script de GRANT falhou: db add e coleta não rodaram"; return 1; }
    echo "papel advisor_monitor criado/atualizado pelo script de GRANT ($grant)"
  elif PGPASSWORD="$ADVISOR_MONITOR_PASSWORD" psql -h "$host" -p "$port" -U advisor_monitor -d advisor_dev \
      -X -Atc 'select 1' >/dev/null 2>&1; then
    echo "sem sudo sem senha: usando o advisor_monitor já criado pelo script de GRANT"
  else
    echo "Crie o papel uma vez, como root (é o mesmo script que o cliente roda):"
    echo "  set -a; . infrastructure/docker/.env; set +a"
    echo "  sudo -u postgres psql -v ADVISOR_LOGIN=advisor_monitor -v ADVISOR_PASSWORD=\"\$ADVISOR_MONITOR_PASSWORD\" \\"
    echo "    -v ADVISOR_DATABASE=advisor_dev -f $grant"
    echo "(se o login for recusado por 'ident', o pg_hba.conf precisa aceitar scram-sha-256 em 127.0.0.1)"
    return 1
  fi
  ADVISOR_PG_PASSWORD="$ADVISOR_MONITOR_PASSWORD" ADVISOR_PG_ADMIN_PASSWORD="" \
    postgresql_collector_go "$host" "$port" advisor_dev "$major" 0 ""
}
postgresql_collector_container() {
  local major="$1" port="$2" name="advisor-pg-test-$1" adm_pw mon_pw
  adm_pw="$(openssl rand -hex 16)"; mon_pw="$(openssl rand -hex 16)"
  echo "== contêiner postgres:$major (versão mínima provisória) =="
  docker rm -f "$name" >/dev/null 2>&1 || true
  docker run -d --name "$name" -e "POSTGRES_PASSWORD=$adm_pw" -p "127.0.0.1:$port:5432" "postgres:$major" \
    -c shared_preload_libraries=pg_stat_statements >/dev/null || return 1
  local ok=0
  for _ in $(seq 1 60); do
    # pg_isready responde antes do reinício do fim do initdb: confirma com uma consulta pela rede.
    if docker exec -e "PGPASSWORD=$adm_pw" "$name" psql -h 127.0.0.1 -U postgres -X -Atc 'select 1' >/dev/null 2>&1; then
      ok=1; break
    fi
    sleep 2
  done
  [[ $ok == 1 ]] || { echo "postgres:$major não subiu"; docker logs --tail 30 "$name"; docker rm -f "$name" >/dev/null; return 1; }
  local rc=0
  {
    docker exec "$name" psql -U postgres -X -q -v ON_ERROR_STOP=1 \
      -c "CREATE EXTENSION pg_stat_statements" \
      -c "CREATE ROLE advisor_semgrant LOGIN PASSWORD '$mon_pw'" &&
    echo "\"cliente\" instalou o pg_stat_statements (o agente nunca instala)" &&
    { printf '\\set ADVISOR_PASSWORD %s\n' "$mon_pw"; git show "HEAD:agent/scripts/grants/postgresql/postgresql-$major.sql"; } |
      docker exec -i "$name" psql -U postgres -X -q -v ON_ERROR_STOP=1 -v ADVISOR_LOGIN=advisor_monitor \
        -v ADVISOR_DATABASE=postgres -f - &&
    echo "papel advisor_monitor criado pelo script de GRANT da versão $major" &&
    ADVISOR_PG_PASSWORD="$mon_pw" ADVISOR_PG_ADMIN_PASSWORD="$adm_pw" \
      postgresql_collector_go 127.0.0.1 "$port" postgres "$major" 1 advisor_semgrant
  } || { rc=1; echo "postgres:$major: o passo parou no primeiro erro (acima); o que vem depois não rodou"; }
  docker rm -f "$name" >/dev/null 2>&1 || true
  return $rc
}
postgresql_setup() {
  # db setup (T-122) num postgres:17 isolado: sem porta publicada, sem montar nada da VM, e o agente
  # roda DENTRO do contêiner. O PostgreSQL da VM (compartilhado) nunca é alcançado. O contêiner sobe
  # com peer no socket e scram-sha-256 na rede, como nos pacotes, e com log_statement=all.
  local name="advisor-pg-setup-test" tmp rc=0
  tmp="$(mktemp -d)"
  docker rm -f "$name" >/dev/null 2>&1 || true
  git archive --format=tar HEAD agent packages/contracts/src/metrics/catalog.ts | docker run --rm -i "${GO_CACHE[@]}" \
    -e CGO_ENABLED=0 -e GOFLAGS=-mod=readonly -e GOTOOLCHAIN=local "$GO_IMAGE" bash -euo pipefail -c '
    mkdir /repo && cd /repo && tar -x && cd agent
    go build -trimpath -o /tmp/advisor-agent ./cmd/advisor-agent && cat /tmp/advisor-agent' >"$tmp/advisor-agent" &&
    docker run -d --name "$name" -e "POSTGRES_PASSWORD=$(openssl rand -hex 16)" \
      -e POSTGRES_INITDB_ARGS="--auth-local=peer --auth-host=scram-sha-256" postgres:17 -c log_statement=all >/dev/null ||
    { rm -rf "$tmp"; docker rm -f "$name" >/dev/null 2>&1; return 1; }
  local ok=0
  for _ in $(seq 1 60); do
    # Durante o initdb o servidor provisório só escuta no socket: a rede confirma o definitivo.
    if docker exec "$name" pg_isready -q -h 127.0.0.1; then ok=1; break; fi
    sleep 1
  done
  if [[ $ok != 1 ]]; then echo "postgres:17 não subiu"; docker logs --tail 30 "$name"; rc=1
  else
    chmod 755 "$tmp/advisor-agent"
    docker cp "$tmp/advisor-agent" "$name:/usr/local/bin/advisor-agent" >/dev/null 2>&1 &&
      docker exec -i -e ADVISOR_AGENT_PLATFORM_URL=https://localhost -e ADVISOR_AGENT_DATA_DIR=/var/lib/advisor-agent \
        "$name" bash -euo pipefail <<'SETUP' || rc=1
mkdir -m 700 /var/lib/advisor-agent
hba=/var/lib/postgresql/data/pg_hba.conf
sql() { setpriv --reuid=postgres --regid=postgres --clear-groups psql -X -Atq -v ON_ERROR_STOP=1 -c "$1"; }
setup() { advisor-agent db setup -config /nao-existe.json -engine postgresql -name vm-test -yes "$@" </dev/null; }
hash() { sql "SELECT md5(rolpassword) FROM pg_authid WHERE rolname = 'advisor_agent'"; }
antes="$(md5sum <$hba)"
echo "--- db setup: papel novo, coleta real e credencial gravada"
setup -instance-ref 0193f6c2-7a1b-7c3d-8e4f-00000000000a -no-restart | tee /tmp/s1.out
grep -qF "[ok      ] pg_monitor" /tmp/s1.out
grep -qF "[ok      ] postgresql.sessions" /tmp/s1.out
advisor-agent db test -config /nao-existe.json -instance-ref 0193f6c2-7a1b-7c3d-8e4f-00000000000a >/dev/null
test "$(stat -c %a /var/lib/advisor-agent/databases.json)" = 600
test "$(sql "SELECT rolsuper OR rolcreaterole OR rolcreatedb OR rolbypassrls FROM pg_roles WHERE rolname = 'advisor_agent'")" = f
test "$(sql "SELECT rolpassword LIKE 'SCRAM-SHA-256\$4096:%' FROM pg_authid WHERE rolname = 'advisor_agent'")" = t
echo "--- de novo: recusa e não troca a senha"
h="$(hash)"
code=0; setup -instance-ref 11111111-2222-4333-8444-555555555555 -no-restart || code=$?
test $code = 2
test "$(hash)" = "$h"
echo "--- pg_hba.conf recusa o login por senha: apaga o papel criado e sai com 1"
sed -i '1i host all advisor_recusa all reject' $hba
sql "SELECT pg_reload_conf()" >/dev/null
sleep 1
code=0; setup -instance-ref 11111111-2222-4333-8444-555555555555 -user advisor_recusa -no-restart || code=$?
test $code = 1
test "$(sql "SELECT count(*) FROM pg_roles WHERE rolname = 'advisor_recusa'")" = 0
echo "--- com -allow-pg-hba: acrescenta a linha, guarda a cópia e conecta, sem mudar dono nem permissão"
recusando="$(md5sum <$hba)"; modo="$(stat -c '%U %a' $hba)"
setup -instance-ref 11111111-2222-4333-8444-555555555555 -user advisor_recusa -no-restart -allow-pg-hba
test "$(grep -c '^host  postgres  advisor_recusa  127.0.0.1/32  scram-sha-256$' $hba)" = 1
test "$(stat -c '%U %a' $hba)" = "$modo"
test "$(md5sum <"$(ls $hba.advisor-*)")" = "$recusando"
cat "$(ls $hba.advisor-*)" >$hba
sed -i 1d $hba
test "$(md5sum <$hba)" = "$antes"
echo "--- socket que pede senha (scram-sha-256 no local): usa a do administrador, sem gravar"
cp -p $hba /tmp/hba.antes
sed -i 's/^local\(.*\)peer/local\1scram-sha-256/' $hba
sql "SELECT pg_reload_conf()" >/dev/null
sleep 1
printf '%s\n' "$POSTGRES_PASSWORD" | advisor-agent db setup -config /nao-existe.json -engine postgresql -name vm-test -yes \
  -instance-ref 11111111-2222-4333-8444-555555555556 -user advisor_senha -admin-password-stdin -no-restart 2>&1 | tee /tmp/s4.out
grep -q "com a senha de postgres" /tmp/s4.out
if grep -rqF "$POSTGRES_PASSWORD" /tmp/s4.out /var/lib/advisor-agent; then echo "ERRO: senha do administrador gravada"; exit 1; fi
cat /tmp/hba.antes >$hba
setpriv --reuid=postgres --regid=postgres --clear-groups /usr/lib/postgresql/17/bin/pg_ctl reload -s
sleep 1
echo "--- sem root: recusa"
code=0; setpriv --reuid=postgres --regid=postgres --clear-groups env ADVISOR_AGENT_DATA_DIR=/tmp/x \
  advisor-agent db setup -config /nao-existe.json -engine postgresql -instance-ref 11111111-2222-4333-8444-555555555555 -yes || code=$?
test $code = 2
echo "db setup: ok"
SETUP
    # log_statement=all: toda senha de papel no log do servidor tem de ser o verificador SCRAM.
    docker logs "$name" >"$tmp/pg.log" 2>&1
    grep -q "PASSWORD 'SCRAM-SHA-256" "$tmp/pg.log" || { echo "o log do servidor não mostra o ALTER ROLE com o verificador"; rc=1; }
    if [[ -n "$(grep "CONNECTION LIMIT 5 PASSWORD '" "$tmp/pg.log" | grep -v "PASSWORD 'SCRAM-SHA-256")" ]]; then
      echo "ERRO: senha em texto no log do servidor"; rc=1
    fi
  fi
  docker rm -f "$name" >/dev/null 2>&1 || true
  rm -rf "$tmp"
  return $rc
}
postgresql_blocking() {
  # Quem causa o bloqueio (T-123): sessão ociosa com a transação aberta e 4 esperando, como no
  # "lab.sh run locks", e uma transação preparada. Cria tabela, papel e bloqueios: só neste postgres:17
  # isolado, sem porta publicada; o teste entra na rede DELE, então 127.0.0.1:5432 nunca é o da VM.
  local name="advisor-pg-blocking-test" ADVISOR_PG_PASSWORD ADVISOR_PG_ADMIN_PASSWORD rc=0 ok=0
  ADVISOR_PG_PASSWORD="$(openssl rand -hex 16)"; ADVISOR_PG_ADMIN_PASSWORD="$(openssl rand -hex 16)"
  export ADVISOR_PG_PASSWORD ADVISOR_PG_ADMIN_PASSWORD
  docker rm -f "$name" >/dev/null 2>&1 || true
  POSTGRES_PASSWORD="$ADVISOR_PG_ADMIN_PASSWORD" docker run -d --name "$name" -e POSTGRES_PASSWORD postgres:17 \
    -c max_prepared_transactions=2 >/dev/null || return 1
  for _ in $(seq 1 60); do
    # Durante o initdb o servidor provisório só escuta no socket: a rede confirma o definitivo.
    if docker exec "$name" pg_isready -q -h 127.0.0.1; then ok=1; break; fi
    sleep 1
  done
  if [[ $ok != 1 ]]; then echo "postgres:17 não subiu"; docker logs --tail 30 "$name"; rc=1
  else
    { printf '\\set ADVISOR_PASSWORD %s\n' "$ADVISOR_PG_PASSWORD"; git show HEAD:agent/scripts/grants/postgresql/postgresql-17.sql; } |
      docker exec -i "$name" psql -U postgres -X -q -v ON_ERROR_STOP=1 -v ADVISOR_LOGIN=advisor_monitor \
        -v ADVISOR_DATABASE=postgres -f - &&
      git archive --format=tar HEAD agent packages/contracts/src/metrics/catalog.ts | docker run --rm -i "${GO_CACHE[@]}" \
        --network "container:$name" -e CGO_ENABLED=0 -e GOFLAGS=-mod=readonly -e GOTOOLCHAIN=local \
        -e ADVISOR_PG_PASSWORD -e ADVISOR_PG_ADMIN_PASSWORD "$GO_IMAGE" bash -euo pipefail -c '
        mkdir /repo && cd /repo && tar -x && cd agent
        go test -count=1 -timeout 5m -tags blocking -run TestBlockingRealPostgreSQL -v ./internal/collectors/postgresql/' || rc=1
  fi
  docker rm -f "$name" >/dev/null 2>&1 || true
  return $rc
}
postgresql_collector_go() { # host porta banco major expect_pgss papel_sem_grant (senhas pelo ambiente)
  export ADVISOR_PG_PASSWORD ADVISOR_PG_ADMIN_PASSWORD
  git archive --format=tar HEAD agent packages/contracts/src/metrics/catalog.ts | docker run --rm -i "${GO_CACHE[@]}" --network host \
    -e CGO_ENABLED=0 -e GOFLAGS=-mod=readonly -e GOTOOLCHAIN=local \
    -e "ADVISOR_PG_HOST=$1" -e "ADVISOR_PG_PORT=$2" -e "ADVISOR_PG_DATABASE=$3" -e ADVISOR_PG_USER=advisor_monitor \
    -e ADVISOR_PG_PASSWORD -e ADVISOR_PG_ADMIN_PASSWORD -e "ADVISOR_PG_MAJOR=$4" -e "ADVISOR_PG_EXPECT_PGSS=$5" \
    -e "ADVISOR_PG_SEMGRANT=$6" \
    -e ADVISOR_AGENT_PLATFORM_URL=https://localhost \
    "$GO_IMAGE" bash -euo pipefail -c '
    mkdir /repo && cd /repo && tar -x && cd agent
    # Diretório de dados novo e vazio, e o binário noutro lugar: nada colide com o que já estiver em /tmp.
    export ADVISOR_AGENT_DATA_DIR="$(mktemp -d)"
    bin="$(mktemp -d)/advisor-agent"
    go build -trimpath -o "$bin" ./cmd/advisor-agent
    ref=0193f6c2-7a1b-7c3d-8e4f-00000000000a
    echo "--- db add (papel do script de GRANT)"
    printf "%s\n" "$ADVISOR_PG_PASSWORD" | "$bin" db add -config /nao-existe.json -engine postgresql \
      -instance-ref $ref -name vm-test -host "$ADVISOR_PG_HOST" -port "$ADVISOR_PG_PORT" \
      -database "$ADVISOR_PG_DATABASE" -user advisor_monitor -password-stdin -interval 15s | tee /tmp/add.out
    grep -q "\[ok      \] postgresql.sessions" /tmp/add.out
    grep -q "\[ok      \] pg_monitor" /tmp/add.out
    if [ "$ADVISOR_PG_EXPECT_PGSS" = 1 ]; then grep -q "\[ok      \] postgresql.statements" /tmp/add.out; fi
    "$bin" db list -config /nao-existe.json
    if grep -rqF "$ADVISOR_PG_PASSWORD" /tmp/add.out "$ADVISOR_AGENT_DATA_DIR/databases.json"; then echo "ERRO: senha em texto"; exit 1; fi
    test "$(stat -c %a "$ADVISOR_AGENT_DATA_DIR/databases.json")" = 600
    test "$(stat -c %a "$ADVISOR_AGENT_DATA_DIR/credentials.key")" = 600
    if [ -n "$ADVISOR_PG_SEMGRANT" ]; then
      echo "--- db add (papel sem GRANT): deve sair com 3 e mostrar o GRANT"
      set +e
      printf "%s\n" "$ADVISOR_PG_PASSWORD" | "$bin" db add -config /nao-existe.json -engine postgresql \
        -instance-ref 11111111-2222-4333-8444-555555555555 -host "$ADVISOR_PG_HOST" -port "$ADVISOR_PG_PORT" \
        -database "$ADVISOR_PG_DATABASE" -user "$ADVISOR_PG_SEMGRANT" -password-stdin > /tmp/semgrant.out
      code=$?
      set -e
      cat /tmp/semgrant.out
      test $code = 3
      grep -qF "GRANT pg_monitor TO \"$ADVISOR_PG_SEMGRANT\";" /tmp/semgrant.out
    fi
    echo "--- coleta real (go test -tags integration)"
    go test -count=1 -tags integration -run Integration -v ./internal/collectors/postgresql/'
}
integration_tests() {
  # Testes de integração contra o PostgreSQL da VM (banco advisor_test, recriado a cada execução).
  # Os testes que precisam de Redis ficam "skipped" aqui (sem REDIS_URL): ver redis_integration_tests.
  # --network host: o contêiner alcança o PostgreSQL em 127.0.0.1 como o próprio host.
  set -a; . infrastructure/docker/.env; set +a
  git archive --format=tar HEAD | docker run --rm -i "${PNPM_CACHE[@]}" --network host \
    -e PGHOST="${PGHOST:-127.0.0.1}" -e PGPORT="${PGPORT:-5432}" -e ADVISOR_TEST_DB=advisor_test \
    -e ADVISOR_MIGRATOR_PASSWORD -e ADVISOR_APP_PASSWORD \
    "$NODE_IMAGE" bash -euo pipefail -c "
    mkdir /repo && cd /repo && tar -x
    npm i -g pnpm@${PNPM_VERSION} >/dev/null 2>&1
    pnpm install --frozen-lockfile
    pnpm test:integration"
}
redis_integration_tests() {
  # O Redis do compose não publica porta e a rede advisor-dev_backend é interna (sem internet);
  # um contêiner também não pode usar --network host junto com outra rede. Solução mais simples:
  # o contêiner de testes nasce na rede padrão (bridge, com internet para o pnpm install) e é
  # conectado TAMBÉM à advisor-dev_backend antes de iniciar; lá o nome "redis" resolve pelo DNS
  # do Docker. Os testes usam prefixo de chaves aleatório: não disputam jobs com o worker do compose.
  set -a; . infrastructure/docker/.env; set +a
  local cid
  cid="$(REDIS_URL="redis://:${REDIS_PASSWORD}@redis:6379" docker create -i --rm "${PNPM_CACHE[@]}" -e REDIS_URL "$NODE_IMAGE" \
    bash -euo pipefail -c "
      mkdir /repo && cd /repo && tar -x
      npm i -g pnpm@${PNPM_VERSION} >/dev/null 2>&1
      pnpm install --frozen-lockfile
      node scripts/turbo.mjs run test:integration --filter @advisor/notifications --filter @advisor/worker")" ||
    return 1
  docker network connect advisor-dev_backend "$cid" || { docker rm -f "$cid"; return 1; }
  git archive --format=tar HEAD | docker start -ai "$cid"
}
traefik_bind() {
  local bind; bind="$(grep -E '^TRAEFIK_BIND=' infrastructure/docker/.env | cut -d= -f2)"
  echo "${bind:-127.0.0.1:8080}"
}
api_restart() { # api_restart [VAR=valor...]: recria ou religa só a api e espera o Traefik entregá-la
  # "saudável" no compose não basta: o Traefik leva alguns segundos para enxergar o contêiner
  # recriado e até lá responde 404. /api/v1/me sem sessão → 401 quando a api atende pela rota.
  # Lê o .env de novo: valor antigo exportado por um passo anterior venceria o do arquivo.
  set -a; . infrastructure/docker/.env; set +a
  env "$@" "${COMPOSE[@]}" up -d --no-deps --wait --wait-timeout 180 api >/dev/null 2>&1 || return 1
  local bind code="" _; bind="$(traefik_bind)"
  for _ in $(seq 1 60); do
    code="$(curl -s -o /dev/null --max-time 5 -w '%{http_code}' -H 'Host: app.localhost' "http://${bind}/api/v1/me")"
    [[ "$code" == 401 ]] && return 0
    sleep 1
  done
  echo "api saudável, mas o Traefik não a entregou em 60 s (/api/v1/me → $code)"; return 1
}
postgres_from_containers() {
  # API e migrations rodam em contêiner e falam com o PostgreSQL da VM via host.docker.internal.
  set -a; . infrastructure/docker/.env; set +a
  if docker run --rm --add-host host.docker.internal:host-gateway "$NODE_IMAGE" node -e "
      const s = require('net').connect(${PGPORT:-5432}, 'host.docker.internal');
      s.on('connect', () => process.exit(0)); s.on('error', () => process.exit(1));
      setTimeout(() => process.exit(1), 5000);"; then
    echo "PostgreSQL acessível em host.docker.internal:${PGPORT:-5432}"
  else
    echo "Os contêineres não alcançam o PostgreSQL da VM. Rode uma vez, como root:"
    echo "  bash scripts/vm/allow-docker-postgres.sh"
    return 1
  fi
}
# Build das imagens de dev em grupos (T-118): a VM tem 3,6 GB e dois builds do Next ao mesmo tempo
# pressionam a memória. Grupos separados por espaço, serviços de um grupo por vírgula (rodam juntos).
COMPOSE_BUILD_GROUPS="${VM_TEST_BUILD_GROUPS:-api,worker app marketing}"
compose_build() {
  local group
  for group in $COMPOSE_BUILD_GROUPS; do
    echo "==> build: ${group//,/ }"
    # shellcheck disable=SC2086 # lista de serviços
    "${COMPOSE[@]}" build "${BUILD_NO_CACHE[@]}" ${group//,/ } || return 1
  done
}
compose_up() {
  compose_build || return 1
  "${COMPOSE[@]}" up -d --wait --wait-timeout 300 && return 0
  "${COMPOSE[@]}" ps
  "${COMPOSE[@]}" logs --tail 20 api app
  return 1
}
migrations() {
  local out; out="$("${COMPOSE[@]}" run --rm migrate 2>&1)"; local rc=$?
  echo "$out"
  if [[ $rc -ne 0 && "$out" == *"pg_hba.conf"* ]]; then
    echo "O PostgreSQL recusou advisor_migrator vindo do Docker (pg_hba). Rode uma vez, como root:"
    echo "  bash scripts/vm/allow-docker-postgres.sh   # só acrescenta; não mexe em regras existentes"
  fi
  return $rc
}
app_route() {
  # App (S1-17) e API na mesma origem: app.localhost e app.localhost/api/*.
  local bind page; bind="$(traefik_bind)"
  page="$(curl -fsS -H 'Host: app.localhost' "http://${bind}/entrar")" || return 1
  [[ "$page" == *'lang="pt-BR"'* ]] || return 1
  local code; code="$(curl -sS -o /dev/null -w '%{http_code}' -H 'Host: app.localhost' "http://${bind}/api/v1/me")"
  echo "app ok; /api/v1/me sem sessão → $code"
  [[ "$code" == "401" ]] && return 0
  echo "--- diagnóstico: cabeçalhos via Traefik (X-Request-Id = API; x-nextjs/Vary RSC = app) ---"
  curl -sS -o /dev/null -D - -H 'Host: app.localhost' "http://${bind}/api/v1/me"
  echo "--- diagnóstico: API direto no contêiner (sem Traefik) ---"
  "${COMPOSE[@]}" exec -T api node -e "fetch('http://127.0.0.1:3000/api/v1/me').then(r => console.log('status', r.status, 'request-id', r.headers.get('x-request-id'))).catch(e => console.log('erro', e.message))"
  echo "--- diagnóstico: erros do Traefik ---"
  "${COMPOSE[@]}" logs --no-log-prefix traefik 2>&1 | grep -iE '"level":"(error|warn)"' | tail -n 15
  echo "--- diagnóstico: últimas linhas da API ---"
  "${COMPOSE[@]}" logs --no-log-prefix --tail 15 api
  return 1
}
app_flow() {
  # Fluxo real ponta a ponta: cadastro → e-mail (outbox do worker) → verificação → login →
  # criar organização → listar membros. Tudo pelo Traefik, como o navegador faria.
  local bind port host jar email token csrf org
  bind="$(traefik_bind)"; port="${bind##*:}"; host="${bind%:*}"
  jar="$(mktemp)"; email="vmtest-$(date +%s)@exemplo.test"
  local c=(curl -fsS --resolve "app.localhost:${port}:${host}" -b "$jar" -c "$jar" -H 'Content-Type: application/json')
  local base="http://app.localhost:${port}/api/v1"
  "${c[@]}" -X POST "$base/auth/register" -d "{\"email\":\"$email\",\"password\":\"senha-de-teste-vm\",\"name\":\"VM Test\"}" >/dev/null || return 1
  echo "cadastro: $email"
  local _
  for _ in $(seq 1 30); do
    token="$("${COMPOSE[@]}" exec -T worker sh -c "grep -l '\"$email\"' /var/lib/advisor/email-outbox/*.json 2>/dev/null | head -n1 | xargs -r cat" \
      | grep -o 'token=[A-Za-z0-9_-]*' | head -n1 | cut -d= -f2)"
    [[ -n "$token" ]] && break
    sleep 1
  done
  [[ -n "$token" ]] || { echo "e-mail de verificação não chegou ao outbox do worker"; return 1; }
  echo "e-mail de verificação entregue pelo worker"
  "${c[@]}" -X POST "$base/auth/verify-email" -d "{\"token\":\"$token\"}" >/dev/null || return 1
  "${c[@]}" -X POST "$base/auth/login" -d "{\"email\":\"$email\",\"password\":\"senha-de-teste-vm\"}" >/dev/null || return 1
  csrf="$(awk '$6 == "adv_csrf" {print $7}' "$jar")"
  [[ -n "$csrf" ]] || { echo "cookie adv_csrf não recebido"; return 1; }
  echo "login ok (cookies de sessão + CSRF)"
  org="$("${c[@]}" -X POST "$base/orgs" -H "X-CSRF-Token: $csrf" -d '{"name":"Empresa VM Test"}' | grep -o '"id":"[^"]*"' | head -n1 | cut -d'"' -f4)"
  [[ -n "$org" ]] || { echo "falha ao criar organização"; return 1; }
  echo "organização criada: $org"
  local members; members="$("${c[@]}" "$base/orgs/$org/members")" || return 1
  [[ "$members" == *"$email"* ]] || return 1
  echo "membros ok; sem CSRF a escrita é recusada:"
  local code; code="$("${c[@]/-fsS/-sS}" -o /dev/null -w '%{http_code}' -X PATCH "$base/orgs/$org" -d '{"name":"Sem CSRF"}')"
  echo "  PATCH sem X-CSRF-Token → $code"
  # Sessões (E01-22): um segundo login abre outra sessão; "sair dos outros aparelhos" encerra só ela.
  curl -fsS --resolve "app.localhost:${port}:${host}" -H 'Content-Type: application/json' -o /dev/null \
    -X POST "$base/auth/login" -d "{\"email\":\"$email\",\"password\":\"senha-de-teste-vm\"}" || return 1
  local sessions; sessions="$("${c[@]}" "$base/me/sessions")" || return 1
  [[ "$(grep -o '"current":' <<<"$sessions" | wc -l)" -eq 2 && "$sessions" == *'"current":true'* ]] \
    || { echo "sessões: esperava 2, sendo uma a atual: $sessions"; return 1; }
  local others; others="$("${c[@]}" -X POST "$base/me/sessions/revoke-others" -H "X-CSRF-Token: $csrf")" || return 1
  [[ "$others" == '{"revoked":1}' ]] || { echo "sair dos outros aparelhos: $others"; return 1; }
  echo "sessões: 2 abertas; sair dos outros aparelhos encerrou 1 e manteve a atual"
  # Entrada do túnel (8081): a mesma sessão sai com cookies Secure (COOKIE_SECURE=auto).
  local tunnel; tunnel="$(grep -E '^TRAEFIK_TUNNEL_BIND=' infrastructure/docker/.env | cut -d= -f2)"
  tunnel="${tunnel:-127.0.0.1:8081}"
  local hdr; hdr="$(curl -sS -o /dev/null -D - -H 'Host: app.localhost' -H 'Content-Type: application/json' \
    -X POST "http://${tunnel}/api/v1/auth/login" -d "{\"email\":\"$email\",\"password\":\"senha-de-teste-vm\"}")"
  rm -f "$jar"
  [[ "$code" == "403" ]] || return 1
  if grep -i '^set-cookie: __Host-adv_access=' <<<"$hdr" | grep -qi 'secure'; then
    echo "entrada do túnel: cookies com Secure e prefixo __Host-"
  else
    echo "entrada do túnel: cookie __Host-adv_access (Secure) não recebido"; return 1
  fi
  if grep -qi '^x-robots-tag: noindex' <<<"$hdr"; then
    echo "entrada do túnel: X-Robots-Tag noindex"
  else
    echo "entrada do túnel: falta X-Robots-Tag noindex"; return 1
  fi
  # Redefinição de senha (E01-21): pedido → e-mail no outbox → nova senha → login com ela.
  local plain=(curl -fsS --resolve "app.localhost:${port}:${host}" -H 'Content-Type: application/json')
  "${plain[@]}" -X POST "$base/auth/password/forgot" -d "{\"email\":\"$email\"}" >/dev/null || return 1
  local reset=""
  for _ in $(seq 1 30); do
    reset="$("${COMPOSE[@]}" exec -T worker sh -c "grep -l 'redefinir-senha' \$(grep -l '\"$email\"' /var/lib/advisor/email-outbox/*.json) /dev/null 2>/dev/null | head -n1 | xargs -r cat" \
      | grep -o 'redefinir-senha[?#]token=[A-Za-z0-9_-]*' | head -n1 | cut -d= -f2)"
    [[ -n "$reset" ]] && break
    sleep 1
  done
  [[ -n "$reset" ]] || { echo "e-mail de redefinição não chegou ao outbox do worker"; return 1; }
  "${plain[@]}" -X POST "$base/auth/password/reset" -d "{\"token\":\"$reset\",\"password\":\"nova-senha-de-teste-vm\"}" >/dev/null || return 1
  local old new
  old="$("${plain[@]/-fsS/-sS}" -o /dev/null -w '%{http_code}' -X POST "$base/auth/login" -d "{\"email\":\"$email\",\"password\":\"senha-de-teste-vm\"}")"
  new="$("${plain[@]/-fsS/-sS}" -o /dev/null -w '%{http_code}' -X POST "$base/auth/login" -d "{\"email\":\"$email\",\"password\":\"nova-senha-de-teste-vm\"}")"
  echo "redefinição de senha: senha antiga → $old, nova → $new"
  [[ "$old" == "401" && "$new" == "200" ]]
}
agent_flow() {
  # Agent Gateway (Sprint 3): pré-cadastro no app → comando com token de uso único → enrollment →
  # heartbeat assinado → config remota → telemetria → série no VictoriaMetrics com organization_id
  # → reenvio idempotente → revogação. Pelo Traefik, como o agente faria (/agent/v1 na mesma origem).
  . scripts/vm/agent-sign.sh
  local bind port host jar email token csrf org
  bind="$(traefik_bind)"; port="${bind##*:}"; host="${bind%:*}"
  jar="$(mktemp)"; email="vmagent-$(date +%s)@exemplo.test"
  local c=(curl -fsS --resolve "app.localhost:${port}:${host}" -b "$jar" -c "$jar" -H 'Content-Type: application/json')
  local origin="http://app.localhost:${port}" base="http://app.localhost:${port}/api/v1"
  json() { grep -o "\"$1\":\"[^\"]*\"" | head -n1 | cut -d'"' -f4; }
  "${c[@]}" -X POST "$base/auth/register" -d "{\"email\":\"$email\",\"password\":\"senha-de-teste-vm\",\"name\":\"VM Agente\"}" >/dev/null || return 1
  local _
  for _ in $(seq 1 30); do
    token="$("${COMPOSE[@]}" exec -T worker sh -c "grep -l '\"$email\"' /var/lib/advisor/email-outbox/*.json 2>/dev/null | head -n1 | xargs -r cat" \
      | grep -o 'token=[A-Za-z0-9_-]*' | head -n1 | cut -d= -f2)"
    [[ -n "$token" ]] && break
    sleep 1
  done
  [[ -n "$token" ]] || { echo "e-mail de verificação não chegou"; return 1; }
  "${c[@]}" -X POST "$base/auth/verify-email" -d "{\"token\":\"$token\"}" >/dev/null || return 1
  "${c[@]}" -X POST "$base/auth/login" -d "{\"email\":\"$email\",\"password\":\"senha-de-teste-vm\"}" >/dev/null || return 1
  csrf="$(awk '$6 == "adv_csrf" {print $7}' "$jar")"
  local w=("${c[@]}" -H "X-CSRF-Token: $csrf")
  org="$("${w[@]}" -X POST "$base/orgs" -d '{"name":"Empresa Agente VM"}' | json id)"
  [[ -n "$org" ]] || { echo "falha ao criar organização"; return 1; }

  # 1. Pré-cadastro e comando de instalação (instalador real só na Sprint 4).
  local agent enrollment etoken
  agent="$("${w[@]}" -X POST "$base/orgs/$org/agents" -d '{"name":"Servidor VM","os":"linux"}' | json id)"
  [[ -n "$agent" ]] || { echo "falha no pré-cadastro do agente"; return 1; }
  enrollment="$("${w[@]}" -X POST "$base/orgs/$org/agents/$agent/enrollments")" || return 1
  etoken="$(json enrollmentToken <<<"$enrollment")"
  [[ "$etoken" == aet_* && "$enrollment" == *'"available":false'* ]] ||
    { echo "comando de instalação inesperado: ${enrollment//$etoken/aet_***}"; return 1; }
  echo "pré-cadastro: agente $agent, comando gerado (instalador marcado como indisponível)"

  # 2. Enrollment: troca o token de uso único pela credencial. O reuso do token (que revoga a
  # credencial emitida) fica no fim, com um segundo agente: este segue válido para os próximos passos.
  enroll() {
    curl -sS -w '\n%{http_code}' --resolve "app.localhost:${port}:${host}" -H 'Content-Type: application/json' \
      -X POST "$origin/agent/v1/enroll" \
      -d '{"schemaVersion":1,"enrollmentToken":"'"$1"'","agent":{"hostname":"vm-test","os":"linux","arch":"amd64","version":"0.0.0-vm"}}'
  }
  local enrolled secret
  enrolled="$(enroll "$etoken")"
  [[ "${enrolled##*$'\n'}" == 201 ]] || { echo "enroll falhou: ${enrolled##*$'\n'}"; return 1; }
  secret="$(json secret <<<"$enrolled")"
  [[ ${#secret} -eq 43 ]] || { echo "credencial não recebida"; return 1; }
  echo "enrollment ok"

  # Requisição assinada: agent_req <MÉTODO> <caminho> [corpo] → imprime "<status> <corpo>".
  local bodyfile out; bodyfile="$(mktemp)"; out="$(mktemp)"
  agent_req() {
    local method="$1" path="$2" ts nonce sig
    if [[ $# -ge 3 ]]; then printf '%s' "$3" >"$bodyfile"; else : >"$bodyfile"; fi
    ts="$(date +%s)"; nonce="$(openssl rand -hex 16)"
    sig="$(agent_signature "$secret" "$method" "$path" "$ts" "$nonce" "$bodyfile")"
    local st; st="$(curl -sS -o "$out" -w '%{http_code}' --resolve "app.localhost:${port}:${host}" -X "$method" \
      -H "Authorization: Agent $agent.$sig" -H "X-Agent-Timestamp: $ts" -H "X-Agent-Nonce: $nonce" \
      -H 'Content-Type: application/json' --data-binary "@$bodyfile" "$origin$path")"
    echo "$st $(cat "$out")"
  }

  # 3. Heartbeat → online.
  local hb='{"schemaVersion":1,"agentVersion":"0.0.0-vm","hostname":"vm-test","uptimeSeconds":5,"configVersion":null,"buffer":{"bytes":0,"oldestAt":null,"droppedBatches":0},"collectors":[]}'
  local r; r="$(agent_req POST /agent/v1/heartbeat "$hb")"
  [[ "$r" == 200* ]] || { echo "heartbeat: $r"; return 1; }
  [[ "$("${c[@]}" "$base/orgs/$org/agents/$agent")" == *'"status":"online"'* ]] || { echo "agente não ficou online"; return 1; }
  echo "heartbeat assinado aceito; agente online"

  # 4. Banco cadastrado aparece na config remota.
  local inst; inst="$("${w[@]}" -X POST "$base/orgs/$org/agents/$agent/instances" \
    -d '{"name":"Banco VM","engine":"postgresql","environment":"staging","collectionIntervalSeconds":15}' | json id)"
  [[ -n "$inst" ]] || { echo "falha ao cadastrar banco"; return 1; }
  r="$(agent_req GET /agent/v1/config)"
  [[ "$r" == 200* && "$r" == *"\"instanceRef\":\"$inst\""* ]] || { echo "config: $r"; return 1; }
  echo "config remota com o banco $inst"

  # 5. Telemetria → VictoriaMetrics com rótulos injetados; reenvio do mesmo lote é duplicado.
  local batch now; batch="$(cat /proc/sys/kernel/random/uuid)"; now="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  local tel='{"schemaVersion":1,"batchId":"'"$batch"'","sentAt":"'"$now"'","agentVersion":"0.0.0-vm","items":[{"instanceRef":"'"$inst"'","collector":"postgresql.sessions","collectedAt":"'"$now"'","metrics":[{"name":"db_active_sessions","type":"gauge","value":3,"unit":"sessions","labels":{"database":"vmtest"}}]}]}'
  r="$(agent_req POST /agent/v1/telemetry "$tel")"
  [[ "$r" == 202* && "$r" == *'"duplicate":false'* ]] || { echo "telemetria: $r"; return 1; }
  r="$(agent_req POST /agent/v1/telemetry "$tel")"
  [[ "$r" == 202* && "$r" == *'"duplicate":true'* ]] || { echo "reenvio: $r"; return 1; }
  echo "telemetria aceita; reenvio do mesmo lote marcado como duplicado"
  local series="" i q
  q="$(printf 'db_active_sessions{organization_id="%s"}' "$org" | sed 's/{/%7B/; s/}/%7D/; s/"/%22/g; s/=/%3D/')"
  for i in $(seq 1 30); do
    series="$("${COMPOSE[@]}" exec -T victoriametrics wget -qO- "http://127.0.0.1:8428/api/v1/series?match%5B%5D=$q")"
    [[ "$series" == *"\"instance_id\":\"$inst\""* ]] && break
    sleep 1
  done
  [[ "$series" == *"\"agent_id\":\"$agent\""* && "$series" == *'"engine":"postgresql"'* ]] ||
    { echo "série não encontrada no VictoriaMetrics: $series"; return 1; }
  echo "VictoriaMetrics: série com organization_id, agent_id, instance_id e engine injetados"

  # 6. Reuso do token, com um segundo agente: a segunda tentativa é recusada e revoga a credencial
  # emitida na primeira (quem reusa pode ser quem copiou o comando). O agente principal não é afetado.
  local agent2 tok2 enr2 secret2
  agent2="$("${w[@]}" -X POST "$base/orgs/$org/agents" -d '{"name":"Servidor VM reuso","os":"linux"}' | json id)"
  tok2="$("${w[@]}" -X POST "$base/orgs/$org/agents/$agent2/enrollments" | json enrollmentToken)"
  [[ -n "$agent2" && "$tok2" == aet_* ]] || { echo "falha no pré-cadastro do segundo agente"; return 1; }
  enr2="$(enroll "$tok2")"; secret2="$(json secret <<<"$enr2")"
  [[ "${enr2##*$'\n'}" == 201 && ${#secret2} -eq 43 ]] || { echo "enroll do segundo agente falhou"; return 1; }
  r="$(agent=$agent2 secret=$secret2 agent_req POST /agent/v1/heartbeat "$hb")"
  [[ "$r" == 200* ]] || { echo "heartbeat do segundo agente: $r"; return 1; }
  enr2="$(enroll "$tok2")"
  [[ "${enr2##*$'\n'}" == 401 ]] || { echo "reuso do token: ${enr2##*$'\n'} (esperado 401)"; return 1; }
  r="$(agent=$agent2 secret=$secret2 agent_req POST /agent/v1/heartbeat "$hb")"
  [[ "$r" == 401* && "$r" == *AGENT_REVOKED* ]] || { echo "após o reuso, heartbeat: $r (esperado 401 AGENT_REVOKED)"; return 1; }
  r="$(agent_req POST /agent/v1/heartbeat "$hb")"
  [[ "$r" == 200* ]] || { echo "agente principal afetado pelo reuso do outro: $r"; return 1; }
  echo "reuso do token → 401 e a credencial do segundo agente revogada (AGENT_REVOKED); agente principal segue ativo"

  # Contexto para os passos seguintes (diagnósticos e revogação), que usam o mesmo agente.
  AF=("$base" "$origin" "$port" "$host" "$jar" "$csrf" "$org" "$agent" "$inst" "$secret" "$bodyfile" "$out" "$hb")
}
# Restaura, como variáveis locais de quem chama, o contexto deixado pelo agent_flow
# (agent_req e json usam essas variáveis pelo escopo dinâmico do bash).
af_context() { [[ ${#AF[@]} -eq 13 ]] || { echo "agent_flow não deixou contexto"; return 1; }; }
diagnostics_flow() {
  # Sprint 6: telemetria real → worker (fila diagnostics.evaluate) → achado DB-001 com evidências
  # → API (lista, contagem, detalhe) → mudança de situação auditada. A resolução automática fica
  # nos testes de integração: exige uma janela inteira (15 min, provisório) sem falha.
  af_context || return 1
  local base="${AF[0]}" origin="${AF[1]}" port="${AF[2]}" host="${AF[3]}" jar="${AF[4]}" csrf="${AF[5]}"
  local org="${AF[6]}" agent="${AF[7]}" inst="${AF[8]}" secret="${AF[9]}" bodyfile="${AF[10]}" out="${AF[11]}"
  local c=(curl -fsS --resolve "app.localhost:${port}:${host}" -b "$jar" -c "$jar" -H 'Content-Type: application/json')
  local w=("${c[@]}" -H "X-CSRF-Token: $csrf")
  json() { grep -o "\"$1\":\"[^\"]*\"" | head -n1 | cut -d'"' -f4; }
  # Banco fora do ar: db_up = 0 a cada 15 s nos últimos 4 minutos (amostras passadas são aceitas).
  local now items="" i t batch r
  now="$(date -u +%s)"; batch="$(cat /proc/sys/kernel/random/uuid)"
  for i in $(seq 16 -1 0); do
    t="$(date -u -d "@$((now - i * 15))" +%Y-%m-%dT%H:%M:%SZ)"
    items+="${items:+,}"'{"instanceRef":"'"$inst"'","collector":"postgresql.sessions","collectedAt":"'"$t"'","metrics":[{"name":"db_up","type":"gauge","value":0,"unit":"bool","labels":{}}]}'
  done
  r="$(agent_req POST /agent/v1/telemetry '{"schemaVersion":1,"batchId":"'"$batch"'","sentAt":"'"$(date -u +%Y-%m-%dT%H:%M:%SZ)"'","agentVersion":"0.0.0-vm","items":['"$items"']}')"
  [[ "$r" == 202* ]] || { echo "telemetria db_up=0: $r"; return 1; }
  echo "17 amostras de db_up = 0 enviadas para o banco $inst"
  # O worker avalia a cada DIAGNOSTICS_INTERVAL_MS (60 s) com 30 s de atraso de ingestão: até ~2,5 min.
  local list=""
  for i in $(seq 1 60); do
    list="$("${c[@]}" "$base/orgs/$org/findings")" || true
    [[ "$list" == *'"ruleId":"DB-001"'* ]] && break
    sleep 5
  done
  [[ "$list" == *'"ruleId":"DB-001"'* && "$list" == *'"severity":"CRITICAL"'* ]] ||
    { echo "achado DB-001 não apareceu: $list"; "${COMPOSE[@]}" logs --tail 30 worker; return 1; }
  local finding; finding="$(json id <<<"$list")"
  echo "worker gerou o achado DB-001 $finding a partir da telemetria"
  [[ "$("${c[@]}" "$base/orgs/$org/findings/counts")" == *'"open":'[1-9]* ]] || { echo "contagem sem achado aberto"; return 1; }
  local detail; detail="$("${c[@]}" "$base/orgs/$org/findings/$finding")" || return 1
  [[ "$detail" == *'"ref":"E1"'* && "$detail" == *'"role":"detected"'* && "$detail" == *'"provisional":'* ]] ||
    { echo "detalhe sem evidências: $detail"; return 1; }
  echo "detalhe com evidências e parâmetros (com a marca de provisório)"
  r="$("${w[@]}" -X POST "$base/orgs/$org/findings/$finding/status" -d '{"status":"ACKNOWLEDGED"}')" || return 1
  [[ "$r" == *'"status":"ACKNOWLEDGED"'* ]] || { echo "reconhecer: $r"; return 1; }
  local code; code="$(curl -sS -o "$out" -w '%{http_code}' --resolve "app.localhost:${port}:${host}" -b "$jar" \
    -H 'Content-Type: application/json' -H "X-CSRF-Token: $csrf" -X POST "$base/orgs/$org/findings/$finding/status" -d '{"status":"RESOLVED"}')"
  # RESOLVED fica fora do corpo aceito (resolução só automática, T-59): 400 VALIDATION_FAILED.
  echo "reconhecido; resolver manualmente → $code (esperado 400 VALIDATION_FAILED)"
  [[ "$code" == "400" ]] && grep -q '"code":"VALIDATION_FAILED"' "$out"
}
dashboard_flow() {
  # E10-03: telemetria real (sessões, conexões, limite utilizável, waits, estado dos coletores) →
  # VictoriaMetrics → API do dashboard (MetricsQueryService, escopo de tenant). O navegador só fala
  # com a API; o banco de uma organização pelo caminho de outra dá 404.
  af_context || return 1
  local base="${AF[0]}" origin="${AF[1]}" port="${AF[2]}" host="${AF[3]}" jar="${AF[4]}" csrf="${AF[5]}"
  local org="${AF[6]}" agent="${AF[7]}" inst="${AF[8]}" secret="${AF[9]}" bodyfile="${AF[10]}" out="${AF[11]}"
  local c=(curl -fsS --resolve "app.localhost:${port}:${host}" -b "$jar" -c "$jar" -H 'Content-Type: application/json')
  local w=("${c[@]}" -H "X-CSRF-Token: $csrf")
  json() { grep -o "\"$1\":\"[^\"]*\"" | head -n1 | cut -d'"' -f4; }
  local now t1 t2 batch r items
  now="$(date -u +%s)"; batch="$(cat /proc/sys/kernel/random/uuid)"
  t1="$(date -u -d "@$((now - 120))" +%Y-%m-%dT%H:%M:%SZ)"; t2="$(date -u -d "@$((now - 5))" +%Y-%m-%dT%H:%M:%SZ)"
  item() { # item <instante> <coletor> <métricas>
    printf '{"instanceRef":"%s","collector":"%s","collectedAt":"%s","metrics":[%s]}' "$inst" "$2" "$1" "$3"
  }
  local m_sess='{"name":"db_active_sessions","type":"gauge","value":7,"unit":"sessions","labels":{"database":"vmtest"}},{"name":"db_blocked_sessions","type":"gauge","value":1,"unit":"sessions","labels":{"database":"vmtest"}},{"name":"db_connections_total","type":"gauge","value":40,"unit":"connections","labels":{}},{"name":"db_connections_usable_max","type":"gauge","value":100,"unit":"connections","labels":{}},{"name":"db_up","type":"gauge","value":1,"unit":"bool","labels":{}},{"name":"db_collector_up","type":"gauge","value":1,"unit":"bool","labels":{}}'
  waits() { # waits <Lock> <IO> <collector_up>
    printf '{"name":"db_wait_duration_ms","type":"counter","value":%s,"unit":"ms","labels":{"wait_class":"Lock"}},{"name":"db_wait_duration_ms","type":"counter","value":%s,"unit":"ms","labels":{"wait_class":"IO"}},{"name":"db_collector_up","type":"gauge","value":%s,"unit":"bool","labels":{}}' "$1" "$2" "$3"
  }
  items="$(item "$t1" postgresql.sessions "$m_sess"),$(item "$t2" postgresql.sessions "$m_sess")"
  items+=",$(item "$t1" postgresql.waits "$(waits 1000 100 1)"),$(item "$t2" postgresql.waits "$(waits 7000 700 0)")"
  r="$(agent_req POST /agent/v1/telemetry '{"schemaVersion":1,"batchId":"'"$batch"'","sentAt":"'"$(date -u +%Y-%m-%dT%H:%M:%SZ)"'","agentVersion":"0.0.0-vm","items":['"$items"']}')"
  [[ "$r" == 202* ]] || { echo "telemetria do dashboard: $r"; return 1; }
  echo "telemetria enviada: sessões, conexões (40 de 100 utilizáveis), waits (Lock, IO) e coletores"

  local d="" i
  for i in $(seq 1 30); do
    d="$("${c[@]}" "$base/orgs/$org/instances/$inst/dashboard?range=15m")" || true
    [[ "$d" == *'"activeSessions":{"current":7,'* && "$d" == *'"label":"Lock"'* ]] && break
    sleep 2
  done
  [[ "$d" == *'"hasData":true'* ]] || { echo "dashboard sem dado: ${d:0:400}"; return 1; }
  local expect
  for expect in '"activeSessions":{"current":7,' '"blockedSessions":{"current":1,' \
    '"connectionsUsableMax":{"current":100,' '"connectionUsage":{"current":0.4,' \
    '"label":"Lock","value":6000' '"label":"IO","value":600' \
    '"collector":"postgresql.waits","up":false' '"collector":"postgresql.sessions","up":true'; do
    [[ "$d" == *"$expect"* ]] || { echo "dashboard sem $expect: ${d:0:800}"; return 1; }
  done
  echo "dashboard: 7 sessões ativas, uso de conexões 40%, waits Lock 6000 ms / IO 600 ms, coletor de waits com falha"
  [[ "$("${c[@]}" "$base/orgs/$org/instances")" == *"\"id\":\"$inst\""* ]] || { echo "lista de bancos sem $inst"; return 1; }

  # Isolamento: o mesmo usuário, numa segunda organização, não enxerga o banco da primeira.
  local org2 code
  org2="$("${w[@]}" -X POST "$base/orgs" -d '{"name":"Outra Empresa VM"}' | json id)"
  [[ -n "$org2" ]] || { echo "falha ao criar a segunda organização"; return 1; }
  code="$(curl -sS -o "$out" -w '%{http_code}' --resolve "app.localhost:${port}:${host}" -b "$jar" \
    "$base/orgs/$org2/instances/$inst/dashboard")"
  [[ "$code" == 404 ]] || { echo "banco de outra organização → $code (esperado 404)"; return 1; }
  code="$(curl -sS -o "$out" -w '%{http_code}' --resolve "app.localhost:${port}:${host}" \
    "$base/orgs/$org/instances/$inst/dashboard")"
  [[ "$code" == 401 ]] || { echo "sem sessão → $code (esperado 401)"; return 1; }
  code="$(curl -sS -o "$out" -w '%{http_code}' --resolve "app.localhost:${port}:${host}" -b "$jar" \
    "$base/orgs/$org/instances/$inst/dashboard?range=99d")"
  [[ "$code" == 400 ]] || { echo "intervalo inválido → $code (esperado 400)"; return 1; }
  echo "banco de outra organização → 404; sem sessão → 401; intervalo inválido → 400"
}
onboarding_global_flow() {
  # E08 e E10-04, depois do dashboard_flow (que gravou db_up = 1 no banco do agent_flow):
  # onboarding derivado do estado real (pré-cadastro não conclui; primeira coleta válida conclui),
  # status ao vivo com erro de permissão e cobertura parcial vindos do heartbeat, e painel global
  # com estado, capacidade e achados. Isolamento: outra organização não vê nada disso.
  af_context || return 1
  local base="${AF[0]}" origin="${AF[1]}" port="${AF[2]}" host="${AF[3]}" jar="${AF[4]}" csrf="${AF[5]}"
  local org="${AF[6]}" agent="${AF[7]}" inst="${AF[8]}" secret="${AF[9]}" bodyfile="${AF[10]}" out="${AF[11]}"
  local c=(curl -fsS --resolve "app.localhost:${port}:${host}" -b "$jar" -c "$jar" -H 'Content-Type: application/json')
  local w=("${c[@]}" -H "X-CSRF-Token: $csrf")
  json() { grep -o "\"$1\":\"[^\"]*\"" | head -n1 | cut -d'"' -f4; }
  local now r o
  now="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  # Heartbeat com o estado real dos coletores: conexão ok, falta de GRANT e cobertura parcial.
  local cols='{"id":"postgresql.sessions","instanceRef":"'"$inst"'","state":"ok","lastSuccessAt":"'"$now"'","lastError":null},{"id":"postgresql.statements","instanceRef":"'"$inst"'","state":"error","lastSuccessAt":null,"lastError":{"code":"PERMISSION_DENIED","message":"sem pg_monitor"}},{"id":"postgresql.table_stats","instanceRef":"'"$inst"'","state":"disabled","lastSuccessAt":null,"lastError":{"code":"PERMISSION_NOT_GRANTED","message":"cobertura parcial"}}'
  r="$(agent_req POST /agent/v1/heartbeat '{"schemaVersion":1,"agentVersion":"0.0.0-vm","hostname":"vm-test","uptimeSeconds":60,"configVersion":null,"buffer":{"bytes":0,"oldestAt":null,"droppedBatches":0},"collectors":['"$cols"']}')"
  [[ "$r" == 200* ]] || { echo "heartbeat com coletores: $r"; return 1; }

  o="$("${c[@]}" "$base/orgs/$org/onboarding")" || return 1
  local expect
  for expect in '"completed":true' '"current":null' '"key":"first_collection","done":true' \
    "\"id\":\"$inst\"" '"connection":{"state":"ok"' '"code":"PERMISSION_DENIED"' '"code":"PERMISSION_NOT_GRANTED"'; do
    [[ "$o" == *"$expect"* ]] || { echo "onboarding sem $expect: ${o:0:800}"; return 1; }
  done
  [[ "$o" == *'"firstCollectionAt":"'* ]] || { echo "primeira coleta válida não registrada: ${o:0:800}"; return 1; }
  echo "onboarding concluído pela primeira coleta válida; status ao vivo com PERMISSION_DENIED e cobertura parcial"

  # Organização nova: começa no cadastro do servidor; o pré-cadastro não conclui.
  local org2 a2
  org2="$("${w[@]}" -X POST "$base/orgs" -d '{"name":"Empresa Onboarding VM"}' | json id)"
  [[ -n "$org2" ]] || { echo "falha ao criar organização"; return 1; }
  o="$("${c[@]}" "$base/orgs/$org2/onboarding")" || return 1
  [[ "$o" == *'"current":"server_registered"'* && "$o" == *'"completed":false'* ]] || { echo "org nova: ${o:0:400}"; return 1; }
  a2="$("${w[@]}" -X POST "$base/orgs/$org2/agents" -d '{"name":"Servidor Onboarding","os":"linux"}' | json id)"
  [[ -n "$a2" ]] || { echo "falha no pré-cadastro"; return 1; }
  o="$("${c[@]}" "$base/orgs/$org2/onboarding")" || return 1
  [[ "$o" == *'"current":"agent_installed"'* && "$o" == *'"completed":false'* ]] ||
    { echo "pré-cadastro não deveria concluir: ${o:0:400}"; return 1; }
  [[ "$o" != *"$inst"* ]] || { echo "onboarding de outra organização mostrou o banco $inst"; return 1; }
  echo "organização nova retoma em 'cadastrar o servidor' e, após o pré-cadastro, em 'instalar o agente' (não concluído)"

  # Painel global da organização do agente: estado, capacidade e achados.
  local g; g="$("${c[@]}" "$base/orgs/$org/dashboard?range=15m")" || return 1
  for expect in "\"id\":\"$inst\"" '"health":"up"' '"activeSessions":{"current":7,' \
    '"connectionUsage":{"current":0.4,' '"metricsAvailable":true'; do
    [[ "$g" == *"$expect"* ]] || { echo "painel global sem $expect: ${g:0:800}"; return 1; }
  done
  [[ "$g" =~ \"findingsOpen\":[1-9] ]] || { echo "painel global sem o achado aberto (DB-001): ${g:0:400}"; return 1; }
  g="$("${c[@]}" "$base/orgs/$org2/dashboard")" || return 1
  [[ "$g" == *'"instances":[]'* ]] || { echo "painel global de outra organização vazou: ${g:0:400}"; return 1; }
  local code; code="$(curl -sS -o "$out" -w '%{http_code}' --resolve "app.localhost:${port}:${host}" \
    "$base/orgs/$org/dashboard")"
  [[ "$code" == 401 ]] || { echo "painel global sem sessão → $code (esperado 401)"; return 1; }
  echo "painel global: banco no ar, 7 sessões, uso de conexões 40%, achado aberto; outra organização vazia; sem sessão → 401"
}
agent_revoke() {
  af_context || return 1
  local base="${AF[0]}" origin="${AF[1]}" port="${AF[2]}" host="${AF[3]}" jar="${AF[4]}" csrf="${AF[5]}"
  local org="${AF[6]}" agent="${AF[7]}" inst="${AF[8]}" secret="${AF[9]}" bodyfile="${AF[10]}" out="${AF[11]}" hb="${AF[12]}"
  local c=(curl -fsS --resolve "app.localhost:${port}:${host}" -b "$jar" -c "$jar" -H 'Content-Type: application/json')
  local w=("${c[@]}" -H "X-CSRF-Token: $csrf") r
  # Revogação: a credencial para de valer na hora.
  "${w[@]}" -X POST "$base/orgs/$org/agents/$agent/revoke" >/dev/null || return 1
  r="$(agent_req POST /agent/v1/heartbeat "$hb")"
  rm -f "$jar" "$bodyfile" "$out"
  echo "após revogar: heartbeat → ${r%% *} (esperado 401)"
  [[ "$r" == 401* && "$r" == *AGENT_REVOKED* ]] || return 1
  # A credencial nunca aparece nos logs da api. Sem grep -q: com pipefail, sair na primeira linha
  # achada mataria o "logs" (SIGPIPE) e o vazamento passaria como ausente.
  if "${COMPOSE[@]}" logs api 2>&1 | grep -F "$secret" >/dev/null; then echo "credencial apareceu no log da api"; return 1; fi
  echo "credencial ausente dos logs da api"
}
test_rate_keys() { # filtra da entrada só os contadores que este script gasta, e só de endereço interno
  grep -E '^adv:rl:(orgs-create|agents-create|agents-enrollment):(127\.|10\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[01])\.)[0-9.]+$' || true
}
reset_test_rate_limits() {
  # Cada rodada cria 8 organizações e o limite da api é 10 por hora por endereço: a segunda rodada
  # na mesma hora recebia 429. Zera só os contadores do endereço de onde o teste chama (rede do
  # Docker); quem entra pelo túnel conta pelo IP público e não é afetado. O limite não muda.
  local keys
  keys="$("${COMPOSE[@]}" exec -T redis redis-cli --scan --pattern 'adv:rl:*' | tr -d '\r' | test_rate_keys)" || return 1
  [[ -n "$keys" ]] || { echo "nenhum contador de rodada anterior"; return 0; }
  printf '%s\n' "$keys" | "${COMPOSE[@]}" exec -T redis xargs redis-cli del >/dev/null || return 1
  echo "contadores zerados: $(printf '%s' "$keys" | tr '\n' ' ')"
}
go_agent_setup() { # go_agent_setup <rótulo>: usuário verificado, organização, agente pré-cadastrado,
  # token de enrollment e banco cadastrado, pela API do app. Preenche GA_* (usado pelos passos do
  # agente Go: ponta a ponta e instalador).
  local label="$1" bind jar email token csrf
  bind="$(traefik_bind)"; GA_PORT="${bind##*:}"; GA_HOST="${bind%:*}"
  GA_IP="$GA_HOST"; [[ "$GA_IP" == 0.0.0.0 ]] && GA_IP=127.0.0.1
  jar="$(mktemp)"; email="vmgo-$label-$(date +%s)@exemplo.test"
  GA_C=(curl -fsS --resolve "app.localhost:${GA_PORT}:${GA_HOST}" -b "$jar" -c "$jar" -H 'Content-Type: application/json')
  GA_BASE="http://app.localhost:${GA_PORT}/api/v1"
  GA_URL="http://app.localhost:${GA_PORT}"
  json() { grep -o "\"$1\":\"[^\"]*\"" | head -n1 | cut -d'"' -f4; }
  "${GA_C[@]}" -X POST "$GA_BASE/auth/register" -d "{\"email\":\"$email\",\"password\":\"senha-de-teste-vm\",\"name\":\"VM Agente Go\"}" >/dev/null || return 1
  local _
  for _ in $(seq 1 30); do
    token="$("${COMPOSE[@]}" exec -T worker sh -c "grep -l '\"$email\"' /var/lib/advisor/email-outbox/*.json 2>/dev/null | head -n1 | xargs -r cat" \
      | grep -o 'token=[A-Za-z0-9_-]*' | head -n1 | cut -d= -f2)"
    [[ -n "$token" ]] && break
    sleep 1
  done
  [[ -n "$token" ]] || { echo "e-mail de verificação não chegou"; return 1; }
  "${GA_C[@]}" -X POST "$GA_BASE/auth/verify-email" -d "{\"token\":\"$token\"}" >/dev/null || return 1
  "${GA_C[@]}" -X POST "$GA_BASE/auth/login" -d "{\"email\":\"$email\",\"password\":\"senha-de-teste-vm\"}" >/dev/null || return 1
  csrf="$(awk '$6 == "adv_csrf" {print $7}' "$jar")"; GA_CSRF="$csrf"
  local w=("${GA_C[@]}" -H "X-CSRF-Token: $csrf")
  GA_ORG="$("${w[@]}" -X POST "$GA_BASE/orgs" -d "{\"name\":\"Empresa Agente Go VM ($label)\"}" | json id)"
  [[ -n "$GA_ORG" ]] || { echo "falha ao criar organização"; return 1; }
  GA_AGENT="$("${w[@]}" -X POST "$GA_BASE/orgs/$GA_ORG/agents" -d "{\"name\":\"Servidor VM ($label)\",\"os\":\"linux\"}" | json id)"
  [[ -n "$GA_AGENT" ]] || { echo "falha no pré-cadastro do agente"; return 1; }
  # Resposta inteira em GA_ENROLL: o passo do comando do app confere installCommands e installer.
  GA_ENROLL="$("${w[@]}" -X POST "$GA_BASE/orgs/$GA_ORG/agents/$GA_AGENT/enrollments")"
  GA_TOKEN="$(printf '%s' "$GA_ENROLL" | json enrollmentToken)"
  [[ "$GA_TOKEN" == aet_* ]] || { echo "token de enrollment não gerado"; return 1; }
  GA_INST="$("${w[@]}" -X POST "$GA_BASE/orgs/$GA_ORG/agents/$GA_AGENT/instances" \
    -d '{"name":"Banco VM Go","engine":"postgresql","environment":"staging","collectionIntervalSeconds":15}' | json id)"
  [[ -n "$GA_INST" ]] || { echo "falha ao cadastrar banco"; return 1; }
  echo "pré-cadastro ($label): agente $GA_AGENT, banco $GA_INST"
}
go_agent_online() { # o app mostra o agente GA_AGENT como online
  local _
  for _ in $(seq 1 20); do
    [[ "$("${GA_C[@]}" "$GA_BASE/orgs/$GA_ORG/agents/$GA_AGENT")" == *'"status":"online"'* ]] && return 0
    sleep 1
  done
  echo "agente $GA_AGENT não ficou online no app"; return 1
}
go_e2e_outage() { # go_e2e_outage <dir> <pid>: queda da plataforma durante o e2e do agente Go
  # O teste cria <dir>/ready; a api do compose para e <dir>/down avisa o teste. Quando o agente
  # registra a falha de envio, o teste cria <dir>/retrying; depois de alguns segundos a api volta.
  # Para a api (não o compose inteiro): a VM tem 3,6 GB e nada novo sobe nesse tempo.
  local sig="$1" pid="$2" f _ ok
  for f in ready retrying; do
    ok=0
    for _ in $(seq 1 300); do
      [[ -e "$sig/$f" ]] && { ok=1; break; }
      kill -0 "$pid" 2>/dev/null || break
      sleep 1
    done
    if [[ "$f" == ready ]]; then
      [[ $ok -eq 1 ]] || { echo "o teste Go não chegou à fase de queda da plataforma"; return 1; }
      "${COMPOSE[@]}" stop -t 10 api >/dev/null 2>&1 || { echo "falha ao parar a api"; return 1; }
      echo "queda da plataforma: api parada"
      : >"$sig/down"
    fi
  done
  [[ $ok -eq 1 ]] && sleep 5
  # A api volta sempre, mesmo se o teste falhou: os passos seguintes precisam dela.
  api_restart || { echo "a api não voltou depois da queda"; return 1; }
  echo "queda da plataforma: api de volta"
  [[ $ok -eq 1 ]] || { echo "o agente não registrou a falha de envio com a api fora"; return 1; }
}
agent_go_e2e() {
  # Agente Go real contra a plataforma (Sprint 4, item 1): o binário compilado do commit faz enroll
  # com o token de uso único, heartbeat assinado, busca a config remota e entrega um lote de
  # telemetria; a série precisa aparecer no VictoriaMetrics. Sem coletores ainda (E09-10): o teste
  # Go grava o lote no buffer como um coletor faria.
  go_agent_setup e2e || return 1
  # O token vai por variável de ambiente (nunca na linha de comando do contêiner). Saída completa
  # num arquivo: no sucesso, só o resumo; na falha, tudo (inclusive o log do agente que o teste
  # imprime), para mostrar o motivo.
  # O teste roda em segundo plano: no meio dele (fase 3b, E09-17) a api do compose cai e volta,
  # coordenado por arquivos no diretório $sig (ver go_e2e_outage).
  local gout sig pid rc=0; gout="$(mktemp)"; sig="$(mktemp -d)"; chmod 0777 "$sig"
  git archive --format=tar HEAD agent packages/contracts/fixtures/agent | ADVISOR_E2E_TOKEN="$GA_TOKEN" docker run --rm -i "${GO_CACHE[@]}" \
    --network host --add-host "app.localhost:${GA_IP}" -v "$sig:/sig" -e ADVISOR_E2E_SIGNAL_DIR=/sig \
    -e CGO_ENABLED=0 -e GOFLAGS=-mod=readonly -e GOTOOLCHAIN=local -e ADVISOR_E2E_TOKEN \
    -e ADVISOR_E2E_URL="$GA_URL" -e ADVISOR_E2E_AGENT_ID="$GA_AGENT" -e ADVISOR_E2E_INSTANCE="$GA_INST" \
    "$GO_IMAGE" bash -euo pipefail -c '
    mkdir /repo && cd /repo && tar -x && cd agent
    go test -count=1 -timeout 15m -tags e2e -v -run TestAgentAgainstPlatform ./e2e/' >"$gout" 2>&1 &
  pid=$!
  go_e2e_outage "$sig" "$pid" || rc=1
  wait "$pid" || rc=1
  rm -rf "$sig"
  if [[ $rc -ne 0 ]]; then cat "$gout"; rm -f "$gout"; return 1; fi
  grep -E '^(=== RUN|--- |E2E_RESULT|PASS|FAIL|ok|\s+e2e_test)' "$gout"; rm -f "$gout"

  # Série entregue pelo agente Go, com os rótulos que a API injeta.
  local series="" q _
  q="$(printf 'db_active_sessions{organization_id="%s"}' "$GA_ORG" | sed 's/{/%7B/; s/}/%7D/; s/"/%22/g; s/=/%3D/')"
  for _ in $(seq 1 30); do
    series="$("${COMPOSE[@]}" exec -T victoriametrics wget -qO- "http://127.0.0.1:8428/api/v1/series?match%5B%5D=$q")"
    [[ "$series" == *'"database":"go-e2e"'* && "$series" == *'"database":"go-e2e-queda"'* ]] && break
    sleep 1
  done
  [[ "$series" == *"\"agent_id\":\"$GA_AGENT\""* && "$series" == *"\"instance_id\":\"$GA_INST\""* && "$series" == *'"database":"go-e2e"'* ]] ||
    { echo "série do agente Go não encontrada no VictoriaMetrics: $series"; return 1; }
  echo "VictoriaMetrics: série do agente Go com organization_id, agent_id e instance_id"
  # O lote gravado com a api fora (fase 3b) também chegou.
  [[ "$series" == *'"database":"go-e2e-queda"'* ]] ||
    { echo "série do lote gravado durante a queda da api não encontrada no VictoriaMetrics: $series"; return 1; }
  echo "VictoriaMetrics: lote gravado durante a queda da api entregue depois da volta"
  # O teste termina reusando o token, o que revoga a credencial; o status do agente no app vem do
  # último heartbeat aceito, então ele ainda aparece online.
  go_agent_online || return 1
  echo "agente Go online no app"
}
query_text_check() { # query_text_check <contêiner> <pasta> <valor>: do comando no servidor à tela, e desligar
  local name="$1" tmp="$2" secret="$3" url="$GA_BASE/orgs/$GA_ORG/instances/$GA_INST/query-texts" out="" ids _ rows
  local in=(docker exec -i "$name") agent=(/usr/local/bin/advisor-agent) cfg=/var/lib/advisor-agent/agent.json
  "${in[@]}" psql -U postgres -p 15433 -X -q -v ON_ERROR_STOP=1 -c "CREATE EXTENSION pg_stat_statements" \
    -c "CREATE TABLE vm_pedidos AS SELECT i AS id, 'cliente ' || i AS nome FROM generate_series(1, 20000) i" || return 1
  { printf '\\set ADVISOR_PASSWORD %s\n' "$ADVISOR_PG_PASSWORD"; git show HEAD:agent/scripts/grants/postgresql/postgresql-17.sql; } |
    "${in[@]}" psql -U postgres -p 15433 -X -q -v ON_ERROR_STOP=1 -v ADVISOR_LOGIN=advisor_monitor -v ADVISOR_DATABASE=postgres -f - || return 1
  docker cp "$tmp/advisor-agent" "$name:/usr/local/bin/advisor-agent" >/dev/null || return 1
  "${in[@]}" mkdir -m 700 /var/lib/advisor-agent || return 1
  printf '{"platformUrl":"%s","dataDir":"/var/lib/advisor-agent","logLevel":"debug"}' "$GA_URL" |
    "${in[@]}" sh -c "umask 077; cat >$cfg" || return 1
  ADVISOR_AGENT_ENROLLMENT_TOKEN="$GA_TOKEN" docker exec -e ADVISOR_AGENT_ENROLLMENT_TOKEN "$name" "${agent[@]}" enroll -config $cfg >/dev/null || return 1
  printf '%s\n' "$ADVISOR_PG_PASSWORD" | "${in[@]}" "${agent[@]}" db add -config $cfg -engine postgresql -instance-ref "$GA_INST" \
    -name vm-test -host 127.0.0.1 -port 15433 -database postgres -user advisor_monitor -password-stdin >/dev/null || return 1
  # Por padrão, desligado nos dois lados.
  out="$("${in[@]}" "${agent[@]}" db query-text status -config $cfg -instance-ref "$GA_INST")" || return 1
  [[ "$out" == *DESLIGADO* && "$("${GA_C[@]}" "$url")" == *'"enabled":false'* ]] || { echo "deveria nascer desligado: $out"; return 1; }
  "${in[@]}" "${agent[@]}" db query-text on -config $cfg -instance-ref "$GA_INST" -yes || return 1
  docker exec -d "$name" sh -c "exec /usr/local/bin/advisor-agent -config $cfg >/tmp/agente.log 2>&1" || return 1
  # Carga do "cliente": o valor vai como constante, em comentário (o pg_stat_statements o guarda) e num
  # bloco DO, cujo texto o PostgreSQL guarda inteiro e o agente tem de reter.
  docker exec -d "$name" sh -c "while :; do
    psql -U postgres -p 15433 -X -q -o /dev/null \
      -c \"SELECT count(*) /* $secret */ FROM vm_pedidos WHERE nome <> '$secret'\" \
      -c \"DO \\\$\\\$ BEGIN PERFORM count(*) FROM vm_pedidos WHERE nome <> '$secret'; END \\\$\\\$\"
    sleep 2; done" || return 1
  # O primeiro intervalo das estatísticas fecha no 2º ciclo lento, uns 5 min depois da partida.
  for _ in $(seq 1 80); do
    ids="$("${in[@]}" psql -U postgres -p 15433 -X -Atc "SELECT string_agg(queryid::text, ',') FROM pg_stat_statements WHERE query LIKE '%$secret%' AND calls > 5")"
    out="$("${GA_C[@]}" "$url?ids=$ids")" || return 1
    [[ "$out" == *vm_pedidos* && "$out" == *'"text":null'* ]] && break
    sleep 10
  done
  [[ "$out" == *'"enabled":true'* ]] || { echo "a plataforma não registrou a autorização: $out"; return 1; }
  [[ "$ids" == *,* ]] || { echo "o banco não guardou o valor nos dois comandos (o teste não provaria nada): $ids"; return 1; }
  [[ "$out" == *vm_pedidos* ]] || { echo "o texto limpo não chegou: $out"; "${in[@]}" tail -n 40 /tmp/agente.log; return 1; }
  [[ "$out" == *'"text":null'* ]] || { echo "o bloco DO deveria ter ficado só com o identificador: $out"; return 1; }
  echo "plataforma: $out"
  # O valor não está na resposta, nas tabelas nem nos logs dos dois lados.
  rows="$(query_text_rows)" || return 1
  [[ "$rows" == *vm_pedidos* ]] || { echo "leitura direta da tabela não achou o texto"; return 1; }
  "${in[@]}" cat /tmp/agente.log >"$tmp/tudo" || return 1
  "${COMPOSE[@]}" logs --no-log-prefix --since 20m api worker >>"$tmp/tudo" 2>&1 || return 1
  if grep -qF vm_pedidos "$tmp/tudo"; then echo "ERRO: texto de consulta em log"; return 1; fi
  printf '%s\n%s\n' "$out" "$rows" >>"$tmp/tudo"
  if grep -qF "$secret" "$tmp/tudo"; then echo "ERRO: o valor conhecido chegou à plataforma ou a um log"; return 1; fi
  echo "o valor conhecido não aparece na API, no PostgreSQL da plataforma nem nos logs"
  # Desligar no app apaga na hora; o servidor fica sabendo no próximo contato.
  "${GA_C[@]}" -H "X-CSRF-Token: $GA_CSRF" -X DELETE "$url" || return 1
  [[ -z "$(query_text_rows)" ]] || { echo "textos não foram apagados"; return 1; }
  for _ in $(seq 1 30); do
    out="$("${in[@]}" "${agent[@]}" db query-text status -config $cfg -instance-ref "$GA_INST")" || return 1
    [[ "$out" == *DESLIGADO* ]] && break
    sleep 5
  done
  [[ "$out" == *DESLIGADO* ]] || { echo "o servidor não soube que foi desligado: $out"; return 1; }
  [[ "$("${GA_C[@]}" "$url")" == *'"enabled":false'* && -z "$(query_text_rows)" ]] || { echo "voltou a ligar sozinho"; return 1; }
  echo "desligado no app: textos apagados e servidor avisado"
}
query_text_rows() { # o que a plataforma guardou da organização GA_ORG, lido no PostgreSQL com o papel da aplicação
  (
    set -a; . infrastructure/docker/.env; set +a
    PGPASSWORD="$ADVISOR_APP_PASSWORD" psql -h "${PGHOST:-127.0.0.1}" -p "${PGPORT:-5432}" -U advisor_app -d advisor_dev -X -Atq \
      -v ON_ERROR_STOP=1 -c "SET app.org_id = '$GA_ORG'" -c "SELECT database_name, query_id, sql_text FROM advisor.query_texts"
  )
}
query_text_flow() {
  # Texto das consultas (D-25), com banco, agente e plataforma de verdade: ligado só pelo comando no
  # servidor, um valor conhecido não chega à plataforma, e desligar no app apaga tudo. postgres:17
  # descartável, só em 127.0.0.1:15433; o agente roda dentro do contêiner dele.
  local name="advisor-pg-text-test" tmp rc=0 ok=0 secret ADVISOR_PG_PASSWORD POSTGRES_PASSWORD
  go_agent_setup texto || return 1
  ADVISOR_PG_PASSWORD="$(openssl rand -hex 16)"; POSTGRES_PASSWORD="$(openssl rand -hex 16)"
  secret="ValorSecreto$(openssl rand -hex 6)"
  tmp="$(mktemp -d)"
  docker rm -f "$name" >/dev/null 2>&1 || true
  git archive --format=tar HEAD agent packages/contracts/src/metrics/catalog.ts | docker run --rm -i "${GO_CACHE[@]}" \
    -e CGO_ENABLED=0 -e GOFLAGS=-mod=readonly -e GOTOOLCHAIN=local "$GO_IMAGE" bash -euo pipefail -c '
    mkdir /repo && cd /repo && tar -x && cd agent
    go build -trimpath -ldflags "-X main.version=0.0.0-e2e" -o /tmp/advisor-agent ./cmd/advisor-agent && cat /tmp/advisor-agent' >"$tmp/advisor-agent" &&
    chmod 755 "$tmp/advisor-agent" &&
    POSTGRES_PASSWORD="$POSTGRES_PASSWORD" docker run -d --name "$name" --network host --add-host "app.localhost:${GA_IP}" \
      -e POSTGRES_PASSWORD postgres:17 -c port=15433 -c listen_addresses=127.0.0.1 \
      -c shared_preload_libraries=pg_stat_statements >/dev/null ||
    { rm -rf "$tmp"; docker rm -f "$name" >/dev/null 2>&1; return 1; }
  for _ in $(seq 1 60); do
    # Durante o initdb o servidor provisório só escuta no socket: a rede confirma o definitivo.
    if docker exec "$name" pg_isready -q -h 127.0.0.1 -p 15433; then ok=1; break; fi
    sleep 1
  done
  if [[ $ok == 1 ]]; then query_text_check "$name" "$tmp" "$secret" || rc=1
  else echo "postgres:17 não subiu"; docker logs --tail 30 "$name"; rc=1
  fi
  docker rm -f "$name" >/dev/null 2>&1 || true
  rm -rf "$tmp"
  return $rc
}
agent_install_app_command() {
  # O comando de instalação que o app gera, no Linux, com uma release ASSINADA só Linux
  # (ADVISOR_RELEASE_TARGETS=linux): chave OpenPGP descartável gerada no contêiner (nunca a de
  # release), build → sign-release.sh (required) → layout sem --dev → publicação em ensaio. A api
  # do compose passa a servir o install.sh desse layout (AGENT_INSTALLER_HOST_DIR, só leitura,
  # AVAILABLE=true, TARGETS=linux); o app gera o comando, e ele roda num Rocky Linux 10 contra a
  # mesma URL, como root e com o download local (file://, no lugar do GitHub Releases) e
  # --no-start (sem systemd no contêiner). No fim a api volta à configuração do .env.
  local rel rc=0; rel="$(mktemp -d)"; mkdir -p "$rel/dist" "$rel/out"; chmod 0755 "$rel" "$rel/out"
  git archive --format=tar HEAD agent scripts/signing scripts/release | docker run --rm -i "${GO_CACHE[@]}" -v "$rel/dist:/dist" -v "$rel/out:/out" \
    -e CGO_ENABLED=0 -e GOFLAGS=-mod=readonly -e GOTOOLCHAIN=local -e VERSION=0.0.0-vm -e ADVISOR_RELEASE_TARGETS=linux \
    -e ADVISOR_RELEASE_REPO=dono-teste/advisor-agent-releases "$GO_IMAGE" bash -euo pipefail -c '
    mkdir /repo && cd /repo && tar -x
    bash agent/installer/build-release.sh build /dist
    if ls /dist | grep -Ei "\.(exe|ps1)$" >/dev/null; then echo "build só Linux gerou artefato Windows"; ls /dist; exit 1; fi
    export GNUPGHOME; GNUPGHOME="$(mktemp -d)"
    gpg --batch --pinentry-mode loopback --passphrase "" --quick-gen-key "Release descartavel VM <vm-release@exemplo.test>" ed25519 sign 1d 2>/dev/null
    FPR="$(gpg --batch --with-colons --list-secret-keys | awk -F: "\$1==\"fpr\"{print \$10; exit}")"
    ADVISOR_GPG_KEY_FPR="$FPR" bash scripts/signing/sign-release.sh /dist
    bash agent/installer/build-release.sh layout /dist /out
    grep -q "^ADVISOR_RELEASE_SIGNING=.required." /out/install.sh
    test -f /out/install.sh.asc && test ! -e /out/install.ps1
    ADVISOR_RELEASE=1 ADVISOR_PUBLISH_DRY_RUN=1 ADVISOR_GPG_KEY_FPR="$FPR" bash scripts/release/publish-github.sh /dist | grep "^gh release create" >/tmp/gh.txt
    if grep -Eq "windows|\.exe|install\." /tmp/gh.txt; then echo "publicação só Linux levaria Windows ou instalador"; cat /tmp/gh.txt; exit 1; fi
    echo "release só Linux assinada (chave descartável) e conferida; publicação em ensaio sem Windows"
    gpgconf --kill gpg-agent >/dev/null 2>&1 || true
    chmod -R a+rX /out; chmod -R a+rwX /dist' || rc=1
  local api_env=(AGENT_INSTALLER_HOST_DIR="$rel/out" AGENT_INSTALLER_AVAILABLE=true AGENT_INSTALLER_TARGETS=linux)
  if [[ $rc -eq 0 ]]; then
    api_restart "${api_env[@]}" ||
      { echo "a api não subiu servindo a release só Linux"; rc=1; }
  fi
  if [[ $rc -eq 0 ]]; then
    go_agent_setup comando || rc=1
  fi
  if [[ $rc -eq 0 ]]; then
    local code cmd got re; got="$(mktemp)"
    curl -fsS --resolve "app.localhost:${GA_PORT}:${GA_HOST}" -o "$got" "$GA_URL/agent/install.sh" || true
    cmp -s "$got" "$rel/out/install.sh" || { echo "GET /agent/install.sh não devolveu o install.sh da release"; rc=1; }
    rm -f "$got"
    code="$(curl -s -o /dev/null -w '%{http_code}' --resolve "app.localhost:${GA_PORT}:${GA_HOST}" "$GA_URL/agent/install.ps1")"
    [[ "$code" == 404 ]] || { echo "release só Linux: /agent/install.ps1 → $code (esperado 404)"; rc=1; }
    # Disponibilidade por sistema (sem imprimir a resposta, que tem o token).
    [[ "$GA_ENROLL" == *'"linux":{"available":true'* && "$GA_ENROLL" == *'"windows":{"available":false'* ]] ||
      { echo "installer.platforms não diz Linux disponível e Windows ainda não publicado"; rc=1; }
    cmd="$(printf '%s' "$GA_ENROLL" | grep -o '"linux":"[^"]*"' | head -n1 | cut -d'"' -f4)"
    re='^curl -fsSL https?://[^ ]+/agent/install\.sh \| sudo bash -s -- --token aet_[A-Za-z0-9_-]+ --url https?://[^ ]+$'
    [[ "$cmd" =~ $re ]] ||
      { echo "comando Linux do app fora do formato esperado"; rc=1; }
    [[ $rc -eq 0 ]] && echo "app: comando Linux no formato final; installer.platforms: Linux disponível, Windows ainda não publicado; /agent/install.ps1 → 404"
  fi
  if [[ $rc -eq 0 ]]; then
    ADVISOR_AGENT_ENROLLMENT_TOKEN="$GA_TOKEN" docker run --rm -i --network host --add-host "app.localhost:${GA_IP}" \
      -v "$rel/out:/release:ro" -e ADVISOR_AGENT_ENROLLMENT_TOKEN -e URL="$GA_URL" "$AGENT_INSTALL_IMAGE" bash -euo pipefail -c '
      T="$ADVISOR_AGENT_ENROLLMENT_TOKEN"; unset ADVISOR_AGENT_ENROLLMENT_TOKEN
      fail() { echo "FALHOU: $1"; shift; for f in "$@"; do echo "--- $f:"; cat "$f" 2>/dev/null || true; done; exit 1; }
      trap "echo \"FALHOU (linha \$LINENO): \$BASH_COMMAND\"" ERR
      command -v useradd >/dev/null && command -v runuser >/dev/null || dnf -y -q install shadow-utils util-linux >/dev/null
      command -v gpgv >/dev/null || dnf -y -q install gnupg2 >/dev/null
      # O comando do app (sem sudo: já é root), com o download local e --no-start.
      curl -fsSL "$URL/agent/install.sh" | bash -s -- --token "$T" --url "$URL" --download-url file:///release/releases --no-start >/tmp/inst.log 2>&1 ||
        fail "instalação pelo comando do app" /tmp/inst.log
      if grep -q "MODO DE DESENVOLVIMENTO" /tmp/inst.log; then fail "release assinada mostrou a faixa de desenvolvimento" /tmp/inst.log; fi
      if grep -qF "$T" /tmp/inst.log; then echo "token apareceu na saída do instalador"; exit 1; fi
      runuser -u advisor-agent -- /opt/advisor-agent/bin/advisor-agent -config /etc/advisor-agent/agent.json >/tmp/agent.log 2>&1 &
      pid=$!
      for _ in $(seq 1 60); do grep -q "config remota recebida" /tmp/agent.log && break; sleep 1; done
      kill -TERM "$pid"; rc_agent=0; wait "$pid" || rc_agent=$?
      [[ $rc_agent -eq 0 || $rc_agent -eq 143 ]] || fail "agente saiu com código $rc_agent" /tmp/agent.log
      grep -q "config remota recebida" /tmp/agent.log || fail "agente não recebeu a config remota em 60 s" /tmp/agent.log
      echo "comando do app: install.sh servido pela api, assinatura OpenPGP conferida, agente conectado"' || rc=1
  fi
  # A api volta à configuração do .env, mesmo se algo falhou.
  api_restart || { echo "a api não voltou à configuração do .env"; rc=1; }
  docker run --rm -v "$rel:/r" "$GO_IMAGE" rm -rf /r/dist /r/out >/dev/null 2>&1; rm -rf "$rel"
  [[ $rc -eq 0 ]] || return 1
  go_agent_online || return 1
  echo "agente instalado pelo comando do app online no app"
}
host_metrics_isolated() {
  # Métricas do servidor (E09-25, T-121): o binário real, na própria VM, com o isolamento da unit do
  # install.sh (lido de lá, para nunca divergir) e um usuário sem privilégio. "advisor-agent host" só
  # mostra a leitura: não usa config, credencial nem rede. Não toca no agente instalado na VM.
  [[ -d /run/systemd/system ]] || { echo "systemd não está ativo nesta máquina"; return 1; }
  local as=() dir rc=0
  if [[ $EUID -ne 0 ]]; then
    sudo -n true 2>/dev/null || { echo "esta etapa precisa de root ou de sudo sem senha (systemd-run)"; return 1; }
    as=(sudo -n)
  fi
  # /opt/*/bin, como na instalação: /tmp e /root ficam escondidos do serviço.
  dir="$("${as[@]}" mktemp -d /opt/advisor-vmtest.XXXXXX)" || return 1
  host_metrics_check "$dir" || rc=1
  "${as[@]}" rm -rf -- "$dir"
  return $rc
}
host_metrics_check() { # host_metrics_check <pasta em /opt>; usa "as" de quem chama
  local dir="$1" out="$1/bin/advisor-agent" line props=() run
  "${as[@]}" chmod 0755 "$dir" && "${as[@]}" mkdir "$dir/bin" || return 1
  git archive --format=tar HEAD agent | docker run --rm -i "${GO_CACHE[@]}" -e CGO_ENABLED=0 -e GOFLAGS=-mod=readonly \
    -e GOTOOLCHAIN=local "$GO_IMAGE" bash -euo pipefail -c '
    mkdir /repo && cd /repo && tar -x && cd agent
    go build -trimpath -o /tmp/advisor-agent ./cmd/advisor-agent >&2 && cat /tmp/advisor-agent' |
    "${as[@]}" tee "$out" >/dev/null
  [[ "${PIPESTATUS[*]}" == "0 0 0" && -s "$out" ]] || { echo "build do agente falhou"; return 1; }
  "${as[@]}" chmod 0755 "$dir/bin" "$out" || return 1
  if command -v restorecon >/dev/null; then "${as[@]}" restorecon -R "$dir" || return 1; fi

  while IFS= read -r line; do
    case "$line" in
      '' | '#'* | Type=* | User=* | Group=* | ExecStart=* | Restart* | TimeoutStopSec=* | KillSignal=* | ReadWritePaths=*) ;;
      *) props+=(-p "$line") ;;
    esac
  done < <(awk '/^\[Service\]/{f=1;next} /^\[Install\]/{f=0} f' agent/installer/install.sh)
  local want
  for want in ProtectSystem=strict ProtectHome=yes ProtectProc=invisible PrivateDevices=yes PrivateTmp=yes CapabilityBoundingSet= NoNewPrivileges=yes; do
    [[ " ${props[*]} " == *" $want "* ]] || { echo "isolamento sem $want: a unit do install.sh mudou?"; return 1; }
  done
  # -p ReadWritePaths: a unit monta a pasta de dados por cima da raiz; aqui, a pasta do teste.
  run=("${as[@]}" systemd-run --quiet --wait --pipe --collect -p User=nobody "${props[@]}" -p "ReadWritePaths=$dir")
  "${run[@]}" /bin/sh -c '[ ! -e /proc/1 ] && ! ls /home >/dev/null 2>&1 && [ ! -w /etc ]' ||
    { echo "o isolamento da unit não está valendo nesta VM"; return 1; }
  local got; got="$("${run[@]}" "$out" host)" || { echo "advisor-agent host falhou no isolamento:"; echo "$got"; return 1; }
  echo "$got"

  local fail=0
  val() { awk -v k="$1" '$1 == k { print $2; f = 1 } END { exit !f }' <<<"$got"; }
  near() { # near <nome> <esperado> <tolerância>
    local v; v="$(val "$1")" || { echo "FALTOU $1"; fail=1; return; }
    awk -v v="$v" -v e="$2" -v t="$3" 'BEGIN { d = v - e; if (d < 0) d = -d; exit !(d <= t) }' ||
      { echo "IMPLAUSÍVEL $1: $v, esperado $2 ± $3"; fail=1; }
  }
  local total size
  total="$(awk '$1 == "MemTotal:" { printf "%.0f", $2 * 1024 }' /proc/meminfo)"
  size="$(df -B1 --output=size / | tail -n 1 | tr -d ' ')"
  near host_memory_total_bytes "$total" 0
  near host_memory_available_bytes "$(awk '$1 == "MemAvailable:" { printf "%.0f", $2 * 1024 }' /proc/meminfo)" $((total / 5))
  near host_swap_total_bytes "$(awk '$1 == "SwapTotal:" { printf "%.0f", $2 * 1024 }' /proc/meminfo)" 0
  near host_cpu_count "$(grep -c '^cpu[0-9]' /proc/stat)" 0
  near host_cpu_usage_ratio 0.5 0.5
  near host_cpu_iowait_ratio 0.5 0.5
  near host_load1 "$(cut -d' ' -f1 /proc/loadavg)" 5
  near host_uptime_ms "$(awk '{ printf "%.0f", $1 * 1000 }' /proc/uptime)" 60000
  near 'host_filesystem_size_bytes{mount="/"}' "$size" 0
  near 'host_filesystem_available_bytes{mount="/"}' "$(df -B1 --output=avail / | tail -n 1 | tr -d ' ')" $((size / 20))
  local name type
  while read -r name type; do
    case "$type" in
      disk) [[ "$name" == zram* || "$name" == fd* ]] || val "host_disk_read_bytes_total{device=\"$name\"}" >/dev/null ||
        { echo "FALTOU o disco $name"; fail=1; } ;;
      part | lvm | loop | rom | raid*) ! val "host_disk_read_bytes_total{device=\"$name\"}" >/dev/null ||
        { echo "CONTADO EM DOBRO: $name ($type)"; fail=1; } ;;
    esac
  done < <(lsblk -nro KNAME,TYPE | sort -u)
  for name in /sys/class/net/*; do
    if [[ -e "$name/device" ]]; then
      val "host_network_received_bytes_total{interface=\"${name##*/}\"}" >/dev/null || { echo "FALTOU a placa ${name##*/}"; fail=1; }
    elif val "host_network_received_bytes_total{interface=\"${name##*/}\"}" >/dev/null; then
      echo "interface virtual contada: ${name##*/}"; fail=1
    fi
  done
  if grep -E 'mount="(/var/lib/docker/|/run/|/proc|/sys|/dev)' <<<"$got"; then echo "montagem virtual ou de contêiner contada"; fail=1; fi
  [[ $fail -eq 0 ]] || return 1
  echo "métricas do servidor plausíveis, lidas como nobody no isolamento da unit"
}
agent_installer_linux() {
  # install.sh (E09-19) num contêiner Rocky Linux 10, contra a plataforma subida no compose. A árvore
  # de distribuição sai do commit como num release (build-release.sh build → sign-release.sh →
  # layout --dev), mas com ADVISOR_SIGNING_MODE=dev e ADVISOR_ALLOW_DEV_SIGNING=1: não há chave de
  # release na VM (ADR-0006), então o
  # instalador confere só o checksum e mostra a faixa de desenvolvimento. O modo required (chave
  # descartável) é testado no pnpm verify (scripts/signing). Sem systemd no contêiner: --no-start,
  # unit conferida como arquivo e agente rodado como o usuário do serviço; sem --no-start o
  # instalador recusa (passo 2c).
  go_agent_setup instalador || return 1
  local rel; rel="$(mktemp -d)"; mkdir -p "$rel/dist" "$rel/out" "$rel/raw"
  git show HEAD:agent/installer/install.sh >"$rel/raw/install.sh"
  git archive --format=tar HEAD agent | docker run --rm -i "${GO_CACHE[@]}" -v "$rel/dist:/dist" \
    -e CGO_ENABLED=0 -e GOFLAGS=-mod=readonly -e GOTOOLCHAIN=local "$GO_IMAGE" bash -euo pipefail -c '
    mkdir /repo && cd /repo && tar -x
    VERSION=0.0.0-vm bash agent/installer/build-release.sh build /dist
    chmod -R a+rwX /dist' || { rm -rf "$rel"; return 1; }
  git archive --format=tar HEAD scripts/signing agent/installer | docker run --rm -i -v "$rel/dist:/dist" -v "$rel/out:/out" \
    "$NODE_IMAGE" bash -euo pipefail -c '
    mkdir /repo && cd /repo && tar -x
    ADVISOR_SIGNING_MODE=dev ADVISOR_ALLOW_DEV_SIGNING=1 bash scripts/signing/sign-release.sh /dist
    if VERSION=0.0.0-vm bash agent/installer/build-release.sh layout /dist /recusado 2>/dev/null; then
      echo "ERRO: layout aceitou dist de desenvolvimento sem --dev"; exit 1
    fi
    VERSION=0.0.0-vm bash agent/installer/build-release.sh layout --dev /dist /out
    grep -q "^ADVISOR_RELEASE_SIGNING=.dev." /out/install.sh
    # Espelho no formato do GitHub Releases (D-15): assets planos por versão e em latest.
    test -f /out/releases/download/v0.0.0-vm/SHA256SUMS && test -f /out/releases/latest/download/advisor-agent_linux_amd64
    chmod -R a+rwX /dist /out' || { docker run --rm -v "$rel:/r" "$GO_IMAGE" rm -rf /r/dist /r/out >/dev/null 2>&1; rm -rf "$rel"; return 1; }
  local rc=0
  ADVISOR_AGENT_ENROLLMENT_TOKEN="$GA_TOKEN" docker run --rm -i --network host --add-host "app.localhost:${GA_IP}" \
    -v "$rel/out:/release:ro" -v "$rel/raw:/raw:ro" -e ADVISOR_AGENT_ENROLLMENT_TOKEN -e URL="$GA_URL" "$AGENT_INSTALL_IMAGE" bash -euo pipefail -c '
    T="$ADVISOR_AGENT_ENROLLMENT_TOKEN"; unset ADVISOR_AGENT_ENROLLMENT_TOKEN
    # Toda checagem que falha diz o quê e mostra os logs; o trap pega o que ainda sair por set -e
    # (o texto do comando, sem expandir: o token não aparece).
    fail() { echo "FALHOU: $1"; shift; for f in "$@"; do echo "--- $f:"; cat "$f" 2>/dev/null || true; done; exit 1; }
    want() { [[ "$2" == $3 ]] || fail "$1: obtido [$2], esperado [$3]"; }
    trap "echo \"FALHOU (linha \$LINENO): \$BASH_COMMAND\"" ERR
    command -v useradd >/dev/null && command -v runuser >/dev/null || dnf -y -q install shadow-utils util-linux >/dev/null
    grep PRETTY_NAME /etc/os-release
    # 1. install.sh do repositório (sem passar pelo build): falha fechado.
    if bash /raw/install.sh --token "$T" --url "$URL" --download-url file:///release/releases --no-start >/tmp/raw.log 2>&1; then
      echo "install.sh sem verificação embutida instalou"; exit 1; fi
    grep -q "não passou pelo build de distribuição" /tmp/raw.log || fail "install.sh cru: mensagem esperada ausente" /tmp/raw.log
    echo "install.sh do repositório (sem chave/verificação) recusa instalar"
    # 2. Binário adulterado: checksum não confere, nada é instalado.
    mkdir -p /bad/latest && cp -r /release/releases/latest/download /bad/latest/ && printf x >>/bad/latest/download/advisor-agent_linux_amd64
    if ADVISOR_ALLOW_DEV_SIGNING=1 bash /release/install.sh --token "$T" --url "$URL" --download-url file:///bad --no-start >/tmp/bad.log 2>&1; then
      echo "binário adulterado foi aceito"; exit 1; fi
    grep -q "checksum de advisor-agent_linux_amd64 não confere" /tmp/bad.log || fail "binário adulterado: mensagem esperada ausente" /tmp/bad.log
    if id advisor-agent >/dev/null 2>&1; then echo "usuário criado mesmo com binário adulterado"; exit 1; fi
    echo "binário adulterado recusado (checksum), nada instalado"
    # 2b. Pacote de desenvolvimento: sem a trava no ambiente, ou de um servidor, não instala.
    if bash /release/install.sh --token "$T" --url "$URL" --download-url file:///release/releases --no-start >/tmp/nodev.log 2>&1; then
      echo "pacote dev instalou sem ADVISOR_ALLOW_DEV_SIGNING=1"; exit 1; fi
    grep -q "ADVISOR_ALLOW_DEV_SIGNING=1" /tmp/nodev.log || fail "pacote dev sem trava: mensagem esperada ausente" /tmp/nodev.log
    export ADVISOR_ALLOW_DEV_SIGNING=1
    if bash /release/install.sh --token "$T" --url "$URL" --download-url https://downloads.exemplo.test --no-start >/tmp/remote.log 2>&1; then
      echo "pacote dev aceitou download de servidor"; exit 1; fi
    grep -q "só instala de file://, localhost ou \*.localhost" /tmp/remote.log || fail "pacote dev remoto: mensagem esperada ausente" /tmp/remote.log
    if id advisor-agent >/dev/null 2>&1; then echo "usuário criado por pacote dev recusado"; exit 1; fi
    echo "pacote dev: exige ADVISOR_ALLOW_DEV_SIGNING=1 e só instala de file:// ou localhost"
    # 2c. Sem systemd ativo (este contêiner) e sem --no-start: recusa antes de criar o usuário ou
    # gastar o token.
    if bash /release/install.sh --token "$T" --url "$URL" --download-url file:///release/releases >/tmp/nosd.log 2>&1; then
      echo "instalou sem systemd e sem --no-start"; exit 1; fi
    grep -q "systemd não está ativo nesta máquina" /tmp/nosd.log || fail "sem systemd: mensagem esperada ausente" /tmp/nosd.log
    if id advisor-agent >/dev/null 2>&1; then echo "usuário criado sem systemd"; exit 1; fi
    echo "sem systemd: exige --no-start e recusa antes de tudo (token não gasto)"
    # 3. Instalação, com o token pela entrada padrão (--token-stdin).
    printf "%s\n" "$T" | bash /release/install.sh --token-stdin --url "$URL" --download-url file:///release/releases --no-start >/tmp/inst.log 2>&1 ||
      fail "instalação" /tmp/inst.log
    grep -q "MODO DE DESENVOLVIMENTO" /tmp/inst.log || fail "faixa de desenvolvimento ausente" /tmp/inst.log
    grep -q "systemd não está ativo: a unit será gravada" /tmp/inst.log || fail "aviso de systemd ausente" /tmp/inst.log
    if grep -qF "$T" /tmp/inst.log; then echo "token apareceu na saída do instalador"; exit 1; fi
    want "shell do usuário" "$(getent passwd advisor-agent | cut -d: -f7)" "*/nologin"
    want "/var/lib/advisor-agent" "$(stat -c "%U %a" /var/lib/advisor-agent)" "advisor-agent 700"
    want "identity.json" "$(stat -c "%U %a" /var/lib/advisor-agent/identity.json)" "advisor-agent 600"
    want "agent.json" "$(stat -c "%U:%G %a" /etc/advisor-agent/agent.json)" "root:advisor-agent 640"
    want "binário" "$(stat -c "%U %a" /opt/advisor-agent/bin/advisor-agent)" "root 755"
    want "unit" "$(stat -c "%U %a" /etc/systemd/system/advisor-agent.service)" "root 644"
    runuser -u advisor-agent -- /opt/advisor-agent/bin/advisor-agent -check-config -config /etc/advisor-agent/agent.json >/tmp/check.log 2>&1 ||
      fail "-check-config como advisor-agent" /tmp/check.log /etc/advisor-agent/agent.json
    for d in User=advisor-agent ProtectSystem=strict ProtectProc=invisible SystemCallFilter=@system-service RestrictNamespaces=yes ProtectClock=yes ProtectHostname=yes; do
      grep -qx "$d" /etc/systemd/system/advisor-agent.service || fail "unit sem $d" /etc/systemd/system/advisor-agent.service
    done
    echo "instalado: usuário sem login, identity.json 0600, config 0640, unit systemd endurecida"
    # 4. O agente como o usuário do serviço (o que a unit faria).
    runuser -u advisor-agent -- /opt/advisor-agent/bin/advisor-agent -config /etc/advisor-agent/agent.json >/tmp/agent.log 2>&1 &
    pid=$!
    for _ in $(seq 1 60); do grep -q "config remota recebida" /tmp/agent.log && break; sleep 1; done
    kill -TERM "$pid"
    # O runuser repassa o SIGTERM ao agente e, quando ele termina, se mata com o mesmo sinal
    # (util-linux): 143 é o esperado. Com set -e, um "wait" seco encerrava o passo sem mensagem.
    rc_agent=0; wait "$pid" || rc_agent=$?
    [[ $rc_agent -eq 0 || $rc_agent -eq 143 ]] || fail "agente saiu com código $rc_agent" /tmp/agent.log
    grep -q "config remota recebida" /tmp/agent.log || fail "agente não recebeu a config remota em 60 s" /tmp/agent.log
    grep -q "agente parado" /tmp/agent.log || fail "agente não registrou a parada limpa" /tmp/agent.log
    echo "agente rodou como advisor-agent: heartbeat, config remota e parada limpa"
    # 5. Reinstalar sem token mantém a credencial; desinstalar remove tudo com --purge.
    bash /release/install.sh --download-url file:///release/releases --no-start >/tmp/re.log 2>&1 || fail "reinstalação sem token" /tmp/re.log
    grep -q "credencial existente mantida" /tmp/re.log || fail "reinstalação não manteve a credencial" /tmp/re.log
    # Backup por script (T-135): usuário comum roda, o agente (outro usuário) lê, e a desinstalação
    # não pode parar o backup que está no cron.
    useradd -m rotina
    bk=/var/lib/advisor-agent-backups/noturno
    install -d -m 0755 /var/lib/advisor-agent-backups "$bk"
    install -d -m 0755 -o rotina "$bk/run"
    printf "{\"name\":\"noturno\",\"instanceRef\":\"x\",\"intervalSeconds\":86400,\"registeredAt\":\"%s\",\"uid\":%s}" \
      "$(date -u +%FT%TZ)" "$(id -u rotina)" >"$bk/job.json"
    chmod 0644 "$bk/job.json"
    rcb=0; runuser -u rotina -- /opt/advisor-agent/bin/advisor-agent backup run noturno -- /bin/sh -c "exit 9" >/tmp/bk.log 2>&1 || rcb=$?
    want "código de saída do backup" "$rcb" 9
    runuser -u rotina -- /opt/advisor-agent/bin/advisor-agent backup run noturno -- true >>/tmp/bk.log 2>&1 || fail "backup run" /tmp/bk.log
    if grep -q AVISO /tmp/bk.log; then fail "backup run não anotou o resultado" /tmp/bk.log; fi
    runuser -u advisor-agent -- /opt/advisor-agent/bin/advisor-agent backup list >/tmp/bl.log 2>&1 || fail "backup list" /tmp/bl.log
    grep -q "código de saída 0" /tmp/bl.log || fail "o agente não leu o resultado do backup" /tmp/bl.log
    mkdir -p /etc/cron.d
    echo "0 2 * * * rotina /opt/advisor-agent/bin/advisor-agent backup run noturno -- /bin/echo copiado" >/etc/cron.d/rotina
    bash /release/install.sh --uninstall >/tmp/un.log 2>&1 || fail "--uninstall" /tmp/un.log
    want "backup do cron depois da desinstalação" "$(runuser -u rotina -- /opt/advisor-agent/bin/advisor-agent backup run noturno -- /bin/echo copiado)" copiado
    rm -f /etc/cron.d/rotina
    echo "backup por script: anotado como usuário comum, lido pelo agente e vivo após --uninstall"
    want "identity.json após --uninstall" "$(stat -c "%U" /var/lib/advisor-agent/identity.json)" root
    want "agent.json após --uninstall" "$(stat -c "%U:%G" /etc/advisor-agent/agent.json)" root:root
    echo "--uninstall sem --purge: dados mantidos passam para root antes do userdel"
    bash /release/install.sh --uninstall --purge >/tmp/purge.log 2>&1 || fail "--uninstall --purge" /tmp/purge.log
    if id advisor-agent >/dev/null 2>&1; then fail "usuário não removido" /tmp/purge.log; fi
    for f in /opt/advisor-agent /var/lib/advisor-agent /var/lib/advisor-agent-backups /etc/advisor-agent /etc/systemd/system/advisor-agent.service; do
      [[ ! -e "$f" ]] || fail "$f ficou após --uninstall --purge" /tmp/purge.log
    done
    echo "reinstalação mantém a credencial; --uninstall --purge remove usuário, binário e dados"' || rc=1
  docker run --rm -v "$rel:/r" "$GO_IMAGE" rm -rf /r/dist /r/out >/dev/null 2>&1 || true
  rm -rf "$rel"
  [[ $rc -eq 0 ]] || return 1
  go_agent_online || return 1
  echo "agente instalado aparece online no app"
}
vm_delete_series() {
  # D-12: depois do expurgo no PostgreSQL, o worker apaga as séries da organização com
  # POST /api/v1/admin/tsdb/delete_series. Aqui, a mesma chamada sobre a organização do
  # agent_flow (o prazo real de 30 dias não cabe no teste): as séries dela somem.
  # A chamada do worker em si está nos testes unitários (VM falso).
  af_context || return 1
  local org="${AF[6]}" q sel before after i
  vm_get() { "${COMPOSE[@]}" exec -T victoriametrics wget -qO- "$@"; }
  sel="$(printf '{organization_id="%s"}' "$org" | sed 's/{/%7B/; s/}/%7D/; s/"/%22/g; s/=/%3D/')"
  before="$(vm_get "http://127.0.0.1:8428/api/v1/series?match%5B%5D=$sel")"
  [[ "$before" == *"\"organization_id\":\"$org\""* ]] || { echo "sem séries da organização antes: $before"; return 1; }
  vm_get --post-data "match%5B%5D=$sel" "http://127.0.0.1:8428/api/v1/admin/tsdb/delete_series" >/dev/null ||
    { echo "delete_series recusado"; return 1; }
  for i in $(seq 1 10); do
    after="$(vm_get "http://127.0.0.1:8428/api/v1/series?match%5B%5D=$sel")"
    [[ "$after" != *"\"organization_id\":\"$org\""* ]] && break
    sleep 1
  done
  [[ "$after" != *"\"organization_id\":\"$org\""* ]] || { echo "séries continuam: $after"; return 1; }
  echo "séries da organização $org apagadas do VictoriaMetrics"
}
platform_metrics() {
  # Observabilidade (E01-24): api e worker enviam métricas por push ao VictoriaMetrics.
  # A consulta roda DENTRO do contêiner do VM (rede interna); o VM não publica porta.
  # /api/v1/series lê o índice, sem o atraso de ~30 s das consultas instantâneas.
  local i out ok_api="" ok_worker=""
  vm_get() { "${COMPOSE[@]}" exec -T victoriametrics wget -qO- "http://127.0.0.1:8428$1"; }
  for i in $(seq 1 45); do
    [[ -n "$ok_api" ]] ||
      { out="$(vm_get '/api/v1/series?match%5B%5D=advisor_http_requests_total%7Bjob%3D%22api%22%7D')" &&
        [[ "$out" == *'"route":"/api/v1/auth/login"'* ]] && ok_api=1; }
    [[ -n "$ok_worker" ]] ||
      { out="$(vm_get '/api/v1/series?match%5B%5D=advisor_queue_jobs%7Bjob%3D%22worker%22%2Cqueue%3D%22notifications.email.dlq%22%7D')" &&
        [[ "$out" == *'"state":"waiting"'* ]] && ok_worker=1; }
    [[ -n "$ok_api" && -n "$ok_worker" ]] && break
    sleep 2
  done
  [[ -n "$ok_api" ]] && echo "api: séries advisor_http_requests_total no VictoriaMetrics" ||
    echo "api: nenhuma série advisor_http_requests_total{job=\"api\"} (rota de login)"
  [[ -n "$ok_worker" ]] && echo "worker: séries advisor_queue_jobs (fila + DLQ) no VictoriaMetrics" ||
    echo "worker: nenhuma série advisor_queue_jobs{job=\"worker\"}"
  [[ -n "$ok_api" && -n "$ok_worker" ]] || { "${COMPOSE[@]}" logs api worker 2>&1 | grep -i 'métricas' | tail -n 5; return 1; }
  # Cardinalidade: nenhum valor do rótulo route pode conter UUID (ids de organização/usuário).
  local routes; routes="$(vm_get '/api/v1/label/route/values')" || return 1
  if grep -Eiq '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}' <<<"$routes"; then
    echo "rótulo route contém UUID (cardinalidade alta): $routes"; return 1
  fi
  echo "rótulo route sem ids: $(grep -o '"/[^"]*"' <<<"$routes" | wc -l) rotas distintas"
  # O VM continua fora do Traefik: pela entrada local não há rota para ele nem /metrics na API.
  local bind code; bind="$(traefik_bind)"
  code="$(curl -sS -o /dev/null -w '%{http_code}' -H 'Host: app.localhost' "http://${bind}/api/v1/import/prometheus")"
  echo "app.localhost/api/v1/import/prometheus via Traefik → $code (esperado 404: a API não tem essa rota)"
  [[ "$code" == "404" ]]
}
STAGING_ENV=infrastructure/docker/.env.staging
STAGING=(docker compose -f infrastructure/docker/compose.staging.yml --env-file "$STAGING_ENV")
staging_images() {
  # Imagens de produção do commit testado (E01-25): contexto = git archive, tag = commit.
  local args=() tag rev user svc head
  [[ -f "$STAGING_ENV" ]] && args=(--env-file "$STAGING_ENV")
  bash scripts/build-images.sh "${args[@]}" || return 1
  head="$(git rev-parse HEAD)"; tag="$(git rev-parse --short=12 HEAD)"
  for svc in api worker app marketing; do
    rev="$(docker image inspect -f '{{index .Config.Labels "org.opencontainers.image.revision"}}' "advisor-$svc:$tag")" || return 1
    user="$(docker image inspect -f '{{.Config.User}}' "advisor-$svc:$tag")"
    echo "advisor-$svc:$tag → revision $rev, usuário $user"
    [[ "$rev" == "$head" && "$user" == node ]] || { echo "rótulo de revisão ou usuário errado"; return 1; }
  done
  # O staging só usa imagens prontas: nenhum "build:" e versões de terceiros obrigatórias.
  if grep -Eq '^[[:space:]]+build:' infrastructure/docker/compose.staging.yml; then
    echo "compose.staging.yml não pode ter build:"; return 1
  fi
  # Ambiente limpo (env -i): só os segredos com valor fictício; as imagens de terceiros ficam vazias.
  local out; out="$(env -i PATH="$PATH" HOME="$HOME" ADVISOR_VERSION="$tag" REDIS_PASSWORD=x JWT_SECRET=x AGENT_CREDENTIAL_KEY=x \
    ADVISOR_APP_PASSWORD=x ADVISOR_MIGRATOR_PASSWORD=x \
    docker compose -f infrastructure/docker/compose.staging.yml --env-file /dev/null config -q 2>&1)" && { echo "o compose de staging aceitou subir sem versões fixas"; return 1; }
  [[ "$out" == *'fixe a versão'* ]] || { echo "$out"; return 1; }
  echo "compose de staging recusa imagens de terceiros sem versão fixa"
}
staging_up() {
  # Sobe o staging com as imagens recém-geradas, aplica as migrations no advisor_staging e
  # confere o endurecimento. Fica no ar depois do teste (projeto advisor-staging).
  # Sprint 3: .env.staging criado antes do Agent Gateway ganha a chave das credenciais.
  if ! grep -Eq '^AGENT_CREDENTIAL_KEY=.{40,}' "$STAGING_ENV"; then
    sed -i '/^AGENT_CREDENTIAL_KEY=/d' "$STAGING_ENV"
    echo "AGENT_CREDENTIAL_KEY=$(openssl rand -base64 32)" >>"$STAGING_ENV"
    echo "AGENT_CREDENTIAL_KEY gerado e gravado em $STAGING_ENV"
  fi
  set -a; . "$STAGING_ENV"; set +a
  export ADVISOR_VERSION; ADVISOR_VERSION="$(git rev-parse --short=12 HEAD)"
  local out; out="$("${STAGING[@]}" run --rm migrate 2>&1)"; local rc=$?
  echo "$out" | tail -n 5
  if [[ $rc -ne 0 ]]; then
    [[ "$out" == *"pg_hba.conf"* || "$out" == *"does not exist"* ]] && {
      echo "Prepare o banco advisor_staging uma vez, como root:"
      echo "  sudo -u postgres psql -v migrator_pw=\"'<senha>'\" -v app_pw=\"'<senha>'\" -f scripts/vm/setup-postgres.sql"
      echo "  bash scripts/vm/allow-docker-postgres.sh"
    }
    return 1
  fi
  if ! "${STAGING[@]}" up -d --wait --wait-timeout 300; then
    "${STAGING[@]}" ps; "${STAGING[@]}" logs --tail 20; return 1
  fi
  local bind="${STAGING_TRAEFIK_BIND:-127.0.0.1:8180}" app="${STAGING_APP_HOST:-app.staging.localhost}"
  local site="${STAGING_SITE_HOST:-staging.localhost}" page code home
  page="$(curl -fsS -H "Host: $app" "http://${bind}/entrar")" && [[ "$page" == *'lang="pt-BR"'* ]] ||
    { echo "app do staging não respondeu em $app"; return 1; }
  code="$(curl -sS -o /dev/null -w '%{http_code}' -H "Host: $app" "http://${bind}/api/v1/me")"
  [[ "$code" == 401 ]] || { echo "api do staging: /api/v1/me → $code (esperado 401)"; return 1; }
  home="$(curl -fsS -H "Host: $site" "http://${bind}/")" && [[ "$home" == *'lang="pt-BR"'* ]] ||
    { echo "site do staging não respondeu em $site"; return 1; }
  echo "staging no ar: app, api (/api/v1/me → 401) e site via Traefik em $bind"
  # Endurecimento: sistema de arquivos read-only, sem porta publicada (exceto o Traefik), imagem do commit.
  local svc cid
  for svc in api worker app marketing redis victoriametrics; do
    cid="$("${STAGING[@]}" ps -q "$svc")"
    [[ -n "$cid" ]] || { echo "staging: $svc não está rodando"; return 1; }
    [[ -z "$(docker port "$cid")" ]] || { echo "staging: $svc publica portas"; return 1; }
    [[ "$(docker inspect -f '{{.HostConfig.ReadonlyRootfs}}' "$cid")" == true ]] ||
      { echo "staging: $svc sem read_only"; return 1; }
  done
  if "${STAGING[@]}" exec -T api sh -c 'touch /app/gravavel' 2>/dev/null; then
    echo "staging: a api conseguiu gravar em /app"; return 1
  fi
  echo "staging: read-only e sem portas publicadas (api, worker, app, marketing, redis, victoriametrics)"
}
public_hosts() {
  # Só quando a publicação está configurada no .env. Passa se a Cloudflare alcançou a origem:
  # 200 (site/app), 401 (API sem sessão) ou redirecionamento do Cloudflare Access.
  set -a; . infrastructure/docker/.env; set +a
  # Com set -u, variável ausente abortaria o script inteiro sem o RESUMO.
  [[ -n "${SITE_PUBLIC_HOST:-}" ]] || { echo "APP_PUBLIC_HOST definido, mas falta SITE_PUBLIC_HOST no .env"; return 1; }
  local ok=0 url code
  for url in "https://${SITE_PUBLIC_HOST}/" "https://${APP_PUBLIC_HOST}/entrar" "https://${APP_PUBLIC_HOST}/api/v1/me"; do
    code="$(curl -sS -o /dev/null -w '%{http_code}' --max-time 15 "$url")"
    echo "$url → $code"
    [[ "$code" =~ ^(200|302|401|403)$ ]] || ok=1
  done
  local hdr; hdr="$(curl -sS -o /dev/null -D - --max-time 15 "https://${SITE_PUBLIC_HOST}/")"
  if grep -qi '^x-robots-tag: noindex' <<<"$hdr"; then
    echo "site público com X-Robots-Tag noindex"
  else
    echo "site público SEM X-Robots-Tag noindex"; ok=1
  fi
  return "$ok"
}
worker_running() {
  # O worker do compose conectou no Redis e iniciou o consumidor da fila de e-mail.
  local _
  for _ in $(seq 1 30); do
    if [[ "$("${COMPOSE[@]}" logs worker 2>&1)" == *'consumidor iniciado'* ]]; then
      echo "worker: consumidor iniciado"
      # Expurgo de organizações (E01-23): roda na partida, com acesso ao PostgreSQL da VM.
      # Se o worker subiu antes da migration 0003, ele tenta de novo a cada 15 s.
      local logs i
      for i in $(seq 1 40); do
        logs="$("${COMPOSE[@]}" logs worker 2>&1)"
        if [[ "$logs" == *'expurgo de organizações encerradas desligado'* || "$logs" == *'falha no expurgo'* ]]; then
          grep -E 'expurgo' <<<"$logs" | tail -n 5
          return 1
        fi
        if [[ "$logs" == *'expurgo de organizações verificado'* ]]; then
          echo "worker: expurgo de organizações ativo"
          return 0
        fi
        sleep 1
      done
      grep -E 'expurgo' <<<"$logs" | tail -n 5
      return 1
    fi
    sleep 1
  done
  "${COMPOSE[@]}" logs --tail 30 worker
  return 1
}
no_public_ports() {
  # Redis, VictoriaMetrics e worker não podem ter porta publicada no host.
  # (O "docker compose port" de versões recentes imprime ":0" e sai com 0 quando não há porta,
  #  por isso olhamos as portas publicadas do contêiner diretamente.)
  local svc cid published
  for svc in redis victoriametrics worker api app; do
    cid="$("${COMPOSE[@]}" ps -q "$svc")"
    [[ -n "$cid" ]] || { echo "serviço $svc não está rodando"; return 1; }
    published="$(docker port "$cid")"
    if [[ -n "$published" ]]; then echo "$svc publica portas: $published"; return 1; fi
    echo "$svc: nenhuma porta publicada"
  done
}
traefik_route() {
  local bind; bind="$(grep -E '^TRAEFIK_BIND=' infrastructure/docker/.env | cut -d= -f2)"
  bind="${bind:-127.0.0.1:8080}"
  local body; body="$(curl -fsS -H 'Host: whoami.localhost' "http://${bind}/")" || return 1
  [[ "$body" == *Hostname* ]]
}
marketing_route() {
  # Site público (S1-18) servido pelo Traefik em Host(localhost), sem porta própria publicada.
  local bind cid; bind="$(grep -E '^TRAEFIK_BIND=' infrastructure/docker/.env | cut -d= -f2)"
  bind="${bind:-127.0.0.1:8080}"
  cid="$("${COMPOSE[@]}" ps -q marketing)"
  [[ -n "$cid" ]] || { echo "serviço marketing não está rodando"; return 1; }
  [[ -z "$(docker port "$cid")" ]] || { echo "marketing publica portas"; return 1; }
  local home sitemap  # em variável: grep -q fecharia o pipe cedo e o pipefail acusaria o curl
  home="$(curl -fsS -H 'Host: localhost' "http://${bind}/")" || return 1
  sitemap="$(curl -fsS -H 'Host: localhost' "http://${bind}/sitemap.xml")" || return 1
  [[ "$home" == *'lang="pt-BR"'* && "$sitemap" == *'/planos'* ]]
}
postgres_checks() {
  set -a; . infrastructure/docker/.env; set +a
  PGPASSWORD="$ADVISOR_MIGRATOR_PASSWORD" psql -h "${PGHOST:-127.0.0.1}" -p "${PGPORT:-5432}" \
    -U advisor_migrator -d advisor_test -v ON_ERROR_STOP=1 -Atc 'select version()' &&
  PGPASSWORD="$ADVISOR_APP_PASSWORD" psql -h "${PGHOST:-127.0.0.1}" -p "${PGPORT:-5432}" \
    -U advisor_app -d advisor_test -v ON_ERROR_STOP=1 -Atc \
    "select case when rolbypassrls or rolsuper then 'ERRO: advisor_app ignora RLS' else 'ok' end from pg_roles where rolname = current_user" \
    >"$LOG.pg" 2>&1
  # Não usar "tee /dev/stderr": reabrir /dev/stderr trunca o arquivo de log.
  local out; out="$(cat "$LOG.pg")"; rm -f "$LOG.pg"
  echo "advisor_app: $out"
  [[ "$out" == "ok" ]] || return 1
  # Nenhum papel advisor_* pode ser superusuário nem ignorar RLS (o FORCE deixaria de valer).
  local roles
  roles="$(PGPASSWORD="$ADVISOR_MIGRATOR_PASSWORD" psql -h "${PGHOST:-127.0.0.1}" -p "${PGPORT:-5432}" \
    -U advisor_migrator -d advisor_test -v ON_ERROR_STOP=1 -AtF ' ' -c \
    "SELECT rolname, rolsuper, rolbypassrls FROM pg_roles WHERE rolname LIKE 'advisor\\_%' ORDER BY rolname")" || return 1
  echo "papéis: $(tr '\n' ';' <<<"$roles")"
  [[ -n "$roles" ]] || { echo "nenhum papel advisor_* encontrado"; return 1; }
  if grep -q ' t' <<<"$roles"; then echo "ERRO: papel advisor_* com rolsuper ou rolbypassrls"; return 1; fi
}

# --- execução ---
echo "Log em tempo real, noutro terminal: tail -f $LOG"
# Entradas das etapas isoladas (caminhos no git). Na dúvida, inclua: caminho a mais só faz rodar de novo.
IN_AGENT=(agent packages/contracts/fixtures/agent packages/contracts/src/metrics/catalog.ts)
IN_NODE=(apps packages package.json pnpm-lock.yaml pnpm-workspace.yaml turbo.json tsconfig.base.json scripts/turbo.mjs)
[[ $PULL -eq 0 ]] || step "git pull" git_pull
step "pré-requisitos (docker, compose, psql, curl)" prereqs
step "arquivo infrastructure/docker/.env" env_file
UNIT_STEP="lint + typecheck + testes unitários + build (contêiner ${NODE_IMAGE})"
running "resultado do CI do GitHub para este commit"
CI_OK=0
if tc_ci_passed; then CI_OK=1; else echo "CI sem confirmação para este commit: os testes dele rodam aqui"; fi
ci_once "$UNIT_STEP" unit_tests "" .
ci_once "agente Go: gofmt, vet, testes (buffer, transporte, HMAC, gateway, licenciamento) e build linux/windows (contêiner ${GO_IMAGE})" agent_go_tests "" "${IN_AGENT[@]}"
step "métricas do servidor Linux (E09-25): binário real no isolamento da unit do systemd, valores comparados com a VM" host_metrics_isolated
ci_once "assinatura: build reprodutível do agente e pipeline em modo dev (sem empacotador, SHA256SUMS, falha fechado sem chave)" signing_pipeline "" "${IN_AGENT[@]}" scripts/signing
step_once "coletor SQL Server: GRANT por script, db add e coleta real (contêineres oficiais 2017 e 2025, Developer)" sqlserver_collector "sqlserver_collector_one" "${IN_AGENT[@]}"
ORA_STEP="coletor Oracle: GRANT por script, db add e coleta real (contêiner oficial Oracle AI Database 26ai Free, CDB com FREEPDB1)"
ora_t0=$SECONDS
running "$ORA_STEP"
if reused "$ORA_STEP" oracle_collector oracle_prepare "${IN_AGENT[@]}"; then
  :
elif ora_reason="$(oracle_prepare)"; then
  result "INFO  $(elapsed "$ora_t0")  Oracle: baixar a imagem e subir o contêiner"
  step "$ORA_STEP" oracle_collector
  tc_record oracle_collector "$STEP_KEY" "$STEP_RC"
else
  skip "$ORA_STEP" "$ora_reason"
fi
oracle_cleanup
step "postgresql da VM acessível pelos contêineres" postgres_from_containers
step "docker compose build em grupos e up (redis, victoriametrics, traefik, worker, marketing, api, app)" compose_up
step "migrations no banco advisor_dev (contêiner migrate)" migrations
step "redis, victoriametrics, worker, api e app sem porta publicada" no_public_ports
step "worker: fila de e-mail e expurgo de organizações iniciados" worker_running
step "roteamento do traefik (whoami.localhost)" traefik_route
step "site público via traefik (localhost, sem porta publicada)" marketing_route
step "app e api na mesma origem via traefik (app.localhost)" app_route
# Só onde o instalador já foi ligado uma vez: cada versão nova do agente precisa dos scripts dela no ar.
if grep -q '^AGENT_INSTALLER_AVAILABLE=true' infrastructure/docker/.env 2>/dev/null; then
  step "instalador do agente: scripts da última versão publicada conferidos e no ar" bash scripts/vm/enable-installer.sh
fi
step "limite de tentativas: contadores da rodada anterior do teste zerados" reset_test_rate_limits
step "fluxo ponta a ponta: cadastro → e-mail → login → organização → membros → sessões → redefinir senha" app_flow
step "agent gateway: pré-cadastro → enrollment → heartbeat → config → telemetria no VictoriaMetrics" agent_flow
step "diagnósticos: telemetria db_up = 0 → worker → achado DB-001 com evidências na API → reconhecer" diagnostics_flow
step "dashboard por banco (E10-03): telemetria real → VictoriaMetrics → API do dashboard; isolamento entre organizações" dashboard_flow
step "onboarding (E08) e painel global (E10-04): estado derivado, status ao vivo, primeira coleta válida, isolamento" onboarding_global_flow
step "agent gateway: revogação (credencial recusada na hora, ausente dos logs)" agent_revoke
step "expurgo D-12: séries de uma organização apagadas do VictoriaMetrics (delete_series)" vm_delete_series
step "agente Go real: enroll → heartbeat → config → telemetria do buffer → VictoriaMetrics → SIGTERM (contêiner ${GO_IMAGE})" agent_go_e2e
step "texto das consultas (D-25): ligado só no servidor, um valor conhecido não chega à plataforma, desligar apaga (contêiner postgres:17, ~7 min)" query_text_flow
step "install.sh (E09-19) em Rocky Linux 10: falha fechado sem verificação, checksum, usuário de sistema, enroll, agente online, desinstalação (contêiner ${AGENT_INSTALL_IMAGE})" agent_installer_linux
step "comando do app no Linux: release só Linux assinada (chave descartável), install.sh servido pela api, Windows ainda não publicado (contêiner ${AGENT_INSTALL_IMAGE})" agent_install_app_command
step "métricas da plataforma no VictoriaMetrics (api e worker, consulta pela rede interna)" platform_metrics
step "imagens de produção do commit (api, worker, app, marketing: rótulos, usuário, staging sem build)" staging_images
if [[ -f "$STAGING_ENV" ]]; then
  step "staging: migrations no advisor_staging, subida e endurecimento (compose.staging.yml)" staging_up
else
  skip "staging: subida do compose.staging.yml" "falta $STAGING_ENV; copie de .env.staging.example"
fi
if grep -Eq '^APP_PUBLIC_HOST=.+' infrastructure/docker/.env 2>/dev/null; then
  step "publicação pela Cloudflare (hostnames públicos)" public_hosts
fi
step "postgresql: conexão; nenhum papel advisor_* superusuário ou com BYPASSRLS" postgres_checks
step_once "coletor PostgreSQL: GRANT por script, db add e coleta real (PostgreSQL da VM em advisor_dev, só leitura; contêiner postgres:15)" postgresql_collector "postgresql_collector_vm postgresql_collector_container postgresql_collector_go" "${IN_AGENT[@]}"
step_once "db setup PostgreSQL (T-122): um comando cria papel, senha e credencial; recusa papel existente; desfaz se o login falha (contêiner postgres:17 isolado)" postgresql_setup "" "${IN_AGENT[@]}"
step_once "quem causa o bloqueio (T-123): sessão ociosa segura 4, transação preparada sem sessão (contêiner postgres:17 isolado)" postgresql_blocking "" "${IN_AGENT[@]}"
ci_once "testes de integração PostgreSQL (migrations, RLS, permissões, autenticação e agent gateway)" integration_tests "" "${IN_NODE[@]}"
ci_once "testes de integração Redis (fila de e-mail, worker, DLQ e shutdown)" redis_integration_tests "" "${IN_NODE[@]}"

echo
echo "===== RESUMO vm-test ($(git rev-parse --short HEAD 2>/dev/null)) ====="
printf '%s\n' "${RESULTS[@]}"
((TC_REUSED == 0)) || echo "$TC_REUSED etapa(s) JA-OK/CI-OK não rodaram de novo; para rodar tudo: bash scripts/vm-test.sh --all"
echo "Tempo total: $(elapsed 0)"
echo "Log completo: $LOG"
exit "$FAILED"
