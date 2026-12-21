# DIAGNOSTICS — Rule engine e regras DB-xxx

**Status:** as dez regras DB-001 a DB-010 com código pronto (DB-009 só PostgreSQL), conjunto de regras v13. Achados persistidos, worker, API e página validados na VM em a539751; as regras DB-003 a DB-009 ainda não rodaram na VM. No SQL Server, a DB-009 e o uso de índices existentes (DB-008) aguardam a permissão de metadados (§6).
**Fonte:** PRODUCT §10 (Intelligence Engine) e §11 (Health Score) · decisões T-50 a T-59 em [DECISIONS.md](DECISIONS.md).

## 1. Onde fica

| Peça | Local |
|---|---|
| Catálogo de métricas (E10-01) | `packages/contracts/src/metrics/catalog.ts` |
| Tipos (regra, finding, evidência) | `packages/diagnostics/src/types.ts` |
| Entrada e helpers de série | `packages/diagnostics/src/series.ts` |
| Engine, registro de versões, parâmetros | `packages/diagnostics/src/engine.ts` |
| Regras | `packages/diagnostics/src/rules/db-0NN.ts` |
| Fixtures de teste | `packages/diagnostics/src/__fixtures__/builder.ts` (fora do build) |

`diagnostics` depende só de `@advisor/contracts` (catálogo) e de `zod`. Não depende de `telemetry`: quem chama (no futuro, o worker com o `MetricsQueryService`) monta a entrada.

## 2. Como funciona

```text
EvaluationInput (instância, windowEnd, séries, coletores esperados)
  → validação (zod, métricas do catálogo) → pontos ordenados, sem repetidos e só finitos
  → para cada regra do RuleSet:
       engine fora de `engines` ou capability ausente → not_applicable
       parâmetros = padrão da regra + sobreposição da chamada
       séries cortadas em [windowEnd − windowMs, windowEnd]
       regra.evaluate → ok | insufficient_data | not_applicable | triggered (FindingDraft[])
  → Finding: dedupKey, templates renderizados, evidências com ref E1..En, parâmetros usados
```

- **Função pura:** sem relógio, rede ou banco; a mesma entrada dá a mesma saída (testado).
- **Versionamento:** cada regra tem `version`; `RuleRegistry` guarda várias versões e devolve a maior; o `RuleSet` tem versão própria (`DEFAULT_RULE_SET.version`), que vai no relatório (`ruleSetVersion`, o mesmo campo do job `diagnostics.evaluate`).
- **Dado ausente nunca é violação:** um buraco maior que o permitido entre amostras quebra o trecho contínuo; métrica sem amostras na janela dá `insufficient_data`, não `ok`. Ausência de coleta é assunto da DB-010.
- **Evidências:** todo finding precisa de pelo menos uma (o engine recusa finding sem evidência). Tipos: `series` (pontos que sustentam a conclusão), `absence` (silêncio de coleta), `threshold` (limiar aplicado). No máximo 120 pontos por evidência (início e fim do trecho, `truncated: true`).
- **Deduplicação:** `dedupKey = regra:instância:assunto`, sem tempo. A deduplicação e o lifecycle em si são da E11-11.
- **Health Score:** cada regra declara a dimensão que afeta (§11). O cálculo fica no pacote `intelligence` (E11-13).

## 3. Regras implementadas

Limiares aprovados pelo responsável em D-18 ([DECISIONS.md](DECISIONS.md)), ajustados às boas práticas publicadas. A pesquisa completa, com links, está em [pesquisas/limiares-e-ciclo-de-vida.md](pesquisas/limiares-e-ciclo-de-vida.md) (§A). A coluna **Fonte** resume de onde veio cada valor. **Provisório** fica marcado só onde a pesquisa diz "convenção nossa", ou seja, valor sem fonte direta. O finding registra o valor usado e se ele era o padrão provisório. Qualquer parâmetro pode ser trocado por chamada (`evaluate(…, { params: { 'DB-010': { … } } })`).

**Intervalo de coleta:** os buracos e pisos escalam com o intervalo. Ele é o maior intervalo configurado entre os coletores esperados do banco. Sem coletor esperado, vale a mediana dos espaços entre as amostras (`collectionIntervalMs`). O buraco máximo efetivo é `max(maxGapMs, 2 × intervalo)`.

**Estado entre avaliações:** o worker passa ao engine os achados ainda não resolvidos do banco (`EvaluateOptions.openFindings`). As regras os consultam por `ctx.isOpen(assunto)` (histerese da DB-004) e `ctx.isActive(regra)` (supressão da DB-010). `isActive` também é verdadeiro quando a regra disparou na mesma avaliação, desde que venha antes no conjunto. Uma regra pode devolver `not_applicable` quando o sinal não informa nada naquele banco. Como `insufficient_data`, isso nunca resolve achado.

### DB-001 — Banco indisponível (v2) · dimensão: disponibilidade

Dois sinais, cada um com o seu achado:
1. **Queda** (assunto `instance`, **CRITICAL**): `db_up = 0` contínuo por pelo menos `minDownMs`, da primeira à última amostra em falha, e em pelo menos `minDownSamples` amostras. Várias séries de `db_up` no mesmo instante: vale a pior. Vale o trecho mais longo da janela. O finding diz se a instância continuava caída na última coleta ou quando voltou.
2. **Oscilação** (assunto `flapping`, **HIGH**): `flapMinTransitions` ou mais transições disponível ↔ inacessível nos últimos `flapWindowMs`. Cada coleta boa zera o trecho de queda, então um banco que cai e volta a cada minuto nunca abriria o sinal 1. Ficou como segundo sinal da DB-001, e não como regra nova: é o mesmo problema (disponibilidade), com o mesmo `db_up`, e o catálogo de regras do documento mestre (DB-001..DB-010) não muda. Queda longa e oscilação podem aparecer juntas.

Sem `db_up` na janela → `insufficient_data` (o silêncio é da DB-010).

| Parâmetro | Padrão | Provisório | Fonte |
|---|---|---|---|
| `windowMs` | 15 min | não | pesquisa A.1 (mantido) |
| `minDownMs` | 60 s | não | `for: 1m` de awesome-prometheus-alerts, Percona PMM e postgres_exporter mixin |
| `minDownSamples` | 2 | não | pesquisa A.1: piso de 2 amostras, para não depender só do intervalo |
| `maxGapMs` | 2 min (efetivo: max(2 min, 2 × intervalo)) | não | pesquisa A.1 |
| `flapWindowMs` | 10 min | não | `changes(up[10m]) >= 4` de awesome-prometheus-alerts |
| `flapMinTransitions` | 4 | não | idem |

Severidades aprovadas em D-18: queda **CRITICAL** (consenso das fontes) e oscilação **HIGH**. As fontes usam critical para a oscilação; HIGH foi a escolha aprovada.

Bordas: exatamente `minDownMs` dispara. Uma amostra em falha não dispara nem com `minDownMs = 0`. 3 transições em 10 min não disparam e 4 disparam; transições anteriores aos últimos 10 min não contam.

### DB-002 — Sessões bloqueadas (v2) · dimensão: concorrência

Soma `db_blocked_sessions` de todos os bancos em cada instante e procura bloqueio contínuo (soma ≥ `minBlockedSessions`) por pelo menos `minDurationMs`. Vale o trecho mais longo. A severidade é **MEDIUM**, ou **HIGH** quando ocorre um dos casos:
- o trecho tem `highBlockedSessions` ou mais em `highMinSamples` coletas seguidas (um pico isolado não eleva);
- o trecho dura `highDurationMs` ou mais.

Evidências: a soma em cada coleta do trecho (com o motivo do HIGH), a distribuição por banco no instante do pico e os limiares.

| Parâmetro | Padrão | Provisório | Fonte |
|---|---|---|---|
| `windowMs` | 15 min | não | pesquisa A.2 (comporta o trecho de 10 min) |
| `minBlockedSessions` | 1 | não | Zabbix MSSQL ("qualquer espera" por 5 min) |
| `minDurationMs` | 5 min | não | Zabbix MSSQL e Oracle (5 min) |
| `highBlockedSessions` | 10 | **sim** | convenção nossa: fica entre os 3 do Zabbix Oracle e os 50 do Datadog |
| `highMinSamples` | 2 | **sim** | convenção nossa (sustentado, não pico) |
| `highDurationMs` | 10 min | **sim** | convenção nossa, inspirada nos 600 s do Zabbix Oracle |
| `maxGapMs` | 3 min (efetivo: max(3 min, 2 × intervalo)) | não | pesquisa A.2 |

Bordas: exatamente 5 min dispara e 4 min não. Exatamente 10 min eleva e 9 min não. 10 sessões em uma coleta só não elevam; em 2 seguidas, elevam. A soma por instante pressupõe que os bancos da instância são coletados juntos (mesmo `collectedAt`). Limitação: `db_blocked_sessions` é uma foto por coleta, então 5 fotos seguidas podem ser bloqueios curtos e diferentes. A evolução prevista (v2 da pesquisa) é a métrica de maior espera.

### DB-003 — Deadlocks recorrentes (v1) · dimensão: concorrência

`db_deadlocks_total` é contador da instância (SQL Server: `system_health`; PostgreSQL: soma de `pg_stat_database.deadlocks`). A regra olha o aumento entre coletas seguidas. Queda do contador é reset (reinício) e conta o valor novo.
- **MEDIUM:** deadlock em `minIntervalsWithDeadlock` ou mais intervalos de coleta distintos da janela. Um episódio isolado não é recorrência.
- **HIGH:** algum intervalo com mais de `highPerMinute` deadlocks por minuto (aumento ÷ duração do intervalo), mesmo num episódio só.

Evidências: os aumentos de cada intervalo com deadlock e os limiares (com o pico por minuto). Menos de duas amostras na janela → `insufficient_data`.

| Parâmetro | Padrão | Provisório | Fonte |
|---|---|---|---|
| `windowMs` | 15 min | **sim** | convenção nossa (mesma janela das outras regras) |
| `minIntervalsWithDeadlock` | 2 | **sim** | convenção nossa: a pesquisa não cobre "recorrente" |
| `highPerMinute` | 5 | não | `deadlocks > 5/min` (warning) do awesome-prometheus-alerts para PostgreSQL e SQL Server (pesquisa A.2) |

Severidades provisórias: as fontes usam warning para o limiar de 5/min; HIGH e MEDIUM são escolha nossa.

Bordas: um intervalo com deadlock não dispara e dois disparam. Exatamente 5 por minuto não é HIGH (precisa ser maior). 10 deadlocks em um intervalo de 2 min (5 por minuto) também não é HIGH. Um buraco de coleta junta os aumentos num intervalo maior, e a taxa por minuto cai na mesma proporção.

### DB-004 — Saturação de conexões (v3) · dimensão: capacidade

Uso = `db_connections_total` ÷ limite utilizável, com o limite mais recente informado até o instante de cada amostra (limite informado só depois não vale). O limite utilizável é `db_connections_usable_max` (T-91): no PostgreSQL, `max_connections − superuser_reserved_connections − reserved_connections`; no SQL Server, `user connections`. Agente antigo, sem essa métrica na janela, usa `db_connections_max` (limite bruto).
- **HIGH:** uso ≥ `saturationRatio` por pelo menos `minDurationMs`.
- **CRITICAL:** uso ≥ `criticalRatio` por pelo menos `criticalMinDurationMs`, mesmo que o trecho acima de 85% seja mais curto que 5 min. Um pico de uma coleta só não conta.
- **Histerese:** com achado aberto, a regra continua disparada enquanto a última coleta estiver em `resolveBelowRatio` ou mais. Só resolve abaixo de 80%.
- **Sem limite configurado** → `not_applicable`: `db_connections_usable_max = 0` na coleta mais recente (o agente envia 0 explícito no SQL Server com `user connections = 0`) ou, sem essa métrica, SQL Server com 32.767 (`@@MAX_CONNECTIONS`) em `db_connections_max`.

Sem uma das duas métricas, ou sem limite conhecido antes das amostras → `insufficient_data`.

| Parâmetro | Padrão | Provisório | Fonte |
|---|---|---|---|
| `windowMs` | 15 min | não | pesquisa A.3 (mantido) |
| `saturationRatio` | 0,85 | não | awesome-prometheus-alerts e Grafana oracledb-mixin (85%); consenso de 80–85% |
| `minDurationMs` | 5 min | não | PMM, Zabbix e awesome Oracle (5 min) |
| `criticalRatio` | 0,95 | **sim** | convenção nossa: margem de amostragem sobre o "100% do utilizável" do mercado |
| `criticalMinDurationMs` | 1 min | não | `for: 1m` do crítico em awesome-prometheus-alerts |
| `resolveBelowRatio` | 0,80 | não | recovery threshold do Datadog e histerese do Zabbix |
| `maxGapMs` | 3 min (efetivo: max(3 min, 2 × intervalo)) | não | pesquisa A.3 |

Bordas: exatamente 85% por exatamente 5 min dispara. 83 de 100 brutos não satura; 83 de 97 utilizáveis (85,6%) satura. 99% em uma coleta só não vira CRITICAL. Com achado aberto, 80% mantém e 79% resolve.

**Oracle:** sem coletor ainda. O denominador será o maior entre sessions% e processes% de `V$RESOURCE_LIMIT`, com métricas próprias (nota no catálogo).

### DB-005 — Crescimento acelerado (v1) · dimensão: capacidade

Por banco (label `database`), compara a última e a primeira amostra de `db_database_size_bytes` (dados + log) na janela de 6 h. Há um finding por banco (assunto = nome do banco) quando o crescimento é de pelo menos `minGrowthBytes` **e** de pelo menos `minGrowthRatio` do tamanho inicial. A severidade é **MEDIUM**, ou **HIGH** a partir de `highGrowthRatio`. O texto traz a projeção por dia no ritmo medido. Banco com menos de `minCoverageMs` entre a primeira e a última amostra não é medido. Se nenhum banco tiver essa cobertura → `insufficient_data`. Banco encolhendo não dispara.

A janela é maior que a das outras regras. O worker lê cada métrica pela maior janela entre as regras que a declaram (`DiagnosticsEvaluator.metricLookbacks`): 6 h só de `db_database_size_bytes`. O tamanho é coletado no ciclo lento do agente (SQL Server: nunca abaixo de 5 min).

| Parâmetro | Padrão | Provisório | Fonte |
|---|---|---|---|
| `windowMs` | 6 h | **sim** | convenção nossa |
| `minCoverageMs` | 3 h | **sim** | convenção nossa |
| `minGrowthBytes` | 1 GiB | **sim** | convenção nossa (evita alarme em banco pequeno) |
| `minGrowthRatio` | 0,10 | **sim** | convenção nossa |
| `highGrowthRatio` | 0,50 | **sim** | convenção nossa |

A pesquisa de limiares não cobre DB-005: todos os valores e as severidades são provisórios. Bordas: 10% e 1 GiB exatos disparam; 512 MiB (mesmo com 50%) não; exatamente 3 h de amostras mede. Limitação: a comparação é entre as pontas da janela. Um encolhimento no meio (por exemplo, truncar o log) subestima o crescimento, o que é conservador. Baseline histórica fica para a E11-12.

### DB-006 — Waits elevados (v2) · dimensão: performance

SQL Server e PostgreSQL. `db_wait_duration_ms` é contador por classe de wait (`wait_class`), sem as esperas ociosas. No SQL Server vem de `sys.dm_os_wait_stats` (`waitclass.go`). No PostgreSQL, o agente estima o contador por amostragem de `pg_stat_activity` (sessões ativas esperando × tempo, T-98), com as mesmas classes, e ele zera quando o agente reinicia. Esperas mais curtas que o intervalo podem não aparecer. Em cada intervalo de coleta, o aumento somado das classes ÷ a duração do intervalo dá quantas tarefas esperavam ao mesmo tempo, em média. Queda do contador é reset e conta o valor novo.
- **MEDIUM:** média ≥ `minWaitingTasks` por pelo menos `minDurationMs`.
- **HIGH:** um trecho com média ≥ `highWaitingTasks` dura `minDurationMs`.

O texto traz as três classes dominantes, com a participação de cada uma. Evidências: a média em cada intervalo do trecho, a média por classe e os limiares. Menos de duas amostras → `insufficient_data`.

| Parâmetro | Padrão | Provisório | Fonte |
|---|---|---|---|
| `windowMs` | 15 min | **sim** | convenção nossa |
| `minWaitingTasks` | 2 | **sim** | convenção nossa |
| `highWaitingTasks` | 8 | **sim** | convenção nossa |
| `minDurationMs` | 5 min | não | mesmo padrão de 5 min do Zabbix e do PMM para saturação (pesquisa A.0 e A.3) |
| `maxGapMs` | 3 min (efetivo: max(3 min, 2 × intervalo)) | não | pesquisa A.2/A.3 |

Bordas: exatamente 2 por exatamente 5 min dispara e 4 min não. Um pico curto, mesmo alto, não dispara. Limitação: a média não leva em conta quantos núcleos a instância tem; 8 tarefas esperando pesam mais numa máquina de 4 núcleos que numa de 64. Esse dado ainda não é coletado.

### DB-007 — Regressão SQL (v1) · dimensão: performance

Por consulta (`query_id`: `query_hash` no SQL Server, `queryid` no PostgreSQL; nunca o texto), a regra compara a duração média por execução (`db_statement_duration_ms`) das últimas `recentSamples` coletas com a **linha de base da própria consulta**: a mediana das coletas anteriores na janela de 6 h.

Há finding quando **todas** as coletas recentes atendem às três condições:
- duração ≥ `minSlowdownRatio` × a linha de base;
- piora de pelo menos `minDeltaMs` por execução;
- pelo menos `minExecutions` execuções.

A severidade é **MEDIUM**, ou **HIGH** a partir de `highSlowdownRatio`. Um pico de uma coleta só não dispara. As leituras lógicas e a CPU por execução (CPU só no SQL Server) entram na evidência. Se subiram na mesma proporção, o texto aponta mudança de plano como causa provável.

Há um finding por consulta (assunto `banco:query_id`). O agente envia, por banco, só as 20 consultas de maior tempo no intervalo lento (T-101). Consulta cuja última coleta é mais velha que `maxRecentAgeMs` saiu do top 20 e não é avaliada, assim como a que não tem `recentSamples` + `minBaselineSamples` coletas. Se nenhuma consulta der para avaliar → `insufficient_data`.

| Parâmetro | Padrão | Provisório | Fonte |
|---|---|---|---|
| `windowMs` | 6 h | **sim** | convenção nossa |
| `recentSamples` | 2 | **sim** | convenção nossa (sustentado, não pico) |
| `minBaselineSamples` | 3 | **sim** | convenção nossa |
| `minSlowdownRatio` | 2 | **sim** | convenção nossa |
| `highSlowdownRatio` | 5 | **sim** | convenção nossa |
| `minDeltaMs` | 50 ms | **sim** | convenção nossa |
| `minExecutions` | 10 | **sim** | convenção nossa |
| `maxRecentAgeMs` | 15 min | **sim** | convenção nossa (2 a 3 intervalos lentos) |

Bordas: exatamente 2× com 50 ms a mais dispara; 99 ms contra 50 ms não. 10 execuções disparam e 9 não. Limitação: a linha de base é a própria janela de 6 h. Uma consulta que piorou há mais tempo vira a nova linha de base; a baseline histórica fica para a E11-12.

### DB-008 — Possível problema de índice (v1) · dimensão: performance

Por tabela, com base no **uso real na janela** (aumento dos contadores), nunca só porque há varredura (PRODUCT §10.5). Na mesma coleta, o reset das estatísticas conta o valor novo.
- **PostgreSQL** (`db_table_seq_scans_total`, `db_table_seq_rows_read_total`, `db_table_index_scans_total`): **LOW** quando há varreduras sequenciais frequentes (`minSeqScans`), que leem muitas linhas cada (`minRowsPerScan` = Δlinhas ÷ Δvarreduras) e são a maior parte do acesso à tabela (`minSeqShare` = sequenciais ÷ (sequenciais + buscas por índice)). Tabela pequena e tabela já acessada sobretudo por índice ficam de fora.
- **PostgreSQL**, índices comuns nunca usados (`db_table_unused_indexes`): **INFO**, em finding separado (assunto `banco:indices-sem-uso`), com o aviso de que as estatísticas podem ter sido zeradas há pouco.
- **SQL Server** (`db_table_missing_index_uses_total`, `db_table_missing_index_impact_ratio`): índice sugerido pelo otimizador que teria sido usado na janela (`minMissingIndexUses`, aumento do contador, não o acumulado desde o início da instância) com ganho estimado ≥ `minImpactRatio` → **LOW**; ganho ≥ `highImpactRatio` → **MEDIUM**.

Há um finding por banco (assunto = nome do banco), com até 5 tabelas no texto e todas nas evidências. Sem nenhuma dessas métricas → `insufficient_data`. Seletividade e cardinalidade por coluna ainda não são coletadas: a recomendação pede para conferir antes de criar ou remover índice.

| Parâmetro | Padrão | Provisório | Fonte |
|---|---|---|---|
| `windowMs` | 1 h | **sim** | convenção nossa |
| `minSeqScans` | 60 | **sim** | convenção nossa (cerca de uma por minuto) |
| `minRowsPerScan` | 10.000 | **sim** | convenção nossa |
| `minSeqShare` | 0,5 | **sim** | convenção nossa |
| `minMissingIndexUses` | 100 | **sim** | convenção nossa |
| `minImpactRatio` | 0,5 | **sim** | convenção nossa |
| `highImpactRatio` | 0,8 | **sim** | convenção nossa |

Bordas: exatamente 60 varreduras, 10 mil linhas por varredura e 50% dos acessos disparam; 9.999 linhas ou 49% não. 100 usos e 50% de ganho exatos disparam LOW.

### DB-009 — Estatísticas potencialmente desatualizadas (v1) · dimensão: performance

Só **PostgreSQL**. No SQL Server, ler `sys.stats` depende da decisão sobre permissão de metadados. Por tabela, a regra divide as linhas modificadas desde a última atualização das estatísticas (`db_table_stats_modified_rows`, de `n_mod_since_analyze`) pelas linhas da tabela (`db_table_live_rows`). A tabela conta quando passa de `minModifiedRatio` **e** de `minModifiedRows` por pelo menos `minPersistMs` até a última coleta. Uma carga grande que o autoanalyze logo resolve não conta.

Há um finding por banco (assunto = nome do banco), com até 5 tabelas no texto e todas nas evidências: razão, linhas e idade das estatísticas (`db_table_stats_age_ms`; sem idade = nunca analisada). A severidade é **LOW**, ou **MEDIUM** quando alguma tabela tem mais modificações que linhas (`highModifiedRatio`). O agente envia as 20 tabelas mais modificadas do banco da conexão (T-99). Sem `db_table_stats_modified_rows` → `insufficient_data`. Se nenhuma tabela tiver as duas métricas, também.

| Parâmetro | Padrão | Provisório | Fonte |
|---|---|---|---|
| `windowMs` | 1 h | **sim** | convenção nossa |
| `minModifiedRatio` | 0,20 | **sim** | 2 × o gatilho padrão do autoanalyze (`autovacuum_analyze_scale_factor` = 0,1, documentação do PostgreSQL): o autoanalyze já deveria ter rodado |
| `minModifiedRows` | 10.000 | **sim** | convenção nossa (tabela pequena não importa) |
| `minPersistMs` | 30 min | **sim** | convenção nossa (o autovacuum acorda a cada 1 min por padrão) |
| `highModifiedRatio` | 1,0 | **sim** | convenção nossa |

Bordas: exatamente 30 min acima dos limiares dispara e 25 min não. Quando a tabela é analisada (modificadas voltam a 0), o finding resolve.

### DB-010 — Falha de coleta (v2) · dimensão: saúde operacional

Por coletor (label reservado `collector`):
1. **Silêncio** (**HIGH**): coletor esperado (`expectedCollectors`) sem nenhuma amostra, de qualquer métrica, há mais de `max(intervalo × missedIntervals, minSilenceMs)`.
2. **Falha explícita** (**MEDIUM**): `db_collector_up = 0` em `minConsecutiveFailures` coletas seguidas e por pelo menos `minFailureMs`. O tempo conta da primeira à última coleta em falha, mais um intervalo, porque cada coleta cobre o seu intervalo: a 60 s, 3 falhas = 3 min. Esse sinal **não abre achado enquanto a DB-001 estiver ativa** no mesmo banco (disparada na avaliação ou com achado aberto): com o banco fora, a falha de coleta é consequência. Se a única falha encontrada for essa, a regra devolve `not_applicable`, que não resolve achado aberto.

| Parâmetro | Padrão | Provisório | Fonte |
|---|---|---|---|
| `windowMs` | 15 min | não | pesquisa A.4 (comporta o piso de 5 min) |
| `missedIntervals` | 3 | não | padrão recorrente "vários intervalos sem dado" (Zabbix agente passivo: 3 min) |
| `minSilenceMs` | 5 min | **sim** | convenção nossa, próxima do `nodata(…,5m)` do Zabbix Oracle |
| `minConsecutiveFailures` | 3 | não | Zabbix Oracle (`#3`, 3 coletas) |
| `minFailureMs` | 3 min | não | pesquisa A.4 (piso em tempo para coleta curta) |

Severidades: silêncio **HIGH** (meio-termo entre o critical do Prometheus/PMM e o Average do Zabbix) e falha explícita **MEDIUM** (igual ao Redgate).

Bordas: silêncio exatamente igual ao limite não dispara (precisa ser maior). Com coleta de 15 s, 3 falhas não bastam: são precisas 12 (3 min). Sem coletores esperados nem séries `db_collector_up` → `insufficient_data`.

## 4. Achados persistidos e ciclo de vida (E11-11)

Tabelas `findings` e `finding_evidences` (migration 0005, [DATABASE_MODEL.md](DATABASE_MODEL.md) §4). O planejamento é puro (`planLifecycle` em `src/lifecycle.ts`); a gravação fica em `src/store.ts`.

| Situação na avaliação | Efeito |
|---|---|
| Regra dispara e não há achado não resolvido com a mesma `dedupKey` | achado novo, status **NEW**, evidências `detected` |
| Regra dispara de novo numa janela posterior | `last_seen_at` e `occurrences` atualizados; **NEW → OPEN**; ACKNOWLEDGED e SUPPRESSED ficam; severidade só sobe (com evidências `escalated`) |
| Regra roda com dados e devolve `ok` | achados não resolvidos daquela regra no banco → **RESOLVED**, com evidência `resolved` (motivo objetivo da regra e janela) |
| `insufficient_data` ou `not_applicable` | nada muda: sem dados não há resolução |
| Mesma janela avaliada de novo (retry do job) | nada muda |

Status manual (API, permissão `findings.update`): ACKNOWLEDGED, SUPPRESSED e de volta a OPEN, com auditoria `finding.status_changed`. RESOLVED nunca é manual: se o problema voltar depois de resolvido, abre-se um achado novo.

Limitação conhecida (v1): numa regra com vários assuntos (DB-010, por coletor; DB-001, queda e oscilação), um assunto que volta ao normal só tem o achado resolvido quando a regra inteira devolve `ok` para o banco. É conservador: nunca resolve sem evidência, mas pode manter aberto por mais tempo.

## 5. Avaliação no worker (T-80)

```text
agendador (a cada DIAGNOSTICS_INTERVAL_MS) → instances_due_for_evaluation() → job por banco (id = banco + janela)
  → DiagnosticsEvaluator: banco e coletores esperados (último heartbeat) sob RLS
  → MetricsQueryService.rawSeries (cada métrica pela maior janela entre as regras que a usam)
  → advisory lock do banco → achados não resolvidos → evaluate(DEFAULT_RULE_SET, openFindings) → planLifecycle → findings/finding_evidences
```

Variáveis do worker: `VICTORIAMETRICS_URL` (obrigatória para ligar), `DIAGNOSTICS_INTERVAL_MS` (60 s, provisório), `DIAGNOSTICS_INGEST_LAG_MS` (30 s, provisório), `DIAGNOSTICS_CONCURRENCY` (4). Teste de ponta a ponta com PostgreSQL real em `packages/diagnostics/src/evaluator.int.test.ts`; no ambiente completo, o passo de diagnósticos do `vm-test.sh`.

## 6. Pendências (P-29 / D-18)

Os limiares foram decididos em D-18. Ficam em aberto:
- revisar os valores **provisórios** da §3 (convenção nossa) com os dados reais do piloto;
- o denominador da DB-004 no Oracle, quando houver coletor (§3, DB-004);
- a versão mínima de engine de cada regra (`minEngineVersion: null`), que depende de P-27.

### Sinais que ainda faltam

As métricas de DB-006 (PostgreSQL), DB-007, DB-008 e DB-009 chegaram com T-98 a T-101. Falta no SQL Server o que depende da decisão sobre permissão de metadados:

| Regra | Falta | Por que as métricas atuais não servem |
|---|---|---|
| DB-008 no SQL Server, índices existentes | uso de cada índice (`sys.dm_db_index_usage_stats`) | depende da permissão de metadados; os índices ausentes sugeridos já entram na regra |
| DB-009 no SQL Server | idade e linhas modificadas desde a última atualização (`sys.dm_db_stats_properties`: `last_updated`, `modification_counter`) | depende da permissão de metadados (`sys.stats`); no PostgreSQL a regra já existe |

