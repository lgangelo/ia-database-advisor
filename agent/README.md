# advisor-agent — agente local (Go)

Agente instalado no ambiente do cliente. Coleta métricas dos bancos com usuário somente
leitura e envia à plataforma **só por HTTPS de saída** (porta 443). Não abre porta nenhuma.

Estado atual: base do agente (E09-07, E09-08, E09-09), guarda de licenciamento (E09-24) e
ligação com o Agent Gateway (Sprint 4): enrollment com token de uso único, credencial
individual, assinatura ADV1-HMAC-SHA256 em toda requisição, heartbeat, config remota com ETag e
envio de telemetria; e os coletores **SQL Server** (E09-10, E09-14, E09-22, E09-23) e
**PostgreSQL** (E09-13). Os bancos são
cadastrados com `advisor-agent db add`; cada um ganha duas tarefas no scheduler (ciclo rápido e
lento) que gravam lotes de telemetria no buffer.

## Estrutura

| Caminho                           | O que faz                                                                                                            |
| --------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `cmd/advisor-agent`               | binário: `enroll`, `db`, `-config`, `-check-config`, `-version`; SIGINT/SIGTERM e serviço Windows                    |
| `internal/identity`               | credencial (`identity.json` 0600) e assinatura ADV1-HMAC-SHA256 (vetores do contrato)                                |
| `internal/platform`               | enrollment, heartbeat, config remota e leitura da resposta de telemetria                                             |
| `internal/service`                | integração com o gerenciador de serviços do Windows (`x/sys/windows/svc`)                                            |
| `internal/config`                 | arquivo JSON + variáveis `ADVISOR_AGENT_*`, validação com mensagens em pt-BR                                         |
| `internal/logging`                | log JSON (`log/slog`) com mascaramento de segredos                                                                   |
| `internal/scheduler`              | tarefas periódicas com jitter, sem sobreposição, parada ordenada                                                     |
| `internal/buffer`                 | buffer persistente em SQLite Go puro (`modernc.org/sqlite`, sem CGO)                                                 |
| `internal/transport`              | cliente HTTPS, classificação de respostas, backoff, circuit breaker, ponto de assinatura                             |
| `internal/payload`                | `Envelope`, UUIDv7 e as mensagens do contrato v1 (conferidas contra as fixtures)                                     |
| `e2e`                             | teste ponta a ponta contra a plataforma real (tag `e2e`, rodado pelo vm-test)                                        |
| `internal/licensing`              | guarda de licenciamento (D-02)                                                                                       |
| `internal/app`                    | montagem e ciclo de vida; `AddTask` é o ponto de extensão dos coletores                                              |
| `internal/collectors/sqlserver`   | coletor SQL Server: scripts, capacidades/permissões, normalização para o catálogo                                    |
| `internal/credentials`            | `databases.json`: senhas dos bancos (DPAPI + ACL no Windows; no Linux AES-256-GCM com `credentials.key`, ambos 0600) |
| `cmd/advisor-agent/db.go`         | `advisor-agent db add/test/list/remove/grants`                                                                       |
| `scripts/sqlserver/*.sql`         | scripts de coleta (somente leitura; versão mínima no cabeçalho)                                                      |
| `scripts/grants/sqlserver/*.sql`  | usuário de monitoramento por versão (2017, 2019, 2022, 2025)                                                         |
| `internal/collectors/postgresql`  | coletor PostgreSQL (driver pgx): scripts, `pg_monitor`, normalização, redaction                                      |
| `internal/collectors/collect`     | o que os coletores têm em comum: catálogo E10-01, cabeçalho dos scripts, estado                                      |
| `scripts/postgresql/*.sql`        | scripts de coleta PostgreSQL (somente leitura)                                                                       |
| `scripts/grants/postgresql/*.sql` | usuário de monitoramento por versão (15, 16, 17, 18, 19)                                                             |
| `scripts/licensing/denylist.txt`  | objetos de recursos pagos proibidos nos scripts                                                                      |
| `configs/agent.example.json`      | exemplo de configuração                                                                                              |

## Instalação

A árvore de distribuição sai em três passos: `installer/build-release.sh build` (binários linux/amd64,
linux/arm64 e windows/amd64 e os instaladores com a URL de download gravada) →
`scripts/signing/sign-release.sh` (ADR-0006: embute a verificação, assina e gera `SHA256SUMS`) →
`installer/build-release.sh layout` → `scripts/release/publish-github.sh` (só o responsável ou o CI).
Hospedagem (D-15, [RELEASE_AGENT.md](../docs/RELEASE_AGENT.md)): binários no GitHub Releases de um
repositório só de releases (`ADVISOR_RELEASE_REPO`), scripts servidos pela plataforma em
`/agent/install.sh` e `/agent/install.ps1` (diretório montado só leitura na API, `AGENT_INSTALLER_HOST_DIR`).
Windows de teste, sem certificado: `ADVISOR_RELEASE_TARGETS=windows-teste` (D-24). Release só Linux: `ADVISOR_RELEASE_TARGETS=linux` em
todos os passos (roteiro em RELEASE_AGENT.md, "Primeira release, só Linux"). O app gera o comando:

```bash
curl -fsSL https://app.exemplo.com.br/agent/install.sh | sudo bash -s -- --token aet_… --url https://app.exemplo.com.br
```

`install.sh` (E09-19, T-48) confere a assinatura do `SHA256SUMS` com a chave embutida e o checksum,
cria o usuário `advisor-agent`, instala em `/opt/advisor-agent`, faz o enroll e ativa
`advisor-agent.service`. O `install.sh` do repositório, sem passar pelo build, **recusa instalar**.
Numa máquina sem systemd ativo (contêiner, outro init), o instalador recusa antes de baixar ou gastar o
token; com `--no-start` instala e registra, grava a unit e deixa o agente para outro supervisor.
Remover: `sudo bash install.sh --uninstall` (`--purge` apaga também configuração, credencial e buffer;
sem ele, os dados mantidos passam para root).

O token fica visível na lista de processos enquanto o instalador roda (por isso vale 15 minutos e uma
vez só). Para automação, passe-o pela entrada padrão, com o `install.sh` baixado antes:
`sudo bash install.sh --token-stdin --url https://… < arquivo-do-token`.

Na VM de testes, a árvore sem assinatura sai com
`ADVISOR_SIGNING_MODE=dev ADVISOR_ALLOW_DEV_SIGNING=1 scripts/signing/sign-release.sh` e
`build-release.sh layout --dev`; o instalador desse build só roda com `ADVISOR_ALLOW_DEV_SIGNING=1` no
ambiente e só baixa de `file://`, `localhost` ou `*.localhost`.

No Windows (E09-20, T-49), num PowerShell como Administrador:

```powershell
& ([scriptblock]::Create((irm <base>/install.ps1))) -Token aet_… -Url https://app.exemplo.com.br
```

`install.ps1` verifica Authenticode e checksum (ADR-0006), instala em `%ProgramFiles%\AdvisorAgent`,
cria o serviço `AdvisorAgent` com a conta virtual `NT SERVICE\AdvisorAgent`, restringe
`%ProgramData%\AdvisorAgent` (configuração, credencial, buffer e logs: toma a posse, zera as ACLs,
recusa conteúdo criado por outra conta e confere o resultado) e faz o enroll. O log do
serviço fica em `%ProgramData%\AdvisorAgent\logs\advisor-agent.log`. Remover: `-Uninstall`
(`-Purge` apaga também os dados). Proxy: o serviço não herda o `HTTPS_PROXY` da sessão.

### Na VM de testes, sem release assinada

Enquanto não há release assinada (P-26), `scripts/vm/agent.sh` compila o commit atual em modo de
desenvolvimento e instala o agente como serviço na própria VM: `install` (pede o comando gerado no
app), `db` (cadastra o PostgreSQL da VM com o `advisor_monitor` criado pelo `vm-test.sh`),
`status` e `remove`. Não usar em clientes.

## Configuração

Arquivo padrão: `/etc/advisor-agent/agent.json` (Linux) ou `%ProgramData%\AdvisorAgent\agent.json`
(Windows). Arquivo ausente vale o padrão + ambiente. Campos desconhecidos são recusados.

| Campo                       | Padrão                   | Limites                                                  |
| --------------------------- | ------------------------ | -------------------------------------------------------- |
| `platformUrl`               | —                        | obrigatório; HTTPS (HTTP só `localhost` e `*.localhost`) |
| `dataDir`                   | `/var/lib/advisor-agent` | caminho absoluto; criado com 0700                        |
| `logLevel`                  | `info`                   | debug, info, warn, error                                 |
| `shutdownTimeout`           | `15s`                    | 1s – 5m                                                  |
| `buffer.maxBytes`           | 512 MiB                  | 16 MiB – 4 GiB                                           |
| `buffer.maxAge`             | `72h`                    | 24h – 30 dias                                            |
| `transport.requestTimeout`  | `30s`                    | 1s – 2m                                                  |
| `transport.flushInterval`   | `5s`                     | 1s – 10m                                                 |
| `transport.backoffBase`     | `1s`                     | ≥ 100ms e ≤ `backoffMax`                                 |
| `transport.backoffMax`      | `5m`                     | ≤ 1h                                                     |
| `transport.breakerFailures` | 5                        | 1 – 100                                                  |
| `transport.breakerCooldown` | `30s`                    | 1s – 1h                                                  |
| `scheduler.jitter`          | 0,1 (±10 %)              | 0 – 0,5                                                  |

Variáveis: `ADVISOR_AGENT_PLATFORM_URL`, `ADVISOR_AGENT_DATA_DIR`, `ADVISOR_AGENT_LOG_LEVEL`,
`ADVISOR_AGENT_BUFFER_MAX_BYTES`, `ADVISOR_AGENT_BUFFER_MAX_AGE`, `ADVISOR_AGENT_SHUTDOWN_TIMEOUT`.

A credencial do agente **não** fica neste arquivo: vai para `<dataDir>/identity.json` (0600,
gravação atômica). As senhas dos bancos também não (E09-22).

## Registro (enrollment)

```bash
ADVISOR_AGENT_ENROLLMENT_TOKEN=aet_… advisor-agent enroll -config /etc/advisor-agent/agent.json
```

O token vem do comando de instalação gerado no app, vale uma vez e expira. O `enroll` troca o
token pela credencial individual (`POST /agent/v1/enroll`, sem assinatura) e grava
`identity.json`; o segredo nunca é impresso nem vai para o log. Sem credencial, o agente sai com
código 3 e indica o `enroll`. Os instaladores (E09-19, E09-20) fazem isso sozinhos.

## Comportamento

- **Buffer**: todo lote passa pelo SQLite antes de sair. Ao passar de `maxBytes`, os lotes mais
  antigos são descartados primeiro; lotes mais velhos que `maxAge` também. Cada descarte é contado
  por motivo (`capacity`, `age`, `rejected`); o heartbeat informa em `buffer.droppedBatches` os
  descartes por tamanho desde o início do processo, como o contrato pede.
- **Assinatura**: toda requisição (menos o enroll) leva `Authorization: Agent <agentId>.<assinatura>`,
  `X-Agent-Timestamp` e `X-Agent-Nonce` (16 bytes aleatórios), conforme T-31; o teste usa os
  vetores de `packages/contracts/fixtures/agent/hmac/`.
- **Heartbeat**: no intervalo que a plataforma mandar (padrão 30 s), com versão, uptime, estado do
  buffer e lista de coletores (vazia até E09-10). Se a `configVersion` da resposta mudar, o agente
  busca `GET /agent/v1/config` (com `If-None-Match`). Relógio a mais de 1 min do da plataforma gera
  aviso; a mais de 4 min, erro (a 5 min as assinaturas são recusadas).
- **Telemetria**: a resposta 202 é lida; `duplicate` e `droppedSamples` (amostras descartadas pelo
  limite de séries por banco) vão para o log.
- **Envio**: do mais antigo para o mais novo. `2xx`/`409` → entregue; `400`/`413`/`422` →
  recusado e descartado; `401`/`403` → envios pausados, dados mantidos, com a causa
  no log (`AGENT_REVOKED`, `AGENT_CLOCK_SKEW`, `AGENT_REPLAY`, `ENTITLEMENT_READ_ONLY`); rede, `3xx`, `404`, `429`,
  `5xx` → nova tentativa com backoff exponencial e jitter (respeita `Retry-After`). Depois de
  `breakerFailures` falhas seguidas o circuito abre por `breakerCooldown` (dobra a cada nova falha,
  até 20×). Redirecionamentos não são seguidos. Proxy pelo `HTTPS_PROXY` do ambiente.
- **Parada**: SIGINT/SIGTERM param o agendamento; o que está em andamento tem até
  `shutdownTimeout`; um envio interrompido continua no buffer e sai na próxima execução.

## Coletor SQL Server

Versões: 2017–2025 (D-17). Detalhes de permissões e do `db add` em
[docs/ONBOARDING.md §2.1](../docs/ONBOARDING.md); normalização em DECISIONS T-64.

| Coletor                                          | Script                                                                      | Métricas                                                                                                                                                                                    | Ciclo  |
| ------------------------------------------------ | --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| `sqlserver.instance`                             | `instance.sql`, `permissions.sql`, `databases.sql`                          | `db_up`, `db_database_state` (todo banco visível, em qualquer estado; T-149)                                                                                                                | rápido |
| `sqlserver.sessions`                             | `sessions.sql`                                                              | `db_connections_total`, `db_connections_max`, `db_connections_usable_max` (0 = sem limite configurado), `db_active_sessions`                                                                | rápido |
| `sqlserver.waits`                                | `waits.sql`                                                                 | `db_wait_duration_ms{wait_class}`                                                                                                                                                           | rápido |
| `sqlserver.locks`                                | `locks.sql`                                                                 | `db_blocked_sessions`                                                                                                                                                                       | rápido |
| `sqlserver.deadlocks`                            | `deadlocks.sql`                                                             | `db_deadlocks_total` (+ log dos relatórios do `system_health`)                                                                                                                              | rápido |
| `sqlserver.performance`                          | `performance.sql`                                                           | `db_transactions_total`, `db_batch_requests_total`, `db_cache_hit_ratio`, `db_page_life_expectancy_ms` (T-150)                                                                              | rápido |
| `sqlserver.system`                               | `system.sql`                                                                | `db_cpu_usage_ratio` (a partir da 2ª coleta), `db_server_memory_total_bytes`, `db_server_memory_available_bytes` (T-150)                                                                    | rápido |
| `sqlserver.transaction_log`                      | `transaction_log.sql`                                                       | `db_log_used_ratio`, `db_log_reuse_wait` (T-150)                                                                                                                                            | rápido |
| `sqlserver.volumes`                              | `volumes.sql` (top 20, menor parte livre)                                   | `db_volume_size_bytes{mount}`, `db_volume_available_bytes{mount}` (T-150)                                                                                                                   | lento  |
| `sqlserver.database_size`                        | `database_size.sql`                                                         | `db_database_size_bytes`, `db_io_read_bytes_total`, `db_io_write_bytes_total`, `db_io_reads_total`, `db_io_writes_total`, `db_io_read_stall_ms_total`, `db_io_write_stall_ms_total` (T-150) | lento  |
| `sqlserver.query_store`                          | `query_store.sql` (por banco)                                               | `db_query_duration_ms`                                                                                                                                                                      | lento  |
| `sqlserver.query_stats`                          | `query_stats.sql` (dm_exec_query_stats por query_hash, sem texto nem plano) | `db_statement_executions`, `db_statement_duration_ms`, `db_statement_cpu_ms`, `db_statement_logical_reads` (T-101)                                                                          | lento  |
| `sqlserver.missing_indexes`                      | `missing_indexes.sql` (top 20 por banco)                                    | `db_table_missing_index_uses_total`, `db_table_missing_index_impact_ratio` (T-100)                                                                                                          | lento  |
| `sqlserver.backups`                              | `backups.sql` (só datas do `msdb.dbo.backupset`)                            | `db_backup_recorded`, `db_backup_age_ms`, `db_backup_log_age_ms` (T-131)                                                                                                                    | lento  |
| `sqlserver.table_stats`, `sqlserver.index_usage` | —                                                                           | nenhuma: sempre `disabled` com `PERMISSION_NOT_GRANTED` (cobertura parcial de DB-009 e DB-008; exige visibilidade de metadados que o GRANT não dá, P-33/T-102)                              | —      |

Intervalo de heartbeat vindo da plataforma (enroll, heartbeat ou config remota): só vale entre 15 s e 1 h (`AGENT_LIMITS`); fora disso é ignorado com aviso no log, e o agente segue no intervalo atual (padrão 30 s).

Coletor desligado sempre vai no heartbeat com um código de motivo. Além de `UNSUPPORTED` e
`PERMISSION_NOT_GRANTED`: `BACKUP_HISTORY_DENIED` (sem leitura de `msdb.dbo.backupset`), `BACKUP_NOT_CONFIGURED` (PostgreSQL e Oracle sem rotina de backup cadastrada), `EXTENSION_MISSING` (sem `pg_stat_statements` no banco da conexão) e
`QUERY_STORE_OFF` (nenhum banco acessível com o Query Store ligado).

Todo item leva `db_collector_up`. Ciclo rápido = intervalo do banco (o da config remota, limitado a 15 s–1 h; sem ela, o `-interval` do `db add`, T-95); lento = `max(intervalo, 5 min)`.

## Quem causa o bloqueio (T-123)

PostgreSQL e SQL Server (Oracle ainda não). Quando `locks.sql` acha sessão bloqueada e a config
remota traz `blockingSessions.enabled`, o agente roda `blocking.sql` (somente leitura, até 5 s, sem
permissão nova) e envia no mesmo lote, na lista `blocking`, até 10 sessões na origem da cadeia: as que
seguram outras e não esperam ninguém.

- **Sai do servidor:** número da sessão, usuário do banco, programa, tempo da transação aberta, se está
  ociosa e quantas sessões segura, direta ou indiretamente.
- **Nunca sai:** texto da consulta, máquina ou IP do cliente. Usuário e programa também não vão para
  o log do agente.
- **Sem sessão:** transação preparada (PostgreSQL, pid 0) e distribuída órfã (SQL Server, -2) saem com
  `sessionId` nulo.
- **Falha:** só um aviso no log do agente; as métricas seguem. Não aparece no heartbeat.

## Métricas do servidor (Linux, E09-25)

Só com `hostMetrics.enabled` na config remota; ausente = desligada. Código em `internal/hostmetrics`,
lendo `/proc` e `statfs`: sem executar comando e sem privilégio novo, no isolamento da unit. No Windows
compila e não coleta nada.

| Coletor           | Fonte                             | Métricas                                                                                                                   |
| ----------------- | --------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `host.cpu`        | `/proc/stat`, `/proc/loadavg`     | `host_cpu_usage_ratio`, `host_cpu_iowait_ratio` (entre duas coletas: a primeira não manda), `host_load1`, `host_cpu_count` |
| `host.memory`     | `/proc/meminfo`                   | `host_memory_total_bytes`, `host_memory_available_bytes`, `host_swap_total_bytes`, `host_swap_used_bytes`                  |
| `host.filesystem` | `/proc/self/mountinfo` e `statfs` | `host_filesystem_size_bytes`, `host_filesystem_available_bytes` (`mount`)                                                  |
| `host.disk`       | `/proc/diskstats`                 | `host_disk_read_bytes_total`, `host_disk_written_bytes_total`, `host_disk_busy_ms_total` (`device`)                        |
| `host.network`    | `/proc/net/dev`                   | `host_network_received_bytes_total`, `host_network_sent_bytes_total` (`interface`)                                         |
| `host.uptime`     | `/proc/uptime`                    | `host_uptime_ms`                                                                                                           |

- Fora de propósito: sistemas de arquivos virtuais, overlay, loop e montagens de contêiner; partições,
  LVM e RAID por software (a E/S já está no disco); bridges, veth, bond e VLAN (o tráfego já está na placa).
- Até 20 séries por métrica; acima disso ficam os maiores.
- Montagem que não responde (NFS fora do ar): 2 s de espera, e não é consultada de novo até voltar.
- O que não pôde ser lido vai no log e no heartbeat, com o motivo. Com `ProtectHome`, um disco montado em
  `/home` ou `/root` não aparece nem como omissão. Montagem dentro de diretório 0700 de outro usuário
  aparece como omissão.

`advisor-agent host` mostra a leitura na tela, sem enviar. Rodado com `sudo`, enxerga mais que o serviço.

## Coletor PostgreSQL

Versões: 15–19 (D-17). Detalhes de permissões e do `db add -engine postgresql` em
[docs/ONBOARDING.md §2.2](../docs/ONBOARDING.md); normalização em DECISIONS T-69. Uma conexão só,
no banco informado: todas as visões usadas cobrem a instância inteira. O texto das consultas só é
lido com o envio ligado (ver abaixo).

| Coletor                    | Script                                                        | Métricas                                                                                                                    | Ciclo  |
| -------------------------- | ------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- | ------ |
| `postgresql.instance`      | `instance.sql`, `databases.sql`                               | `db_up`                                                                                                                     | rápido |
| `postgresql.sessions`      | `sessions.sql`                                                | `db_connections_total`, `db_connections_max`, `db_connections_usable_max` (sem os slots reservados), `db_active_sessions`   | rápido |
| `postgresql.locks`         | `locks.sql`                                                   | `db_blocked_sessions`                                                                                                       | rápido |
| `postgresql.stat_database` | `stat_database.sql`                                           | `db_transactions_total`, `db_io_read_bytes_total`, `db_deadlocks_total`, `db_cache_hit_ratio`                               | rápido |
| `postgresql.waits`         | `waits.sql`                                                   | `db_wait_duration_ms{wait_class}` (estimado por amostragem, T-98)                                                           | rápido |
| `postgresql.database_size` | `database_size.sql`                                           | `db_database_size_bytes`                                                                                                    | lento  |
| `postgresql.statements`    | `statements.sql` (se instalado)                               | `db_query_duration_ms`                                                                                                      | lento  |
| `postgresql.query_stats`   | `query_stats.sql` (pg_stat_statements por queryid, sem texto) | `db_statement_executions`, `db_statement_duration_ms`, `db_statement_logical_reads` (T-101)                                 | lento  |
| `postgresql.table_stats`   | `table_stats.sql` (só o banco da conexão, top 20)             | `db_table_stats_modified_rows`, `db_table_live_rows`, `db_table_stats_age_ms` (T-99)                                        | lento  |
| `postgresql.table_scans`   | `table_scans.sql` (só o banco da conexão, top 20)             | `db_table_seq_scans_total`, `db_table_seq_rows_read_total`, `db_table_index_scans_total`, `db_table_unused_indexes` (T-100) | lento  |

### `db setup` (T-122, T-156)

`sudo /opt/advisor-agent/bin/advisor-agent db setup -engine postgresql -instance-ref <uuid> -name ERP` conecta um PostgreSQL
do mesmo servidor, só no Linux: acha o socket, roda o script de GRANT como o dono do servidor, gera a
senha, testa e cadastra. Código em `cmd/advisor-agent/db_setup*.go` e `internal/dbsetup`; para SQL Server
e Oracle, no Linux e no Windows, entra pela rede com um administrador usado só no comando. Passo a passo
em [docs/ONBOARDING.md §2.2](../docs/ONBOARDING.md).

## Coletor Oracle

Versões: 19c, 21c e 26ai (23.26) (D-17); a 23ai sem o RU 23.26 é recusada. **Instância única**:
RAC (`cluster_database = TRUE`) é recusado até a política P-12. Driver `go-ora` (Go puro, T-103).
Sem packs pagos (D-02): só views V$ e CDB_ gratuitas; a guarda de licenciamento confere. O
histórico de sessões é amostragem própria de `V$SESSION` a cada ciclo rápido. O texto das
consultas (`SQL_FULLTEXT`) só é lido com o envio ligado (ver abaixo). Em CDB, a conexão no `CDB$ROOT` com o
usuário comum (`C##…`, com `CONTAINER_DATA=ALL`) coleta root e PDBs, uma série por contêiner
(rótulo `database`); conectado numa PDB, só ela. Decisões em T-107.

| Coletor                | Script                                                                 | Métricas                                                                                                   | Ciclo  |
| ---------------------- | ---------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- | ------ |
| `oracle.instance`      | `permissions.sql`, `instance.sql`, `containers.sql`                    | `db_up`                                                                                                    | rápido |
| `oracle.sessions`      | `sessions.sql` (amostragem de V$SESSION)                               | `db_connections_total`, `db_connections_max` (parâmetro sessions), `db_active_sessions`                    | rápido |
| `oracle.locks`         | `locks.sql` (V$LOCK)                                                   | `db_blocked_sessions`                                                                                      | rápido |
| `oracle.waits`         | `waits.sql` (V$SYSTEM_EVENT, sem Idle)                                 | `db_wait_duration_ms{wait_class}`                                                                          | rápido |
| `oracle.sysstat`       | `sysstat.sql` (V$SYSSTAT, V$OSSTAT)                                    | `db_deadlocks_total`, `db_cache_hit_ratio`, `db_cpu_usage_ratio`                                           | rápido |
| `oracle.con_sysstat`   | `con_sysstat.sql` (V$CON_SYSSTAT)                                      | `db_transactions_total`, `db_io_read_bytes_total`, `db_io_write_bytes_total`                               | rápido |
| `oracle.database_size` | `database_size.sql` (V$DATAFILE, V$TEMPFILE)                           | `db_database_size_bytes`                                                                                   | lento  |
| `oracle.tablespaces`   | `tablespaces.sql` (CDB_TABLESPACE_USAGE_METRICS, só PERMANENT, top 20) | `db_tablespace_used_ratio`, `db_tablespace_used_bytes` (`contents="permanent"`)                            | lento  |
| `oracle.statements`    | `statements.sql` (V$SQLSTATS por contêiner)                            | `db_query_duration_ms`                                                                                     | lento  |
| `oracle.query_stats`   | `query_stats.sql` (V$SQLSTATS por SQL_ID, sem texto)                   | `db_statement_executions`, `db_statement_duration_ms`, `db_statement_cpu_ms`, `db_statement_logical_reads` | lento  |
| `oracle.rman`          | `rman.sql` (histórico do RMAN, 35 dias)                                | `db_backup_*`, `db_backup_kind_{age,duration,interval}_ms`, `db_backup_failures`                           | lento  |
| `oracle.standby`       | `standby.sql` no principal, `standby_local.sql` no próprio standby     | `db_standby_*`                                                                                             | lento  |
| `oracle.routines`      | `routines.sql` (Scheduler e DBMS_JOB, top 20 por contêiner)            | `db_routine_*`                                                                                             | lento  |

### Backup, banco de reserva e rotinas (T-171, T-175)

Os três últimos são **opcionais**. Banco cadastrado antes deles continua coletando o resto: rode de novo o script de `db grants` para liberar. O motivo de ficar desligado vai para a tela:

| Código                   | Quando                                                                     |
| ------------------------ | -------------------------------------------------------------------------- |
| `OPTIONAL_GRANT_MISSING` | falta permissão; a mensagem traz o GRANT exato                             |
| `CONNECTED_TO_PDB`       | conectado numa PDB, que não enxerga o RMAN nem o standby; use o `CDB$ROOT` |
| `ROUTINES_ON_STANDBY`    | este é o standby: as rotinas rodam no principal                            |
| `QUERY_TOO_SLOW`         | passou do tempo limite; nova tentativa em 6 h                              |

O que dá para ler do banco DR, sempre com o usuário comum e sem SYSDBA:

| Cenário                                                                  | Dados até quando | Última sincronização | Observação                                                                          |
| ------------------------------------------------------------------------ | ---------------- | -------------------- | ----------------------------------------------------------------------------------- |
| Data Guard ou destino de log configurado, lido do principal              | sim              | sim                  | Não precisa conectar no DR, que pode ficar em MOUNT                                 |
| DR aberto para leitura, com o agente conectado nele                      | sim              | não                  | Com Data Guard, aplicar logs com o banco aberto exige a licença Active Data Guard   |
| Logs levados por script próprio (comum na Standard Edition), DR em MOUNT | **não**          | **não**              | O principal não conhece o DR, e um banco em MOUNT só aceita administrador. Ver P-72 |

Nunca são lidos nem enviados: comando ou ação da rotina, argumentos, mensagem de erro, caminho de arquivo e dono. A leitura de `TIME_COMPUTED` e `DATUM_TIME` depende de um formato de texto que a Oracle não documenta; se ele mudar, a defasagem sai só do valor de `apply lag`. O `vm-test.sh` cobre RMAN e rotinas num contêiner real; **standby não tem teste contra um Oracle real**, só com dados gravados.

## Texto das consultas (D-25, T-176 a T-179)

Opcional, por banco e **desligado por padrão**. Só liga aqui, no servidor; a plataforma pode desligar, nunca ligar.

```bash
sudo /opt/advisor-agent/bin/advisor-agent db query-text on -instance-ref <uuid>      # explica e pede confirmação
sudo /opt/advisor-agent/bin/advisor-agent db query-text status -instance-ref <uuid>
sudo /opt/advisor-agent/bin/advisor-agent db query-text off -instance-ref <uuid>
```

- **Autorização** (`internal/consent`): identificador aleatório gravado no diretório de dados e preso ao
  endereço do banco. O envio só começa depois que a plataforma reconhece o mesmo identificador.
- **Coleta** (`internal/collectors/querytext` e `scripts/<banco>/query_text.sql`): depois do ciclo lento, só
  das consultas que acabaram de sair em `query_stats`, uma vez cada, até 50 por vez e 5 s. Mesmas permissões;
  `sys.dm_exec_sql_text`, `pg_stat_statements(true)` e `V$SQLSTATS`, sem pacote pago.
- **Limpeza** (`internal/sqltext`): valores viram `?` e comentários saem. O que não for entendido por inteiro não
  é enviado, só o identificador. Casos em `packages/contracts/fixtures/agent/query-text/cases.json`, os mesmos da
  conferência na plataforma; fuzz com `go test -fuzz=FuzzClean ./internal/sqltext`.
- **Buffer:** só guarda texto já limpo; a autorização é conferida de novo antes de cada envio.
- **Log:** nunca leva o texto, só o código de um erro.

## Backup por script (Linux, T-135)

Para PostgreSQL e Oracle, cujo backup costuma ser um script no cron. Código em `internal/backupjobs`.

```bash
sudo /opt/advisor-agent/bin/advisor-agent backup setup    # acha os backups no cron, cadastra e mostra a linha nova
advisor-agent backup list          # rotinas e último resultado
```

O `setup` lê `/etc/crontab`, `/etc/cron.d` e as tabelas dos usuários, e olha o script chamado para reconhecer a ferramenta (`pg_dump`, `expdp`…). O prazo sai do horário do cron. **Ele não altera o cron:** mostra a linha pronta, e a troca é de quem administra o servidor. Timer do systemd, `/etc/cron.daily` e outros agendadores entram com `backup add`.

No cron, a linha fica assim:

```text
0 2 * * * /opt/advisor-agent/bin/advisor-agent backup run noturno -- /opt/scripts/backup.sh
```

- O backup roda igual, com a mesma saída e o mesmo código de saída. Se o acompanhamento falhar, sai um aviso e o backup roda assim mesmo.
- O sucesso é o código de saída. Script que falha e devolve 0 engana o acompanhamento: use `set -euo pipefail`.
- Vão para a plataforma o nome da rotina, o tempo desde o último sucesso, o intervalo esperado e se a última execução deu certo. Comando, saída e caminhos não são gravados nem enviados.
- Cada rotina tem uma pasta em `/var/lib/advisor-agent-backups`: cadastro do root, resultado do usuário do backup, leitura pelo serviço. Resultado de outro dono, link ou data no futuro é recusado e vira falha de coleta, nunca "em dia".
- Ao desinstalar com a linha ainda no cron, fica um script simples no lugar do binário, que só roda o comando.

## Testes

Não há Go nas máquinas Windows de desenvolvimento. Os testes rodam:

- no `bash scripts/vm-test.sh` (passo "agente Go", contêiner `golang:1.27.5-bookworm`), e o
  passo "agente Go real" roda `e2e/` contra a plataforma subida no compose: enroll → heartbeat →
  config → telemetria → série no VictoriaMetrics → SIGTERM → restart com a api do compose parada
  (o lote gravado na queda chega uma vez quando ela volta; o já aceito não é reenviado); e o passo
  "coletor SQL Server" sobe os contêineres oficiais 2017 e 2025 e roda `go test -tags integration`;
  o passo "coletor PostgreSQL" faz o mesmo no PostgreSQL da VM (só leitura) e no contêiner `postgres:15`;
  o passo "coletor Oracle" sobe o contêiner oficial Oracle AI Database 26ai Free sozinho (a stack parada), cria o
  usuário pelo script de GRANT e roda `db add` e `go test -tags integration`; sem a imagem, o passo sai como SKIP explicado;
- no CI (`actions/setup-go` + `pnpm verify`);
- resiliência (E09-17), sem rede nem banco reais: `internal/transport/resilience_test.go` (plataforma
  fora, buffer no limite, circuito abrindo e fechando, rede instável com resposta perdida e dedup
  pelo `batchId`, restart sem reenviar o que já foi aceito), `internal/buffer` (ack e tentativas
  sobrevivem ao restart) e `internal/collectors/postgresql/resilience_test.go` (banco cai e volta);
- em qualquer máquina com Go 1.27: `pnpm agent:test` (sem Go, o passo avisa e é pulado).

```bash
cd agent
CGO_ENABLED=0 go test ./...
```

## Laboratório de monitoramento (VM)

`scripts/vm/lab.sh` sobe na VM de testes um PostgreSQL 17 **isolado** (contêiner `advisor-lab-pg`,
volume `advisor-lab-pgdata`, só em `127.0.0.1:25432`) e provoca problemas nele, para ver o agente, o
painel e as regras com dados reais. Ele nunca se conecta ao PostgreSQL da VM, que é compartilhado com
outro app, nem o reinicia. O vm-test não usa esse nome, esse volume nem essa porta, e não apaga
contêineres que não criou (o `scripts/vm-lab.test.mjs` confere).

Uso, como root, na raiz do repositório:

1. `bash scripts/vm/lab.sh up`: confere a memória disponível (recusa abaixo de 900 MB, dizendo o
   valor), o disco e a porta. Sobe o `postgres:17` com 512 MB, 1 CPU, `max_connections = 20` e o
   `pg_stat_statements` carregado, e cria o `advisor_monitor` pelo script de GRANT do PostgreSQL 17
   (`CONNECTION LIMIT 5`). As senhas são geradas e ficam em `/var/lib/advisor-lab`, em arquivos 0600
   fora do git. Elas chegam ao Docker por `--env-file`, ao psql pela entrada padrão e ao agente por
   `-password-stdin`: nunca na linha de comando nem na saída.
2. No app, cadastre um banco PostgreSQL "Laboratório" (intervalo de 15 s) e rode
   `bash scripts/vm/lab.sh db`. Ele lê o `db add` colado, como o `scripts/vm/agent.sh db`, cadastra o
   laboratório no agente e reinicia o serviço. O agente usa uma conexão por banco, e o `db add`, mais
   uma: cabe no limite de 5 do papel.
3. `bash scripts/vm/lab.sh run <cenário>` roda o cenário em segundo plano, com duração limitada. Use
   `status` para acompanhar e `stop` para interromper. Ao terminar, ser interrompido ou morrer, o
   cenário derruba as sessões que abriu (todas com `application_name` `advisor_lab_*` e um
   `timeout` dentro do contêiner) e apaga as tabelas que criou. Roda um cenário por vez.
4. `bash scripts/vm/lab.sh down` pede confirmação ("apagar") e remove só o contêiner, o volume, o
   cadastro do laboratório no agente e `/var/lib/advisor-lab`.

Os limiares estão em `packages/diagnostics/src/rules`. O worker avalia a cada 60 s e o ciclo lento
do agente é de 5 min.

| Cenário        | Dura   | O que faz                                                                   | Achado esperado                                                      |
| -------------- | ------ | --------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| `locks`        | 12 min | uma sessão segura `LOCK TABLE … ACCESS EXCLUSIVE`; 4 sessões esperam        | DB-002 MEDIUM em ~6 min, HIGH após 10 min; DB-006 MEDIUM em ~6-7 min |
| `deadlocks`    | 6 min  | duas transações atualizam as mesmas linhas em ordem inversa, a cada 20 s    | DB-003 MEDIUM em ~2-3 min (3/min; HIGH só acima de 5/min)            |
| `conexoes`     | 8 min  | conexões ociosas até 16 das 17 utilizáveis (94%)                            | DB-004 HIGH em ~6 min (CRITICAL de propósito não: vaga do agente)    |
| `indice`       | 15 min | seq scan de 200 mil linhas a cada 3 s, num filtro sem índice                | DB-008 LOW em ~10-15 min                                             |
| `estatisticas` | 50 min | tabela sem autoanalyze, com 200% das linhas modificadas depois do ANALYZE   | DB-009 MEDIUM em ~35-45 min                                          |
| `queda`        | 3 min  | para o contêiner e religa                                                   | DB-001 CRITICAL em ~2 min (pode vir a DB-010 junto)                  |
| `regressao`    | 40 min | a mesma consulta a cada 3 s; aos 25 min a função dela ganha `pg_sleep(0.3)` | DB-007 HIGH em ~35-40 min                                            |

A DB-005 (crescimento do banco) fica de fora: pede 1 GiB de crescimento em 3 h, demais para o disco e
o tempo da VM. `bash scripts/vm/lab.sh cenarios` lista tudo isso.

O que só a VM confirma: o contêiner subir dentro dos limites, cada achado aparecer no tempo da
tabela e a limpeza deixar o banco sem sessões e tabelas dos cenários. Aqui são testados o `bash -n`,
o isolamento, a senha fora da linha de comando e a ligação entre as durações e os limiares das regras.
