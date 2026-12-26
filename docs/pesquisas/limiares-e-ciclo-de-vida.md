# Limiares das regras DB-001/002/004/010 e ciclo de vida das versões

Pesquisa de 21/12/2026. Insumo para a pendência P-29 (limiares) e para a decisão de versões suportadas (P-27). Nenhum arquivo do repositório foi alterado.

Premissas do produto usadas aqui (de `docs/DIAGNOSTICS.md` §3 e do código do agente):
- intervalo de coleta típico de 60 s (`collection_interval_seconds` aceita de 15 a 3600; os testes usam 60);
- avaliação a cada 60 s sobre janela de 15 min (`DIAGNOSTICS_INTERVAL_MS`, `windowMs`);
- o achado só é resolvido quando a regra devolve `ok` com dados. Como a regra olha o trecho mais longo da janela de 15 min, um achado fica aberto até o trecho sair da janela. Na prática isso já é uma histerese de até 15 min.

---

## A. Limiares: o que dizem fornecedores, ferramentas e SRE

### A.0 Práticas de SRE para janela, duração mínima e histerese

| Prática | O que diz | Fonte |
|---|---|---|
| Duração mínima (`for`) | O alerta fica "pendente" até a condição se manter pelo tempo do `for`; sem `for`, dispara na primeira avaliação. | [Prometheus: alerting rules](https://prometheus.io/docs/prometheus/latest/configuration/alerting_rules/) |
| Histerese na saída | `keep_firing_for` mantém o alerta ativo depois que a condição some, para evitar flapping e resoluções falsas por falta de dados. | mesma página |
| Histerese por limiar | Limiar de recuperação diferente do de disparo, como "dispara em 90 %, só resolve abaixo de 80 %". | [Datadog: recovery thresholds](https://docs.datadoghq.com/monitors/guide/recovery-thresholds/); [Zabbix: trigger expression, hysteresis](https://www.zabbix.com/documentation/current/en/manual/config/triggers/expression#hysteresis) |
| Detecção de flapping | Regra própria: `changes(up[10m]) >= 4` com `for: 0m` e severidade critical. O motivo é que cada coleta boa zera o `for` da regra de "down". | [awesome-prometheus-alerts, regras PostgreSQL/MSSQL/Oracle](https://github.com/samber/awesome-prometheus-alerts/tree/master/dist/rules) |
| Janela curta × longa | Janela curta detecta rápido mas gera ruído; janela longa é mais precisa mas demora para detectar e para resolver. O Google não recomenda `for` em alertas de SLO, porque a duração não escala com a gravidade e o timer zera quando o serviço oscila. | [Google SRE Workbook: Alerting on SLOs](https://sre.google/workbook/alerting-on-slos/) |
| Padrão de mercado para `for` | Quase todos os padrões publicados usam de 1 a 5 min (2 a 5 amostras): `down` com 1 min; saturação e bloqueio com 2 a 5 min; Zabbix usa `min(item,5m)` (condição verdadeira em todas as amostras de 5 min). | tabelas abaixo |

Conclusão geral: o desenho atual, com trecho contínuo, duração mínima e buraco máximo, segue o padrão `for` do Prometheus e o `min(…,5m)` do Zabbix. Faltam três peças: (1) histerese na resolução para DB-004 (limiar de saída menor que o de entrada); (2) uma regra ou sinal de flapping para DB-001; (3) piso em tempo, não só em amostras, quando o intervalo de coleta é curto (15 s).

### A.1 DB-001 — Banco indisponível

Atual: `db_up = 0` contínuo ≥ 60 s; janela de 15 min; buraco máximo de 2 min; CRITICAL.

| Fonte | Condição | Duração | Severidade |
|---|---|---|---|
| awesome-prometheus-alerts: PostgresqlDown, SqlServerDown, OracleDbDown | `pg_up == 0`, `mssql_up == 0`, `oracledb_up == 0` | `for: 1m` | critical |
| awesome-prometheus-alerts: …Flapping | `changes(*_up[10m]) >= 4` | 0m | critical |
| Prometheus "target missing" (mesmo repositório) | `up == 0` | 1m | critical |
| postgres_exporter mixin oficial (base da integração Grafana): PostgreSQLDown | `pg_up != 1` | 1m | warning |
| Percona PMM, template `pmm_postgresql_down` | `pg_up` ≠ 1 | 1m | critical |
| Zabbix "PostgreSQL by Zabbix agent 2": Service is down | `last(pgsql.ping)=0` (última coleta) | imediato | High |
| Zabbix "MSSQL by ODBC": Service is unavailable | `last(net.tcp.service)=0` | imediato | Disaster |
| Zabbix "Oracle by ODBC": Port is unavailable | `max(net.tcp.service,#3)=0` (3 coletas seguidas) | 3 coletas | Disaster |
| Redgate Monitor: Instance unreachable | instância inacessível | > 30 s | High |
| SolarWinds DPA: Database Instance Availability | falha ao conectar | não publicado | — |

Fontes: [regras PostgreSQL](https://github.com/samber/awesome-prometheus-alerts/blob/master/dist/rules/postgresql/postgres-exporter.yml), [regras SQL Server](https://github.com/samber/awesome-prometheus-alerts/blob/master/dist/rules/sql-server/ozarklake-mssql-exporter.yml), [regras Oracle](https://github.com/samber/awesome-prometheus-alerts/blob/master/dist/rules/oracle-database/iamseth-oracledb-exporter.yml), [postgres_mixin](https://github.com/prometheus-community/postgres_exporter/blob/master/postgres_mixin/alerts/postgres.libsonnet), [PMM postgresql_down](https://github.com/percona/pmm/blob/v3/managed/data/alerting-templates/postgresql_down.yml), [Zabbix PostgreSQL agent 2](https://github.com/zabbix/zabbix/blob/release/7.4/templates/db/postgresql_agent2/README.md), [Zabbix MSSQL ODBC](https://github.com/zabbix/zabbix/blob/release/7.4/templates/db/mssql_odbc/README.md), [Zabbix Oracle ODBC](https://github.com/zabbix/zabbix/blob/release/7.4/templates/db/oracle_odbc/README.md), [Redgate: list of alerts](https://documentation.red-gate.com/monitor/list-of-alerts-239667973.html), [DPA: tipos de alerta](https://documentation.solarwinds.com/en/success_center/dpa/content/dpa-alert-categories-and-types.htm).

Recomendação para o piloto:

| Parâmetro | Atual | Recomendado | Muda? |
|---|---|---|---|
| `minDownMs` | 60 s | **60 s, com piso de 2 amostras seguidas em falha** | só o piso. Com coleta de 60 s, 60 s "da primeira à última amostra" já exige 2 amostras. Com coleta de 15 s, 60 s dá 5 amostras. Está alinhado ao `for: 1m` de awesome-prometheus, PMM e mixin. |
| `windowMs` | 15 min | 15 min | não |
| `maxGapMs` | 2 min | **max(2 min, 2 × intervalo)** | só para intervalos > 60 s |
| Severidade | CRITICAL | CRITICAL | não. Há consenso: critical/High/Disaster. |
| Flapping | não existe | **novo sinal (v2):** ≥ 4 transições de `db_up` em 10 min, severidade HIGH | sim. Padrão explícito do awesome-prometheus-alerts. |

Por engine: os mesmos valores. Nenhuma fonte diferencia o limiar de indisponibilidade por engine.

### A.2 DB-002 — Sessões bloqueadas

Atual: soma de `db_blocked_sessions` ≥ 1 contínua por 2 min gera MEDIUM; pico ≥ 10 gera HIGH; janela de 15 min; buraco máximo de 3 min.

Documentação dos fornecedores (não traz limiar numérico de alerta, só conceitos):
- Microsoft: bloqueio é normal em banco com locks; o problema é o bloqueio persistente ou longo. O relatório de bloqueio (`blocked process threshold`) vem desligado (0), aceita de 0 a 86.400 s, e o exemplo da documentação usa 20 s. Fontes: [Understand and resolve blocking](https://learn.microsoft.com/en-us/troubleshoot/sql/database-engine/performance/understand-resolve-blocking), [blocked process threshold](https://learn.microsoft.com/en-us/sql/database-engine/configure-windows/blocked-process-threshold-server-configuration-option).
- PostgreSQL: `deadlock_timeout` padrão de 1 s, que a documentação chama de "provavelmente o menor valor que você vai querer". O valor ideal fica acima da duração típica de uma transação. `log_lock_waits` registra esperas maiores que `deadlock_timeout`: o padrão é `off` até a versão 18 e `on` na documentação corrente (19). Fontes: [runtime-config-locks](https://www.postgresql.org/docs/current/runtime-config-locks.html), [log_lock_waits (18)](https://www.postgresql.org/docs/18/runtime-config-logging.html), [log_lock_waits (corrente)](https://www.postgresql.org/docs/current/runtime-config-logging.html).
- Oracle: bloqueio aparece como espera de enqueue (por exemplo, `enq: TX - row lock contention`) e em `V$SESSION.BLOCKING_SESSION`. O fornecedor não publica limiar padrão; no Enterprise Manager os limiares de recursos vêm como "Not Defined" ([EM Database Instance metrics](https://docs.oracle.com/en/enterprise-manager/cloud-control/enterprise-manager-cloud-control/24.1/emdbm/database-instance.html)).

Ferramentas:

| Fonte | Condição | Duração | Severidade |
|---|---|---|---|
| Redgate Monitor: Blocking process | um processo bloqueia outros por ≥ 60 s no total | 60 s | **Low** (encerra quando o bloqueio acaba) |
| SQL Sentry (SolarWinds): coleta de Blocking SQL | bloqueio com duração mínima | 15 s (padrão de coleta, não de alerta) | — |
| Zabbix MSSQL: "Some blocking is occurring for 5m" | `min(lock_waits_sec.rate,5m) > 0` | 5 min | Average |
| Zabbix Oracle: Too many locked sessions | % de sessões bloqueadas > **20** | 5 min | Warning |
| Zabbix Oracle: Too many sessions locked | > **3** sessões bloqueadas há mais de **600 s** | 5 min | Warning |
| Datadog (monitor recomendado SQL Server) | `avg(last_5m) sqlserver.stats.procs_blocked > 50` | média de 5 min | critical |
| awesome-prometheus-alerts PG | só lock total > 20 % da capacidade (2m, critical) e deadlocks > 5/min (warning); não há regra de "sessões bloqueadas" | — | — |
| awesome-prometheus-alerts MSSQL | só deadlocks > 5 (1m, warning) | — | — |

Fontes: [Redgate list of alerts](https://documentation.red-gate.com/monitor/list-of-alerts-239667973.html), [SQL Sentry Blocking SQL](https://documentation.solarwinds.com/en/success_center/sqlsentry/content/performance-analysis/sql-server/blocking-sql.htm), Zabbix ([MSSQL](https://github.com/zabbix/zabbix/blob/release/7.4/templates/db/mssql_odbc/README.md), [Oracle](https://github.com/zabbix/zabbix/blob/release/7.4/templates/db/oracle_odbc/README.md)), [Datadog sqlserver_high_processes_blocked.json](https://github.com/DataDog/integrations-core/blob/master/sqlserver/assets/monitors/sqlserver_high_processes_blocked.json), [awesome-prometheus-alerts PG](https://github.com/samber/awesome-prometheus-alerts/blob/master/dist/rules/postgresql/postgres-exporter.yml).

Não há consenso sobre a contagem de sessões. Os números vão de 1 (Zabbix MSSQL, "qualquer espera") a 50 (Datadog). O consenso é sobre duração: bloqueio curto é normal, e o que importa é o que dura de 60 s (Redgate) a 5 min (Zabbix).

Limitação do nosso sinal: `db_blocked_sessions` é uma foto a cada coleta. Três fotos seguidas com bloqueio (2 min a 60 s) podem ser bloqueios curtos e diferentes num OLTP movimentado, não o mesmo bloqueio persistente. O coletor SQL Server já traz `max_wait_ms` (maior espera atual) mas não o publica como métrica, e ele mediria a duração diretamente.

Recomendação para o piloto:

| Parâmetro | Atual | Recomendado | Muda? |
|---|---|---|---|
| `minBlockedSessions` | 1 | 1 | não |
| `minDurationMs` | 2 min | **5 min** | sim. Alinha com Zabbix MSSQL e Oracle (5 min) e reduz o falso positivo da foto. Com 60 s são 5 coletas seguidas. |
| Severidade base | MEDIUM | MEDIUM | não. O mercado vai de Low (Redgate) a Average (Zabbix). |
| `highBlockedSessions` | pico ≥ 10 | **≥ 10 sustentado por ≥ 2 coletas seguidas dentro do trecho** (não um pico isolado) | sim, troca "pico" por "sustentado". O 10 é convenção: fica entre os 3 do Zabbix Oracle e os 50 do Datadog. |
| Novo critério de HIGH | — | **trecho ≥ 10 min** (bloqueio muito longo) | sim. Alinha com os 600 s do Zabbix Oracle (`SESSION.LOCK.MAX.TIME`). |
| `windowMs` | 15 min | 15 min | não. Cabe o trecho de 10 min. |
| `maxGapMs` | 3 min | max(3 min, 2 × intervalo) | só para intervalos longos |
| v2 | — | publicar `db_blocked_max_wait_ms` (SQL Server já coleta; no PG dá para estimar por `now() - state_change` das sessões em espera de Lock; no Oracle, `V$SESSION.SECONDS_IN_WAIT`/`WAIT_TIME_MICRO`) e disparar MEDIUM quando alguma espera passar de 60 s (padrão Redgate) | evolução |

Por engine: os mesmos limiares. Só a coleta muda (SQL Server: `blocking_session_id`; PG: `pg_blocking_pids`; Oracle: `BLOCKING_SESSION` com espera de enqueue). Nenhuma fonte justifica limiar diferente por engine.

### A.3 DB-004 — Saturação de conexões

Atual: uso ≥ 90 % por 5 min gera HIGH; pico ≥ 98 % gera CRITICAL; janela de 15 min; buraco máximo de 3 min.

Documentação dos fornecedores (como o limite funciona, que é o que define o denominador):
- PostgreSQL: `max_connections` padrão 100; `superuser_reserved_connections` padrão 3; `reserved_connections` padrão 0 (PG 16+). O usuário comum consegue usar `max_connections − reserved_connections − superuser_reserved_connections`, ou 97 com os padrões. Ou seja, a aplicação já recebe erro em 97 % do `max_connections` padrão. Fonte: [runtime-config-connection](https://www.postgresql.org/docs/current/runtime-config-connection.html).
- SQL Server: `user connections` padrão 0, que significa o máximo de 32.767. A Microsoft diz que na maioria dos casos não é preciso mudar. Na prática, quase nenhuma instância chega perto desse teto; o gargalo real costuma ser worker threads (`max worker threads`, esperas THREADPOOL) e os pools das aplicações. Fontes: [user connections](https://learn.microsoft.com/en-us/sql/database-engine/configure-windows/configure-the-user-connections-server-configuration-option), [max worker threads](https://learn.microsoft.com/en-us/sql/database-engine/configure-windows/configure-the-max-worker-threads-server-configuration-option).
- Oracle: há dois limites, `PROCESSES` (ORA-00020) e `SESSIONS` (ORA-00018). Na 19c o padrão de SESSIONS é `1,5 × PROCESSES + 22`, e a Oracle recomenda definir SESSIONS explicitamente com folga de cerca de 10 % para sessões recursivas. A utilização dos dois sai de `V$RESOURCE_LIMIT` (`CURRENT_UTILIZATION`/`LIMIT_VALUE`). O EM não define limiar padrão ("Not Defined"). Fontes: [SESSIONS](https://docs.oracle.com/en/database/oracle/oracle-database/19/refrn/SESSIONS.html), [V$RESOURCE_LIMIT](https://docs.oracle.com/en/database/oracle/oracle-database/19/refrn/V-RESOURCE_LIMIT.html), [EM metrics](https://docs.oracle.com/en/enterprise-manager/cloud-control/enterprise-manager-cloud-control/24.1/emdbm/database-instance.html).

Ferramentas:

| Fonte | Aviso | Crítico |
|---|---|---|
| awesome-prometheus-alerts PG | > **80 %** de (max − superuser_reserved), `for: 2m`, warning | ≥ (max − superuser_reserved), ou seja, 100 % do utilizável, `for: 1m`, critical |
| postgres_exporter mixin (Grafana) | > 80 % do utilizável, `for: 10m`, warning | ≥ utilizável, `for: 1m`, warning |
| Datadog (monitor recomendado PG) | **0,8** (média de 15 min) | **0,9** (média de 15 min) |
| Percona PMM `pmm_postgresql_too_many_connections` | > **80 %**, `for: 5m`, warning | — |
| Zabbix PG agent 2 | `min(total_pct,5m) > 90`, Average | — |
| Zabbix Oracle ODBC | sessões > 80 % e processos > 80 % (`min(…,5m)`), Warning | — |
| awesome-prometheus-alerts Oracle | sessões > **85 %** e processos > 85 %, `for: 5m`, warning | — |
| Grafana oracledb-mixin | sessões > 85 % e processos > 85 %, `for: 5m`, **critical** | — |
| Azure (blog de boas práticas PG) | 80 % por ≥ 30 min, verificado a cada 5 min | — |
| Zabbix MSSQL / Redgate / awesome MSSQL | **não há** alerta de % de conexões no SQL Server | — |

Fontes: [awesome PG](https://github.com/samber/awesome-prometheus-alerts/blob/master/dist/rules/postgresql/postgres-exporter.yml), [awesome Oracle](https://github.com/samber/awesome-prometheus-alerts/blob/master/dist/rules/oracle-database/iamseth-oracledb-exporter.yml), [postgres_mixin](https://github.com/prometheus-community/postgres_exporter/blob/master/postgres_mixin/alerts/postgres.libsonnet), [Datadog percent_usage_connections.json](https://github.com/DataDog/integrations-core/blob/master/postgres/assets/monitors/percent_usage_connections.json), [PMM too_many_connections](https://github.com/percona/pmm/blob/v3/managed/data/alerting-templates/postgresql_too_many_connections.yml), Zabbix ([PG](https://github.com/zabbix/zabbix/blob/release/7.4/templates/db/postgresql_agent2/README.md), [Oracle](https://github.com/zabbix/zabbix/blob/release/7.4/templates/db/oracle_odbc/README.md)), [Grafana oracledb-mixin](https://github.com/grafana/jsonnet-libs/tree/master/oracledb-mixin), [Azure blog](https://azure.microsoft.com/en-us/blog/best-practices-for-alerting-on-metrics-with-azure-database-for-postgresql-monitoring/).

Consenso: aviso em **80–85 %** sustentado por **5 min** (PMM, Zabbix Oracle, awesome Oracle, Grafana) e crítico ao **atingir o limite utilizável**, com 1 min. Os 90 % atuais batem só com o Zabbix PG e com o crítico do Datadog.

Problemas no cálculo atual, pelo código do agente:
1. PG: o denominador é `max_connections` puro (`agent/scripts/postgresql/sessions.sql`). Com os padrões, a aplicação recebe erro em 97/100. Assim o CRITICAL de 98 % nunca dispara para usuário comum: antes disso a conexão já é recusada. As fontes (awesome, mixin) descontam os slots reservados.
2. SQL Server: com `user connections = 0`, o denominador vira `@@MAX_CONNECTIONS` (32.767), e a regra praticamente nunca dispara. Não é um erro, mas o sinal não informa nada.

Recomendação para o piloto:

| Parâmetro | Atual | Recomendado | Muda? |
|---|---|---|---|
| Denominador PG | `max_connections` | **`max_connections − superuser_reserved_connections − reserved_connections`** | sim. É o que a documentação e as regras de mercado usam. |
| Denominador SQL Server | `user connections` ou 32.767 | igual, mas **`not_applicable` quando `user connections = 0`** (finding informativo de que não há limite configurado) | sim |
| Denominador Oracle | (sem coletor ainda) | **maior entre** sessions% e processes% de `V$RESOURCE_LIMIT` | — |
| `saturationRatio` (HIGH) | 0,90 | **0,85** | sim. Fica no consenso de 80–85 %; 85 % é o valor de awesome e Grafana para Oracle e evita ruído de 80 % em PG com pool pequeno. |
| `minDurationMs` (HIGH) | 5 min | 5 min | não |
| `criticalRatio` | pico ≥ 0,98 | **≥ 0,95 do limite utilizável, sustentado por ≥ 1 min (2 coletas)** | sim. "Atingir o utilizável" com 1 min é o padrão; 95 % dá margem para a amostragem de 60 s não perder o pico. Pico isolado de 1 amostra não deve virar CRITICAL. |
| Histerese | não | **só resolver abaixo de 0,80** (5 p.p. abaixo do disparo) | sim. Padrão de recovery threshold (Datadog/Zabbix). |
| `windowMs` / `maxGapMs` | 15 min / 3 min | 15 min / max(3 min, 2 × intervalo) | não, salvo intervalos longos |

Por engine: o limiar percentual é o mesmo. O que muda é **o denominador**, como na tabela. Também faz sentido que a severidade CRITICAL de SQL Server só exista se `user connections` estiver configurado. Uma regra futura de worker threads seria a "saturação" relevante no SQL Server.

### A.4 DB-010 — Falha de coleta

Atual: silêncio > 3 intervalos (3 min a 60 s) gera HIGH; `db_collector_up = 0` em 3 coletas seguidas gera MEDIUM; janela de 15 min.

| Fonte | Condição | Duração | Severidade |
|---|---|---|---|
| awesome-prometheus-alerts: Prometheus target missing | `up == 0` | 1m (≈ 4 scrapes de 15 s) | critical |
| awesome-prometheus-alerts: PostgresqlExporterError | `pg_exporter_last_scrape_error > 0` | 0m | critical |
| Percona PMM `pmm_agent_down` | agente inacessível | 1m | critical |
| Zabbix MSSQL: Failed to fetch info data | `nodata(uptime,30m)` | 30 min | Info |
| Zabbix Oracle: Failed to fetch info data | `nodata(uptime,5m)` | 5 min | Warning |
| Zabbix Linux (agente ativo): agent not available | `nodata(agent.ping,{$AGENT.NODATA_TIMEOUT})`, padrão **30m** ("mantenha relativamente alto") | 30 min | Average |
| Zabbix Linux (agente passivo) | indisponível por `{$AGENT.TIMEOUT}` = **3m** | 3 min | Average |
| Redgate: Monitoring error (data collection) | falha de coleta na instância | configurável, sem padrão publicado | Medium |
| Redgate: Monitoring error (host data collection) | falha de coleta no host | > 30 s | Medium |

Fontes: [awesome-prometheus-alerts rules.yml](https://github.com/samber/awesome-prometheus-alerts/blob/master/_data/rules.yml), [PMM agent_down](https://github.com/percona/pmm/blob/v3/managed/data/alerting-templates/agent_down.yml), Zabbix ([MSSQL](https://github.com/zabbix/zabbix/blob/release/7.4/templates/db/mssql_odbc/README.md), [Oracle](https://github.com/zabbix/zabbix/blob/release/7.4/templates/db/oracle_odbc/README.md), [Linux agent active](https://github.com/zabbix/zabbix/blob/release/7.4/templates/os/linux_active/README.md), [Linux agent](https://github.com/zabbix/zabbix/blob/release/7.4/templates/os/linux/README.md)), [Redgate](https://documentation.red-gate.com/monitor/list-of-alerts-239667973.html).

A amplitude é grande: de 1 min (Prometheus/PMM, em rede local) a 30 min (Zabbix com agente ativo, que é o caso parecido com o nosso: agente que empurra dados pela internet). Não há consenso de valor. O padrão recorrente é "vários intervalos sem dado, com piso em minutos".

Recomendação para o piloto:

| Parâmetro | Atual | Recomendado | Muda? |
|---|---|---|---|
| Silêncio (HIGH) | > 3 × intervalo | **> max(3 × intervalo, 5 min)** | sim. Com coleta de 60 s passa de 3 para 5 min (Zabbix Oracle 5m). O piso evita alarme em 45 s quando o intervalo é de 15 s. Um agente que empurra pela internet sofre soluço de rede com mais frequência que um scrape local. |
| Falha explícita (MEDIUM) | 3 coletas seguidas | **3 coletas seguidas e ≥ 3 min** | só o piso em tempo |
| Severidade do silêncio | HIGH | HIGH | não. Prometheus/PMM usam critical; Zabbix, Average. HIGH é o meio-termo. |
| Severidade da falha explícita | MEDIUM | MEDIUM | não. Igual ao Redgate. |
| `windowMs` | 15 min | 15 min | não. Comporta o piso de 5 min. |
| Interação com DB-001 | — | **não abrir DB-010 de falha explícita quando DB-001 estiver ativo no mesmo banco** (a falha é consequência) | sim, deduplicação |

Por engine: os mesmos valores. É uma regra do agente, não do banco.

### A.5 Resumo das recomendações

| Regra | Hoje | Proposto para o piloto |
|---|---|---|
| DB-001 | down ≥ 60 s → CRITICAL | igual (60 s, piso de 2 amostras); `maxGap = max(2 min, 2×int.)`; novo sinal de flapping (≥ 4 transições/10 min → HIGH) |
| DB-002 | ≥ 1 por 2 min → MEDIUM; pico ≥ 10 → HIGH | ≥ 1 por **5 min** → MEDIUM; HIGH se **≥ 10 sustentado (≥ 2 coletas)** ou **trecho ≥ 10 min**; v2 com maior espera > 60 s |
| DB-004 | ≥ 90 % por 5 min → HIGH; pico ≥ 98 % → CRITICAL | ≥ **85 %** por 5 min → HIGH; ≥ **95 % por ≥ 1 min** → CRITICAL; resolve < 80 %; **denominador PG sem slots reservados**; SQL Server com `user connections = 0` → not_applicable; Oracle = max(sessions%, processes%) |
| DB-010 | silêncio > 3 int. → HIGH; 3 falhas → MEDIUM | silêncio > **max(3 int., 5 min)** → HIGH; 3 falhas e ≥ 3 min → MEDIUM; suprimir quando DB-001 ativo |

Valores sem fonte direta, que são convenção nossa: o 10 de DB-002, o trecho de 10 min (inspirado nos 600 s do Zabbix Oracle), os 95 % de DB-004 (ajuste de amostragem sobre o "100 % do utilizável" do mercado) e o piso de 5 min do DB-010.

---

## B. Ciclo de vida das versões

### B.1 SQL Server (Microsoft Fixed Lifecycle Policy)

A Microsoft mostra as datas em horário do Pacífico, com término às 06:59:59 do dia seguinte. As datas abaixo são o último dia de suporte.

| Versão | Início | Fim do mainstream | Fim do estendido | Situação em 21/12/2026 | Fonte |
|---|---|---|---|---|---|
| 2016 | 01/06/2016 | 13/07/2021 | **14/07/2026** | **sem suporte** (só ESU pago, anos 1–3 até 07/2029) | [lifecycle 2016](https://learn.microsoft.com/en-us/lifecycle/products/sql-server-2016) |
| 2017 | 29/09/2017 | 11/10/2022 | **12/10/2027** | estendido; **sai nos próximos 12 meses** | [lifecycle 2017](https://learn.microsoft.com/en-us/lifecycle/products/sql-server-2017) |
| 2019 | 04/11/2019 | 28/02/2025 | 08/01/2030 | estendido | [lifecycle 2019](https://learn.microsoft.com/en-us/lifecycle/products/sql-server-2019) |
| 2022 | 16/11/2022 | 11/01/2028 | 11/01/2033 | mainstream (vira estendido 3 semanas depois do horizonte de 12 meses) | [lifecycle 2022](https://learn.microsoft.com/en-us/lifecycle/products/sql-server-2022) |
| 2025 | 18/11/2025 | 06/01/2031 | 06/01/2036 | mainstream | [lifecycle 2025](https://learn.microsoft.com/en-us/lifecycle/products/sql-server-2025) |

### B.2 PostgreSQL (política de 5 anos)

"O PGDG dá suporte a uma versão major por 5 anos a partir do lançamento inicial." Fonte: [postgresql.org/support/versioning](https://www.postgresql.org/support/versioning/).

| Versão | Lançamento | EOL (última minor) | Situação em 21/12/2026 |
|---|---|---|---|
| 13 | 24/09/2020 | 13/11/2025 | **sem suporte** |
| 14 | 30/09/2021 | 12/11/2026 | **sem suporte** (saiu há 5 semanas) |
| 15 | 13/10/2022 | **11/11/2027** | suportada; **sai nos próximos 12 meses** |
| 16 | 14/09/2023 | 09/11/2028 | suportada |
| 17 | 26/09/2024 | 08/11/2029 | suportada |
| 18 | 25/09/2025 | 14/11/2030 | suportada |
| 19 (extra) | 19/11/2026 | 19/11/2031 | suportada (lançada há 1 mês) |

### B.3 Oracle Database (Lifetime Support Policy, Technology Products, vigente a partir de 04/12/2026)

| Versão | GA | Fim do Premier Support | Fim do Extended Support | Situação em 21/12/2026 |
|---|---|---|---|---|
| 19c (Long Term Release) | abr/2019 | **dez/2029** | **dez/2032** (Extended de 01/01/2030 a 31/12/2032) | Premier |
| 21c (Innovation Release) | ago/2021 | **jul/2027** | **não disponível** | Premier; **sai nos próximos 12 meses** |
| 23ai | — | — | — | **substituída pela 26ai**: quem está na 23ai passa para a 26ai aplicando o Release Update de out/2025 (23.26.x), sem upgrade de banco. A 23ai não aparece mais na tabela da política. |
| 26ai Enterprise Edition (Long Term Release) | out/2025 | **dez/2031** | **a definir (TBD)** | Premier |

Notas da política: na 19c, de 01/05/2027 em diante o suporte exclui software de terceiros ligado ao Java 8 (afeta sobretudo AIX, zLinux, HP-UX, Solaris e Windows). Para 19c em HP-UX há a nota Doc ID 3080621.1. O Premier dos clientes AIX PPC32 e Linux x86-32 termina em jun/2027. Para detalhes de patches, a política remete às notas do MOS KB65129 (Error Correction Policy) e PNEWS1360 (Release Schedule), que exigem login.

Fontes: [Oracle Lifetime Support Policy: Technology Products (PDF)](https://www.oracle.com/us/assets/lifetime-support-technology-069183.pdf); [Oracle AI Database 26ai substitui a 23ai (blog Oracle)](https://blogs.oracle.com/database/oracle-announces-oracle-ai-database-26ai); [Oracle Database FAQ](https://www.oracle.com/database/faq/).

### B.4 Versões com suporte vigente em 21/12/2026

| Engine | Com suporte hoje | Saem nos próximos 12 meses (até 21/12/2027) | Já sem suporte |
|---|---|---|---|
| SQL Server | 2017 (estendido), 2019 (estendido), 2022 (mainstream), 2025 (mainstream) | **2017** (12/10/2027) | 2016 (14/07/2026) |
| PostgreSQL | 15, 16, 17, 18, 19 | **15** (11/11/2027) | 13, 14 |
| Oracle | 19c (Premier), 21c (Premier), 26ai (Premier; antiga 23ai) | **21c** (jul/2027, sem Extended) | — (as anteriores a 19c, fora do escopo) |

Observações para a P-27:
- O agente já declara `versao_minima: 14.0` (SQL Server 2017) e `versao_minima: 15` (PostgreSQL) nos scripts de coleta. Isso bate exatamente com "só versões com suporte vigente". A tabela mostra que essas duas mínimas sobem dentro de 12 meses: SQL Server para 2019 (15.x) depois de 12/10/2027 e PostgreSQL para 16 depois de 11/11/2027.
- SQL Server 2022 sai do mainstream em 11/01/2028, logo depois do horizonte. Fica no estendido, então continua na lista.
- Para Oracle, a matriz é 19c, 21c e 26ai. A 21c tem vida curta (jul/2027), então pode não valer o esforço de homologar.

## Adendo (2026-12-21): tablespace quase cheia no Oracle (DB-012, T-108)

- **Oracle (padrão do servidor):** um banco novo vem com alerta de tablespace em **85%** (aviso) e **97%** (crítico), e as tablespaces locais novas herdam esses valores. O alerta dispara quando o uso fica maior ou igual ao percentual. Fontes: [Managing Tablespace Alerts (Oracle Database Administrator's Guide 11g)](https://docs.oracle.com/cd/B28359_01/server.111/b28310/schema001.htm) e [tela de limiares de tablespace](https://docs.oracle.com/cd/E16338_01/server.112/b56320/img_text/tablespace_thresholds.htm).
- **Zabbix (template Oracle by Zabbix agent 2, 7.4):** `{$ORACLE.TBS.UTIL.PCT.MAX.WARN}` = 80 e `{$ORACLE.TBS.UTIL.PCT.MAX.HIGH}` = 90, sobre o tamanho máximo. Fonte: [integração Oracle do Zabbix](https://www.zabbix.com/integrations/oracle). O pedido [ZBXNEXT-7731](https://support.zabbix.com/si/jira.issueviews:issue-html/ZBXNEXT-7731/ZBXNEXT-7731.html) registra o falso positivo de medir sem o autoextend. A DB-012 evita isso porque `USED_PERCENT` de `CDB_TABLESPACE_USAGE_METRICS` já é relativo ao MAXSIZE.
- **Escolha:** os valores do próprio Oracle (85% e 97%), não provisórios. Histerese, coletas seguidas e projeção são convenção nossa (provisórios).

## Adendo 2 (2026-12-25): regras que a pesquisa não cobria e padrão comum (T-126)

Lido direto do código e da documentação de cada fonte em 25/12/2026.

| Regra | O que o mercado publica | O que fizemos |
|---|---|---|
| Fechamento | Datadog: alertar só quando todos os pontos do período violam o limite (`min`) e usar limite de recuperação ([flapping](https://docs.datadoghq.com/monitors/guide/reduce-alert-flapping/)); Prometheus: `keep_firing_for`; PagerDuty: pausa de 2, 3, 5, 10 ou 15 min para alerta passageiro ([auto-pause](https://support.pagerduty.com/main/docs/auto-pause-incident-notifications)) | 5 min no ciclo rápido e 15 min no lento |
| DB-003 | mais de 5 por minuto, warning ([postgres_mixin](https://github.com/prometheus-community/postgres_exporter/blob/master/postgres_mixin/alerts/postgres.libsonnet), awesome-prometheus-alerts); Zabbix PostgreSQL: qualquer deadlock sustentado por 5 min, High; Zabbix SQL Server: mais de 1 por segundo por 5 min, Average | mantido: fica dentro dessa faixa |
| DB-005 | não há limite de crescimento publicado; o node-mixin projeta sobre 6 h e avisa quando enche em 24 h, crítico em 4 h ([node-mixin](https://github.com/prometheus/node_exporter/blob/master/docs/node-mixin/config.libsonnet)) | severidade máxima passa de HIGH para MEDIUM; 10%, 50% e 1 GiB seguem convenção nossa |
| DB-006 | AWS: com mais processos que vCPUs começa a fila, mas espera alta e constante também indica gargalo abaixo dessa linha ([Max vCPU](https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/USER_PerfInsights.Overview.MaxCPU.html)) | sem número universal; mantido com a linha de base. Evolução: usar `host_cpu_count` quando as métricas do servidor chegarem |
| DB-007 | SQL Server força o plano anterior quando o ganho estimado de CPU passa de 10 s ([automatic tuning](https://learn.microsoft.com/en-us/sql/relational-databases/automatic-tuning/automatic-tuning)); Azure compara a última hora com 7 dias ([Intelligent Insights](https://learn.microsoft.com/en-us/azure/azure-sql/database/intelligent-insights-overview)) | novo mínimo de 10 s a mais no total. A Microsoft mede CPU; nós, duração |
| DB-008, faltando | PgHero: tabela com 10.000 linhas ou mais e menos de 95% dos acessos por índice ([indexes.rb](https://github.com/ankane/pghero/blob/master/lib/pghero/methods/indexes.rb)); Tiger Toolbox: descarta menos de 99 usos e exige custo × ganho × usos ≥ 100.000 ([view_IndexCreation](https://github.com/microsoft/tigertoolbox/blob/master/Index-Creation/view_IndexCreation.sql)) | 10.000 linhas e 100 usos têm fonte. Exigimos 50% de leituras completas, bem mais conservador que o PgHero. O custo da consulta ainda não é coletado |
| DB-009 | PostgreSQL reanalisa com 50 linhas + 10% ([documentação](https://www.postgresql.org/docs/current/runtime-config-vacuum.html)); SQL Server, com o menor entre 500 + 20% e √(1.000 × linhas) ([statistics](https://learn.microsoft.com/en-us/sql/relational-databases/statistics/statistics)); awesome-prometheus-alerts: 10 dias sem autoanalyze | mantido: 20% por 30 min quer dizer que o automático já deveria ter rodado |

Seguem sem fonte direta, marcados como provisórios: os números da DB-006, a recorrência da DB-003, os percentuais da DB-005, a razão 2×/5× da DB-007 e os percentuais de ganho da DB-008. São calibrados com dados reais do piloto.

## Adendo 3 (2026-12-26): disco e folga do servidor (DB-014 e DB-015, T-148)

Lido direto do código ou da documentação de cada fonte em 26/12/2026.

| Assunto | O que o mercado publica |
|---|---|
| Espaço livre | **Zabbix**, modelo Linux: 80% e 90% ocupado, por 5 min ([7.0](https://git.zabbix.com/projects/ZBX/repos/zabbix/raw/templates/os/linux/README.md?at=refs%2Fheads%2Frelease%2F7.0)). Na [5.0](https://git.zabbix.com/projects/ZBX/repos/zabbix/raw/templates/os/linux/README.md?at=refs%2Fheads%2Frelease%2F5.0) o percentual só valia junto de menos de 10 GB ou 5 GB livres, ou de encher em menos de 24 h; as versões novas tiraram essa segunda condição |
| | **Microsoft SCOM**: aviso com 10% e 2.000 MB, erro com 5% e 1.000 MB em disco sem sistema; os dois valores precisam ser passados juntos ([documentação](https://learn.microsoft.com/en-us/previous-versions/system-center/packs/dd262028(v=technet.10))) |
| | **node-mixin** (Prometheus): 5% e 3% livres, por 30 min ([config](https://github.com/prometheus/node_exporter/blob/master/docs/node-mixin/config.libsonnet)) |
| | **Datadog**: exemplo do guia com 10% livres ([guia](https://docs.datadoghq.com/monitors/guide/monitoring-available-disk-space/)) |
| Projeção | **node-mixin**: ritmo de 6 h; enche em 24 h com menos de 40% livres (aviso) ou em 4 h com menos de 20% (crítico), por 1 h ([alertas](https://github.com/prometheus/node_exporter/blob/master/docs/node-mixin/alerts/alerts.libsonnet)). O próprio arquivo avisa que rotinas de limpeza causam abre e fecha |
| | **Performance Co-Pilot**, usado no RHEL: 95% ocupado e cheio em 20 min no ritmo atual ([filesys.filling](https://github.com/performancecopilot/pcp/blob/main/src/pmieconf/filesys/filling)) |
| | **Datadog**: previsão de 24 h, 1 semana ou 1 mês, sem recomendar uma ([forecasts](https://docs.datadoghq.com/monitors/types/forecasts/)) |
| Memória | node-mixin: 90% por 15 min. Zabbix: 90% por 5 min; swap com menos de 50% livre |
| CPU | node-mixin: 90% por 15 min, só informativo; carga por CPU acima de 2 por 15 min, aviso. Zabbix: 90% por 5 min; carga por CPU acima de 1,5 |

**Escolha:** os limites com tamanho junto (Zabbix 5.0 e Microsoft), porque percentual sozinho alarma em disco de vários terabytes, e a projeção de 24 h do node-mixin. Não achamos limiar numérico de disco publicado pela Red Hat além do Performance Co-Pilot. A proteção contra degrau e ciclo (mediana, saldo, vaivém dos dias anteriores) é nossa.
