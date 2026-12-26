# DIAGNOSTICS — Rule engine e regras DB-xxx

**Status:** as regras DB-001 a DB-010, DB-012 (tablespace, só Oracle), DB-013 (backup), DB-014 (disco do servidor), DB-015 (servidor sem folga), DB-016 (banco fora do ar dentro da instância, só SQL Server), DB-017 (banco de reserva defasado, só Oracle) e DB-018 (rotina com falha ou atrasada, só Oracle) com código pronto (DB-009 só PostgreSQL; DB-011 reservada), conjunto de regras v25, com linha de base histórica nas DB-005, DB-006 e DB-007 (§5a). Achados persistidos, worker, API e página validados na VM em a539751; as regras DB-003 a DB-009 ainda não rodaram na VM. No SQL Server, a DB-009 e o uso de índices existentes (DB-008) aguardam a permissão de metadados (§6).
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

**Intervalo de coleta:** os buracos e pisos escalam com o intervalo. Ele é o maior intervalo efetivo entre os coletores **rápidos** esperados do banco, porque as regras que o usam (DB-001, DB-002, DB-004, DB-006) leem métricas do ciclo rápido. O ciclo lento (≥ 5 min, T-110) só conta quando não há coletor rápido esperado. As regras de métrica lenta com "última coleta recente" (DB-007, DB-012) aceitam até 3 intervalos lentos. Sem coletor esperado, vale a mediana dos espaços entre as amostras (`collectionIntervalMs`). O buraco máximo efetivo é `max(maxGapMs, 2 × intervalo)`.

**Estado entre avaliações:** o worker passa ao engine os achados ainda não resolvidos do banco (`EvaluateOptions.openFindings`). As regras os consultam por `ctx.isOpen(assunto)` (histerese da DB-004) e `ctx.isActive(regra)` (supressão da DB-010). `isActive` também é verdadeiro quando a regra disparou na mesma avaliação, desde que venha antes no conjunto. Uma regra pode devolver `not_applicable` quando o sinal não informa nada naquele banco. Como `insufficient_data`, isso nunca resolve achado.

### DB-001 — Banco indisponível (v4) · dimensão: disponibilidade

Dois sinais, cada um com o seu achado:
1. **Queda** (assunto `instance`, **CRITICAL**): `db_up = 0` contínuo por pelo menos `minDownMs`, da primeira à última amostra em falha, e em pelo menos `minDownSamples` amostras. Várias séries de `db_up` no mesmo instante: vale a pior. Vale o trecho mais longo da janela. O finding diz se a instância continuava caída na última coleta ou quando voltou.
2. **Oscilação** (assunto `flapping`, **HIGH**): `flapMinTransitions` ou mais transições disponível ↔ inacessível nos últimos `flapWindowMs`. Cada coleta boa zera o trecho de queda, então um banco que cai e volta a cada minuto nunca abriria o sinal 1. Ficou como segundo sinal da DB-001, e não como regra nova: é o mesmo problema (disponibilidade), com o mesmo `db_up`, e o catálogo de regras do documento mestre (DB-001..DB-010) não muda. Queda longa e oscilação podem aparecer juntas.

A regra lê 4 h para trás (`windowMs`) e avalia só os últimos `recentMs` (15 min) ou 3 intervalos de coleta, o que for maior: com coleta a cada 30 min ou 1 h, 15 min nunca juntavam duas amostras (T-128). Com achado aberto e a última coleta em falha, responde `insufficient_data` em vez de fechar.

Sem `db_up` nesse período → `insufficient_data` (o silêncio é da DB-010).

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
| `highDurationMs` | 10 min | não | Zabbix Oracle (`SESSION.LOCK.MAX.TIME` = 600 s) |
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

**Oracle:** o coletor (T-107) não envia `db_connections_usable_max`, então o denominador é `db_connections_max` (parâmetro `sessions`). O maior entre sessions% e processes% de `V$RESOURCE_LIMIT` fica para depois, com métrica própria (nota no catálogo).

### DB-005 — Crescimento acelerado (v3) · dimensão: capacidade

Por banco (label `database`), compara a última e a primeira amostra de `db_database_size_bytes` (dados + log) na janela de 6 h. Há um finding por banco (assunto = nome do banco) quando o crescimento é de pelo menos `minGrowthBytes` **e** de pelo menos `minGrowthRatio` do tamanho inicial. A severidade é **LOW**, ou **MEDIUM** a partir de `highGrowthRatio` (v3): crescer não é parar, e nenhuma ferramenta pesquisada trata o crescimento sozinho como urgente, só a projeção de encher. O texto traz a projeção por dia no ritmo medido. Banco com menos de `minCoverageMs` entre a primeira e a última amostra não é medido. Se nenhum banco tiver essa cobertura → `insufficient_data`. Banco encolhendo não dispara.

A janela é maior que a das outras regras. O worker lê cada métrica pela maior janela entre as regras que a declaram (`DiagnosticsEvaluator.metricLookbacks`): 6 h só de `db_database_size_bytes`. O tamanho é coletado no ciclo lento do agente (SQL Server: nunca abaixo de 5 min).

| Parâmetro | Padrão | Provisório | Fonte |
|---|---|---|---|
| `windowMs` | 6 h | **sim** | convenção nossa |
| `minCoverageMs` | 3 h | **sim** | convenção nossa |
| `minGrowthBytes` | 1 GiB | **sim** | convenção nossa (evita alarme em banco pequeno) |
| `minGrowthRatio` | 0,10 | **sim** | convenção nossa |
| `highGrowthRatio` | 0,50 | **sim** | convenção nossa |

A pesquisa de limiares não cobre DB-005: todos os valores e as severidades são provisórios. Bordas: 10% e 1 GiB exatos disparam; 512 MiB (mesmo com 50%) não; exatamente 3 h de amostras mede. Limitação: a comparação é entre as pontas da janela. Um encolhimento no meio (por exemplo, truncar o log) subestima o crescimento, o que é conservador.

**Linha de base (v2, §5a):** quando o banco costuma crescer nessas mesmas 6 h (carga semanal, por exemplo), o mínimo em bytes sobe para `baselineFactor` (1,5, provisório) × o crescimento habitual, até `maxBaselineRaise` (4, provisório) × 1 GiB. A razão mínima de 10% continua fixa.

### DB-006 — Waits elevados (v4) · dimensão: performance

SQL Server, PostgreSQL e Oracle (desde a v4). `db_wait_duration_ms` é contador por classe de wait (`wait_class`), sem as esperas ociosas. No SQL Server vem de `sys.dm_os_wait_stats` (`waitclass.go`). No PostgreSQL, o agente estima o contador por amostragem de `pg_stat_activity` (sessões ativas esperando × tempo, T-98), com as mesmas classes, e ele zera quando o agente reinicia. No Oracle vem de `V$SYSTEM_EVENT` sem a classe Idle, com as classes traduzidas (T-107); o contador zera quando a instância reinicia. Esperas mais curtas que o intervalo podem não aparecer. Em cada intervalo de coleta, o aumento somado das classes ÷ a duração do intervalo dá quantas tarefas esperavam ao mesmo tempo, em média. Queda do contador é reset e conta o valor novo.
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

**Linha de base (v3, §5a):** o nível habitual é o quantil `baselineQuantile` (0,95) das tarefas em espera na mesma hora das semanas (ou dias) anteriores; a janela comparável só conta com `minBaselineSamples` (10) intervalos. Os dois limiares sobem para `baselineFactor` (1,5) × o habitual, nunca abaixo do fixo e no máximo `maxBaselineRaise` (4) × o fixo. Todos provisórios. Exemplo: habitual 3 → MEDIUM a partir de 4,5; habitual 20 → MEDIUM a partir de 8 e HIGH a partir de 30.

### DB-007 — Regressão SQL (v5) · dimensão: performance

Por consulta (`query_id`: `query_hash` no SQL Server, `queryid` no PostgreSQL, SQL_ID no Oracle desde a v3; nunca o texto), a regra compara a duração média por execução (`db_statement_duration_ms`) das últimas `recentSamples` coletas com a **linha de base da própria consulta**: a mediana das coletas anteriores na janela de 6 h.

Há finding quando **todas** as coletas recentes atendem às três condições e a piora somada (ms a mais × execuções) chega a `minTotalDelayMs`:
- duração ≥ `minSlowdownRatio` × a linha de base;
- piora de pelo menos `minDeltaMs` por execução;
- pelo menos `minExecutions` execuções.

A severidade é **MEDIUM**, ou **HIGH** a partir de `highSlowdownRatio`. Um pico de uma coleta só não dispara. As leituras lógicas e a CPU por execução (CPU no SQL Server e no Oracle) entram na evidência. Se subiram na mesma proporção, o texto aponta mudança de plano como causa provável.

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
| `minTotalDelayMs` | 10 s | não | ganho mínimo da correção automática de planos do SQL Server (adendo 2 da pesquisa) |
| `maxRecentAgeMs` | 15 min | **sim** | convenção nossa (2 a 3 intervalos lentos) |

Bordas: exatamente 2×, com 50 ms a mais e 10 s no total, dispara; 99 ms contra 50 ms não. 10 execuções disparam e 9 não. **Linha de base histórica (v2, §5a):** a duração habitual da consulta é a mediana na mesma hora das semanas (ou dias) anteriores, contando a janela com pelo menos `minHistorySamples` (2, provisório) coletas. A comparação usa a **maior** entre a mediana da janela e a habitual: consulta que sempre fica lenta nesse horário não vira regressão. Com histórico, a consulta é avaliada mesmo sem `minBaselineSamples` coletas anteriores na janela (acabou de entrar no top 20). Sem histórico, vale só a janela, como na v1. Limitação: uma regressão que já dura mais de 4 semanas vira o habitual.

### DB-008 — Possível problema de índice (v3) · dimensão: performance

Por tabela, com base no **uso real na janela** (aumento dos contadores), nunca só porque há varredura (PRODUCT §10.5). Na mesma coleta, o reset das estatísticas conta o valor novo.
- **PostgreSQL** (`db_table_seq_scans_total`, `db_table_seq_rows_read_total`, `db_table_index_scans_total`): **LOW** quando há varreduras sequenciais frequentes (`minSeqScans`), que leem muitas linhas cada (`minRowsPerScan` = Δlinhas ÷ Δvarreduras) e são a maior parte do acesso à tabela (`minSeqShare` = sequenciais ÷ (sequenciais + buscas por índice)). Tabela pequena e tabela já acessada sobretudo por índice ficam de fora.
- **PostgreSQL**, índices comuns sem nenhum uso há `minUnusedDays` dias ou mais (`db_table_unused_indexes`): **INFO**, em finding separado (assunto `banco:indices-sem-uso`). O histórico vem das janelas comparáveis de §5a (mesma hora dos dias e semanas anteriores): conta o menor número entre a janela de 7 dias atrás e agora, então índice novo, tabela nova e estatística zerada há pouco não entram. Sem coleta naquela hora, vale a semana anterior a ela. Achado aberto aceita 6 dias, para não fechar e reabrir por uma hora sem coleta; falha ao ler o histórico não abre nem fecha.
- **SQL Server** (`db_table_missing_index_uses_total`, `db_table_missing_index_impact_ratio`): índice sugerido pelo otimizador que teria sido usado na janela (`minMissingIndexUses`, aumento do contador, não o acumulado desde o início da instância) com ganho estimado ≥ `minImpactRatio` → **LOW**; ganho ≥ `highImpactRatio` → **MEDIUM**.

Há um finding por banco (assunto = nome do banco), com até 5 tabelas no texto e todas nas evidências. Sem nenhuma dessas métricas → `insufficient_data`. Seletividade e cardinalidade por coluna ainda não são coletadas: a recomendação pede para conferir antes de criar ou remover índice.

| Parâmetro | Padrão | Provisório | Fonte |
|---|---|---|---|
| `windowMs` | 1 h | **sim** | convenção nossa |
| `minUnusedDays` | 7 | não | decisão do responsável (T-124) |
| `minSeqScans` | 60 | **sim** | convenção nossa (cerca de uma por minuto) |
| `minRowsPerScan` | 10.000 | não | corte do PgHero para índice faltando (10.000 linhas) |
| `minSeqShare` | 0,5 | **sim** | convenção nossa |
| `minMissingIndexUses` | 100 | não | Microsoft Tiger Toolbox descarta sugestão com menos de 99 usos |
| `minImpactRatio` | 0,5 | **sim** | convenção nossa |
| `highImpactRatio` | 0,8 | **sim** | convenção nossa |

Bordas: exatamente 60 varreduras, 10 mil linhas por varredura e 50% dos acessos disparam; 9.999 linhas ou 49% não. 100 usos e 50% de ganho exatos disparam LOW.

### DB-009 — Estatísticas potencialmente desatualizadas (v2) · dimensão: performance

Só **PostgreSQL**. No SQL Server, ler `sys.stats` depende da decisão sobre permissão de metadados. Por tabela, a regra divide as linhas modificadas desde a última atualização das estatísticas (`db_table_stats_modified_rows`, de `n_mod_since_analyze`) pelas linhas da tabela (`db_table_live_rows`). A tabela conta quando passa de `minModifiedRatio` **e** de `minModifiedRows` por pelo menos `minPersistMs` até a última coleta. Uma carga grande que o autoanalyze logo resolve não conta.

Há um finding por banco (assunto = nome do banco), com até 5 tabelas no texto e todas nas evidências: razão, linhas e idade das estatísticas (`db_table_stats_age_ms`; sem idade = nunca analisada). A severidade é **LOW**, ou **MEDIUM** quando alguma tabela tem mais modificações que linhas (`highModifiedRatio`). O agente envia as 20 tabelas mais modificadas do banco da conexão (T-99). Sem `db_table_stats_modified_rows` → `insufficient_data`. Se nenhuma tabela tiver as duas métricas, também.

| Parâmetro | Padrão | Provisório | Fonte |
|---|---|---|---|
| `windowMs` | 1 h | **sim** | convenção nossa |
| `minModifiedRatio` | 0,20 | **sim** | 2 × o gatilho padrão do autoanalyze (`autovacuum_analyze_scale_factor` = 0,1, documentação do PostgreSQL): o autoanalyze já deveria ter rodado |
| `minModifiedRows` | 10.000 | não | mesmo corte de tabela relevante do PgHero |
| `minPersistMs` | 30 min | **sim** | convenção nossa (o autovacuum acorda a cada 1 min por padrão) |
| `highModifiedRatio` | 1,0 | **sim** | convenção nossa |

Bordas: exatamente 30 min acima dos limiares dispara e 25 min não. Quando a tabela é analisada (modificadas voltam a 0), o finding resolve.

### DB-010 — Falha de coleta (v5) · dimensão: saúde operacional

**Uma causa, um achado (T-128):** com pelo menos 2 coletores, todos os do ciclo rápido em silêncio e nenhum do lento mandando depois deles, abre um achado só (**HIGH**, assunto `agente`). Com a DB-001 ativa e o agente ainda mandando algum dado, o silêncio dos outros coletores não abre achado. O silêncio também só conta a partir do início do worker (plataforma fora do ar não é falha do agente). Coletor ainda na carência ou com dado em trânsito não abre nem fecha: se há achado aberto dele, a regra responde `insufficient_data`.

Por coletor (label reservado `collector`):
1. **Silêncio** (**HIGH**): coletor esperado (`expectedCollectors`) sem nenhuma amostra de `db_collector_up` (todo item do agente traz essa métrica) há mais de `max(intervalo × missedIntervals, minSilenceMs)`. O **intervalo é o efetivo do coletor** (T-110): o da instância no ciclo rápido e max(instância, 5 min) no lento, pelo mapa `COLLECTOR_CYCLES` dos contratos, conferido contra o agente. Coletor fora do mapa conta como lento.
   - **Carência:** o silêncio só conta a partir do mais recente entre o cadastro do banco e o início do agente (último heartbeat − `uptimeSeconds`). O heartbeat que chega antes da primeira amostra não abre "sem dados"; depois da carência, o silêncio real abre HIGH, dizendo desde quando o coletor era esperado.
   - **Atraso de entrega:** se o último heartbeat (de até 10 min) informa buffer pendente que começa até o limite depois do último dado (`buffer.oldestAt`), o buraco é dado em trânsito, por exemplo na volta de uma queda da plataforma. Não abre achado, e o motivo do `ok` diz isso. Quando o agente reenvia, as amostras chegam com o horário original e o buraco some.
2. **Falha explícita** (**MEDIUM**): `db_collector_up = 0` em `minConsecutiveFailures` coletas seguidas e por pelo menos `minFailureMs`, olhando só o fim da janela (`failureWindowMs`, ou (minConsecutiveFailures + 1) intervalos do coletor se for maior). O tempo conta da primeira à última coleta em falha, mais um intervalo, porque cada coleta cobre o seu intervalo: a 60 s, 3 falhas = 3 min. Esse sinal **não abre achado enquanto a DB-001 estiver ativa** no mesmo banco (disparada na avaliação ou com achado aberto): com o banco fora, a falha de coleta é consequência. Se a única falha encontrada for essa, a regra devolve `not_applicable`, que não resolve achado aberto.

| Parâmetro | Padrão | Provisório | Fonte |
|---|---|---|---|
| `windowMs` | 4 h | não | 3 × o maior intervalo permitido (`collection_interval_seconds` ≤ 3600) mais 1 h (T-110) |
| `failureWindowMs` | 15 min | não | a janela da v2, pesquisa A.4 |
| `missedIntervals` | 3 | não | padrão recorrente "vários intervalos sem dado" (Zabbix agente passivo: 3 min) |
| `minSilenceMs` | 5 min | **sim** | convenção nossa, próxima do `nodata(…,5m)` do Zabbix Oracle |
| `minConsecutiveFailures` | 3 | não | Zabbix Oracle (`#3`, 3 coletas) |
| `minFailureMs` | 3 min | não | pesquisa A.4 (piso em tempo para coleta curta) |

Severidades: silêncio **HIGH** (meio-termo entre o critical do Prometheus/PMM e o Average do Zabbix) e falha explícita **MEDIUM** (igual ao Redgate).

Bordas: silêncio exatamente igual ao limite não dispara (precisa ser maior). Coletor lento a 60 s de instância: 15 min sem dado é ok e 16 min dispara; com instância de 1 h, o limite é 3 h. Simulação de 24 h com avaliação a cada minuto, ciclo lento e jitter de ±10% e ±50% (mais a duração da execução): nenhum falso positivo (`db-010.test.ts`). Com coleta de 15 s, 3 falhas não bastam: são precisas 12 (3 min). Sem coletores esperados nem séries `db_collector_up` → `insufficient_data`.

### DB-012 — Tablespace quase cheia (v1) · dimensão: capacidade

Só **Oracle**. A DB-011 está reservada para a conformidade com a homologação do ERP (D-07). Há um achado por tablespace **permanente** e contêiner (CDB$ROOT, cada PDB ou o banco não-CDB); o assunto é `contêiner:tablespace`.

`db_tablespace_used_ratio` é o uso em relação ao **tamanho máximo, já contando o autoextend** (`USED_PERCENT` de `CDB_TABLESPACE_USAGE_METRICS`). Por isso a regra não precisa de `maxbytes`: uma tablespace pequena com autoextend folgado não dispara. Limitação: o Oracle conta o MAXSIZE configurado, não o disco livre. Se o disco encher antes, o autoextend para. A recomendação manda conferir isso, porque o disco não é medido.
- **MEDIUM:** as últimas `minSamples` coletas ≥ `minUsedRatio`.
- **HIGH:** uso ≥ `highUsedRatio`, ou acima do limiar com projeção de encher em menos de `highIfFullWithinMs`.
- **Histerese:** com achado aberto, ele só resolve abaixo de `resolveBelowRatio`.
- **Projeção:** a mesma conta da DB-005 sobre `db_tablespace_used_bytes`, entre a primeira e a última amostra da janela, com pelo menos `minCoverageMs` entre elas. Máximo estimado = usados ÷ uso; o texto diz em quanto tempo enche. Sem cobertura ou sem crescimento, o texto diz isso.

**TEMP e UNDO ficam fora.**
- **UNDO:** o Oracle mantém o undo não expirado até a retenção (autotuned). Uso perto de 100% é o comportamento normal e não impede transações. O problema real é outro sinal (ORA-01555, ORA-30036 em `V$UNDOSTAT`), que precisaria de métrica e regra próprias.
- **TEMP:** o espaço é reaproveitado entre ordenações e hash joins, e o uso alto passa sozinho. A falta de TEMP aparece como ORA-01652 em uma consulta, outro sinal.

Para separar sem adivinhar pelo nome, a regra só avalia séries com o rótulo `contents="permanent"`. O coletor envia o rótulo desde c1c2ad9 e filtra `CONTENTS = 'PERMANENT'` antes do top 20 (T-108). Sem esse rótulo → `insufficient_data`, dizendo que o agente ainda não separa TEMP e UNDO.

Tablespace cuja última coleta é mais velha que `maxRecentAgeMs` não é avaliada: saiu do top 20 por contêiner (T-99) ou não foi coletada. Sem nenhuma avaliável → `insufficient_data`.

| Parâmetro | Padrão | Provisório | Fonte |
|---|---|---|---|
| `windowMs` | 6 h | não | node-mixin do Prometheus: projeção sobre 6 h |
| `minUsedRatio` | 0,85 | não | limiar de aviso padrão do próprio Oracle para tablespace (Oracle Database Administrator's Guide, "Managing Tablespace Alerts"); o template Oracle do Zabbix usa 80% |
| `highUsedRatio` | 0,97 | não | limiar crítico padrão do Oracle (mesma fonte); o Zabbix usa 90% |
| `resolveBelowRatio` | 0,80 | **sim** | convenção nossa (histerese de 5 pontos, como a DB-004) |
| `minSamples` | 2 | **sim** | convenção nossa (uma leitura isolada não abre) |
| `maxRecentAgeMs` | 30 min | **sim** | convenção nossa (ciclo lento do agente) |
| `minCoverageMs` | 3 h | **sim** | igual à DB-005 |
| `highIfFullWithinMs` | 24 h | não | node-mixin do Prometheus: projeção de encher em 24 h |

As severidades são provisórias. Bordas: exatamente 85% nas 2 últimas coletas dispara e uma coleta só não dispara. Com achado aberto, 82% mantém e 79% resolve; sem achado aberto, 82% não abre.

### DB-013 — Banco sem backup recente (v3) · dimensão: saúde operacional

**SQL Server** (T-131). Lê as datas do histórico que o próprio SQL Server grava em `msdb.dbo.backupset`, dos últimos 35 dias. Um achado por banco, com o pior caso:
- **HIGH:** nenhum backup completo ou diferencial no histórico (depois de `maxLossMs` da criação do banco), ou o último tem `highAgeMs` ou mais.
- **MEDIUM:** sem backup de nenhum tipo (dados ou log) há `maxLossMs`; ou modelo de recuperação FULL/BULK_LOGGED sem backup do log há `maxLogAgeMs`.

A conta é uma só (`backupState`, em `packages/contracts/src/backup.ts`), usada pela regra e pela tela.

**O que ela não vê:** cópia que não passa pelo SQL Server (da máquina virtual, por exemplo); se o arquivo ainda existe; se a restauração funciona. O texto do achado diz isso. **Fora da conta:** bancos de sistema, somente leitura, snapshots, em standby e em Always On, porque cada réplica só registra as cópias feitas nela.

**Permissão:** `SELECT` em `msdb.dbo.backupset`, no script de permissões desde T-131. Sem ela o coletor `sqlserver.backups` fica desligado com o código `BACKUP_HISTORY_DENIED` (não é falha de coleta, não abre DB-010) e a regra responde `insufficient_data`.

**PostgreSQL e Oracle** (T-135). Avalia as rotinas de backup por script cadastradas no agente (`advisor-agent backup setup`), uma por achado:
- **MEDIUM:** a última execução devolveu erro; ou a rotina passou do intervalo esperado dela mais `slackMs` sem terminar com sucesso; ou nunca deu sinal desde o cadastro, passado esse prazo (pode ser só a linha do cron que não foi trocada).
- **HIGH:** `highAgeMs` ou mais sem sucesso. Rotina semanal ou mensal só conta depois do prazo dela.

O intervalo esperado sai do horário do cron: é a maior espera normal entre duas execuções. Backup só em dias úteis tem 72 h, por causa do fim de semana; nesse caso, uma falha de cron na terça só aparece depois de 74 h (a falha do script aparece na hora). Sem rotina cadastrada, a regra responde `insufficient_data` e o coletor fica desligado com `BACKUP_NOT_CONFIGURED`. **O que ela não vê:** tamanho e conteúdo do arquivo, script que falha e devolve 0, e se a restauração funciona.

**Oracle com RMAN** (T-173). Lê o histórico do próprio banco, dos últimos 35 dias, e tira o prazo do ritmo observado:
- **HIGH:** nenhum backup completo ou incremental no histórico, ou o último tem `highAgeMs` ou mais (ou o ritmo dele mais `slackMs`, se for maior).
- **MEDIUM:** passou do ritmo observado mais `slackMs` (sem ritmo, `maxLossMs`); o último backup terminou com erro; ou, em ARCHIVELOG, o log está sem backup há `logCycles` vezes o ritmo dele, entre `slackMs` e `maxLogAgeMs`.

Não conclui nada quando o RMAN está vazio e há banco de reserva, porque a cópia pode ser feita nele. RMAN vazio com backup por script funcionando também não é problema. O histórico fica no control file por [`CONTROL_FILE_RECORD_KEEP_TIME`](https://docs.oracle.com/en/database/oracle/oracle-database/19/refrn/CONTROL_FILE_RECORD_KEEP_TIME.html) (padrão de 7 dias): "nenhum backup" só vale para esse período. **O que ela não vê:** backup só de uma PDB (P-75), cópia fora do RMAN e se a restauração funciona.

| Parâmetro | Padrão | Provisório | Fonte |
|---|---|---|---|
| `logCycles` | 3 | **sim** | a mesma proporção da DB-017 |
| `highAgeMs` | 7 dias | não | [sp_Blitz](https://github.com/BrentOzarULTD/SQL-Server-First-Responder-Kit) e [Straight Path](https://straightpathsql.com/check/recovery-point-objective/): backup completo na última semana |
| `maxLossMs` | 26 h | **sim** | convenção nossa: rotina diária, com 2 h de folga |
| `maxLogAgeMs` | 24 h | **sim** | convenção nossa. O mercado vai de 1 h (Straight Path) a 7 dias (sp_Blitz); a [Microsoft](https://learn.microsoft.com/en-us/sql/relational-databases/policy-based-management/outdated-backup) não fixa idade |
| `slackMs` | 2 h | **sim** | convenção nossa: a mesma folga da rotina diária do SQL Server |
| `maxRecentAgeMs` | 30 min | **sim** | convenção nossa (ciclo lento do agente) |

### DB-014 — Disco enchendo (v1) · dimensão: capacidade · escopo: servidor

Por ponto de montagem do servidor do agente (`host_filesystem_*`, T-148). Três sinais; vale o mais grave:
1. **Pouco espaço agora**, por `minDurationMs` até a última coleta. A fração **e** o tamanho livres precisam estar abaixo do limite, para não alarmar em disco gigante: MEDIUM, HIGH ou CRITICAL.
2. **Enche em 24 h** no ritmo das últimas 6 h: HIGH.
3. **Enche em 7 dias** na tendência diária: MEDIUM.

**Ritmo resistente a degrau.** É o menor entre a mediana dos trechos (de 1 h no sinal 2; de um dia, pelo menor espaço livre do dia, no sinal 3) e o saldo do período. Uma restauração grande não mexe na mediana; a limpeza que devolve o espaço zera o saldo.

**Só com histórico suficiente.** Sinal 2: coleta em todas as horas das últimas 6 h. Ele também não vale enquanto o espaço livre está dentro do vaivém dos dias anteriores (cópia noturna que é apagada). Sem 3 dias anteriores para conhecer esse vaivém, exige menos de 20% livres. Sinal 3: 7 dias cobertos, para passar por um ciclo semanal inteiro; dia com menos de 18 h medidas não conta. Mudou o tamanho do disco: só vale o que foi medido depois.

| Parâmetro | Padrão | Provisório | Fonte |
|---|---|---|---|
| `lowFreeRatio` / `lowFreeBytes` | 20% / 10 GiB | não | Zabbix, modelo Linux (`PUSED.MAX.WARN` 80; `FREE.MIN.WARN` 10G na 5.0) |
| `highFreeRatio` / `highFreeBytes` | 10% / 5 GiB | não | Zabbix (`PUSED.MAX.CRIT` 90; `FREE.MIN.CRIT` 5G na 5.0); Datadog usa 10% no guia |
| `criticalFreeRatio` / `criticalFreeBytes` | 5% / 1.000 MiB | não | Microsoft SCOM, disco sem sistema: estado de erro, com os dois valores juntos |
| `minDurationMs` | 5 min | não | Zabbix (`min(…,5m)`) |
| `forecastSpanMs` / `highIfFullWithinMs` / `forecastMaxFreeRatio` | 6 h / 24 h / 40% | não | node-mixin do Prometheus (`NodeFilesystemSpaceFillingUp`) |
| `forecastNoHistoryFreeRatio` | 20% | **sim** | valor do node-mixin (crítico), usado aqui para outro fim |
| `mediumIfFullWithinMs` | 7 dias | **sim** | convenção nossa: "merece ação nesta semana" (§4a). O Datadog cita uma semana como exemplo |
| `belowUsualRatio` | 0,9 | **sim** | convenção nossa |
| `resolveMargin` | 1,1 | **sim** | convenção nossa: aberto, só fecha com 10% de folga; depois, 1 h normal (`resolveAfter`) |
| `maxGapMs` / `maxRecentAgeMs` | 5 min / 30 min | **sim** | convenção nossa |

Bordas: exatamente 20% ou 10 GiB livres não dispara. `/boot` fica de fora: cheio, impede atualizar o kernel, não para o banco. Disco com problema aberto que parou de ser lido não fecha. Pasta de rede montada em dois servidores aparece nos dois. **O que ela não vê:** inodes esgotados (o agente não coleta) e, nos primeiros 7 dias, o sinal 3.

### DB-015 — Servidor sem folga (v1) · dimensão: capacidade · escopo: servidor

Dois assuntos, os dois **MEDIUM** (T-148). Cada um exige dois sinais juntos por 15 min até a última coleta, porque um só é comum em servidor de banco saudável:
- `memoria`: memória ocupada ≥ 90% **e** swap em uso ≥ 50%;
- `cpu`: CPU ≥ 90% **e** carga por CPU ≥ 2.

| Parâmetro | Padrão | Provisório | Fonte |
|---|---|---|---|
| `memoryUsedRatio` | 90% | não | node-mixin (`NodeMemoryHighUtilization`, 15 min) e Zabbix (`MEMORY.UTIL.MAX`) |
| `swapUsedRatio` | 50% | não | Zabbix (`SWAP.PFREE.MIN.WARN` 50) |
| `cpuUsedRatio` | 90% | não | node-mixin (`NodeCPUHighUsage`, 15 min) e Zabbix (`CPU.UTIL.CRIT`) |
| `loadPerCpu` | 2 | não | node-mixin (`NodeSystemSaturation`, 15 min) |
| `minDurationMs` | 15 min | não | node-mixin |
| `maxGapMs` / `maxRecentAgeMs` | 5 min / 15 min | **sim** | convenção nossa |

Exigir os dois juntos é escolha nossa, mais conservadora que as fontes. Servidor **sem swap** não abre por memória. Fecha depois de 30 min normais.

### Regras do servidor: um problema por servidor (T-148)

As regras com `scope: 'host'` falam da máquina do agente, que pode ter vários bancos. Rodam só na avaliação do **primeiro banco cadastrado** (e não removido) do agente, que "responde pelo servidor" e guarda o achado. Nos outros, a regra devolve `not_applicable`.
- A API devolve `server` (agente e nome) nesses achados. Telas e avisos citam o servidor, não o banco.
- O achado aparece no filtro e no laudo de **qualquer** banco do servidor e na página do servidor. Nas contagens entra uma vez só, sem marcar um banco como doente.
- Se o banco que responde for removido, o seguinte assume: o problema reabre nele, com um aviso novo.
- **Servidor sem nenhum banco cadastrado não é avaliado** (P-56).
- Falha ao ler as métricas do servidor não derruba a avaliação do banco.
- O servidor é o do agente. Banco lido à distância fica em outra máquina, que estas regras não veem.

### DB-016 — Banco fora do ar dentro da instância (v1) · dimensão: disponibilidade

Só SQL Server (T-149). A instância responde, então a DB-001 não vê nada, mas um banco dela não abre. Lê `db_database_state` (o código de `sys.databases.state`, a cada coleta rápida). Um achado por banco:

| Estado | O que é | Resultado |
|---|---|---|
| SUSPECT (4), RECOVERY_PENDING (3), EMERGENCY (5) | arquivos possivelmente danificados; falta arquivo ou recurso; modo de emergência ligado por um administrador | **HIGH** em `minSamples` coletas seguidas |
| RECOVERING (2) | passageiro: o banco está abrindo | **MEDIUM** só depois de `recoveringMs` |
| RESTORING (1) | restauração em andamento ou esquecida, **ou** a cópia de um espelho, log shipping ou réplica | **LOW** só depois de `restoringMs`; o texto diz que pode ser normal |
| OFFLINE (6) | alguém desligou de propósito | não abre; se havia achado, fecha. Só aparece no painel |

**Fecha por evidência:** banco ONLINE, colocado OFFLINE, ou ausente da lista em `minSamples` coletas que deram certo, 5 min depois da última detecção. Coleta parada dá `insufficient_data` e nunca fecha. Com o achado aberto, trocar de um estado ruim para outro (de SUSPECT para RESTORING no conserto) não fecha.

**O que ela não vê:** a Microsoft só mostra a linha de um banco OFFLINE a quem tem `ALTER ANY DATABASE` ou `CREATE DATABASE` ([sys.databases](https://learn.microsoft.com/en-us/sql/relational-databases/system-catalog-views/sys-databases-transact-sql)), que o agente não pede (P-60). Para o agente, um banco desligado some da lista, igual a um removido: a regra fecha com esse motivo e o painel mostra "Saiu da lista". Réplica secundária de Always On sem leitura aparece como ONLINE.

| Parâmetro | Padrão | Provisório | Fonte |
|---|---|---|---|
| `minSamples` | 2 | **sim** | convenção nossa: uma leitura isolada não abre (§4a) |
| `recoveringMs` | 15 min | **sim** | convenção nossa. A [Microsoft](https://learn.microsoft.com/en-us/sql/relational-databases/databases/database-states) só diz que o estado é passageiro |
| `restoringMs` | 60 min | **sim** | convenção nossa (P-61). O [template do Zabbix](https://github.com/zabbix/zabbix/tree/master/templates/db/mssql_odbc) não alarma RESTORING |
| `maxRecentAgeMs` | 15 min ou 3 intervalos | **sim** | convenção nossa |
| `windowMs` | 3 h | não | cobre 3 coletas no maior intervalo permitido (1 h) |

Severidade HIGH: a do template MSSQL do Zabbix (estado > 1). Lá, RECOVERING também é High; aqui fica em MEDIUM, por ser passageiro. É provisória.

### DB-017 — Banco de reserva defasado (v1) · dimensão: disponibilidade

Só Oracle (T-174). Um achado por banco de reserva. A defasagem é a idade dos dados mais novos já aplicados nele.

O limite é `cycles` vezes o ritmo observado de chegada dos logs, nunca menos que `minLagMs` nem mais que `maxLagMs`, somado ao atraso combinado na configuração (`DELAY`). Exemplos: logs a cada 20 min dão 1 h; aplicação em tempo real dá 45 min.
- **MEDIUM:** defasagem no limite ou acima, em `minSamples` coletas seguidas.
- **HIGH:** `highFactor` vezes o limite.

Fecha quando a defasagem volta para baixo do limite. **Sem banco de reserva, nunca há problema.** Com um que não pôde ser medido, a resposta é `insufficient_data`. O que dá para ler em cada cenário está em [agent/README.md](../agent/README.md). Cópia levada por script próprio não é vista (P-72).

| Parâmetro | Padrão | Provisório | Fonte |
|---|---|---|---|
| `cycles` | 3 | **sim** | log shipping da Microsoft: o alerta deve ser de [pelo menos três vezes a frequência](https://learn.microsoft.com/en-us/sql/relational-databases/errors-events/mssqlserver-14421-database-engine-error) da cópia |
| `minLagMs` | 45 min | **sim** | exemplo da [própria Microsoft](https://learn.microsoft.com/en-us/sql/relational-databases/system-stored-procedures/sp-add-log-shipping-secondary-database-transact-sql) |
| `maxLagMs` | 24 h | **sim** | convenção nossa |
| `highFactor` | 2 | **sim** | convenção nossa |
| `minSamples` | 2 | **sim** | convenção nossa (§4a) |

O broker do Data Guard avisa por padrão com 30 s (`ApplyLagThreshold`). Não foi usado: supõe aplicação em tempo real e avisaria a cada ciclo de quem envia por arquivo.

### DB-018 — Rotina agendada com falha ou atrasada (v1) · dimensão: saúde operacional

Só Oracle (T-174): Scheduler e DBMS_JOB, que desde a 19c [cria uma rotina do Scheduler](https://docs.oracle.com/en/database/oracle/oracle-database/19/admin/support-for-DBMS_JOB.html). Um achado por rotina:
- **HIGH:** o próprio banco parou a rotina depois de falhas; ou o atraso chegou a `veryLateMs` (ou a um ciclo inteiro, se for maior).
- **MEDIUM:** a última execução falhou; ou o atraso passou de `lateShare` do intervalo dela, entre `minLateMs` e `maxLateMs`.

Rotina que roda com intervalo menor que `frequentMs` só abre por falha em duas coletas seguidas, porque costuma se resolver na execução seguinte. **Desativada é neutra** e fecha o achado. Execução interrompida por alguém não conta como falha. O modelo é o dos monitores de cron: [período mais tolerância](https://healthchecks.io/docs/configuring_checks/).

| Parâmetro | Padrão | Provisório | Fonte |
|---|---|---|---|
| `lateShare` | 50% | **sim** | convenção nossa |
| `minLateMs` / `maxLateMs` | 15 min / 2 h | **sim** | convenção nossa; 2 h é a folga da DB-013 |
| `veryLateMs` | 24 h | **sim** | convenção nossa |
| `frequentMs` | 1 h | **sim** | convenção nossa |

**O que ela não vê:** rotina do SYS (P-75), a mensagem de erro, o comando e as que passam das 20 primeiras de cada contêiner (as de problema vêm antes).

## 4. Achados persistidos e ciclo de vida (E11-11)

Tabelas `findings` e `finding_evidences` (migration 0005, [DATABASE_MODEL.md](DATABASE_MODEL.md) §4). O planejamento é puro (`planLifecycle` em `src/lifecycle.ts`); a gravação fica em `src/store.ts`.

| Situação na avaliação | Efeito |
|---|---|
| Regra dispara e não há achado não resolvido com a mesma `dedupKey` | achado novo, status **NEW**, evidências `detected` |
| Regra dispara de novo numa janela posterior | `last_seen_at` e `occurrences` atualizados; **NEW → OPEN**; ACKNOWLEDGED e SUPPRESSED ficam; severidade só sobe (com evidências `escalated`) |
| Regra dispara por outro assunto e mediu este como normal (`cleared`) | só este achado → **RESOLVED** |
| Regra roda com dados e devolve `ok` | achados não resolvidos daquela regra no banco → **RESOLVED**, com evidência `resolved` (motivo objetivo da regra e janela) |
| `insufficient_data` ou `not_applicable` | nada muda: sem dados não há resolução |
| Mesma janela avaliada de novo (retry do job) | nada muda |

Status manual (API, permissão `findings.update`): ACKNOWLEDGED, SUPPRESSED e de volta a OPEN, com auditoria `finding.status_changed`. RESOLVED nunca é manual: se o problema voltar depois de resolvido, abre-se um achado novo.

### 4a. Padrão comum das regras (T-126)

Vale para toda regra, atual e nova. As fontes estão na [pesquisa](pesquisas/limiares-e-ciclo-de-vida.md) (A.0 e adendo 2).

| Etapa | Padrão |
|---|---|
| **Abrir** | só com problema sustentado: 1 min para banco fora do ar, 5 min no ciclo rápido, 2 coletas seguidas ou mais no ciclo lento. Uma leitura isolada não abre. Exceção: a DB-005 compara as pontas de uma janela de 6 h, e os contadores (DB-003, DB-008) já somam a janela |
| **Fechar** | sozinho, só com medida normal e sustentada. Regra que procura um trecho na janela (DB-001 a DB-004 e DB-006) segura até o trecho sair dela. Regra que olha as últimas coletas declara `resolveAfter`: 5 min (DB-010, DB-016), 15 min, no mínimo 3 coletas do ciclo lento (DB-005, DB-007, DB-008, DB-009, DB-012), 30 min (DB-015) ou 1 h (DB-014) |
| **Um por problema** | cada banco, tabela, consulta, coletor ou tablespace abre e fecha por conta própria |
| **Sem dado** | nunca vira "tudo certo": não abre nem fecha |
| **Linha de base** | onde "alto" depende do cliente, o limite sobe com o habitual daquele horário, com teto |

| Severidade | Quando usar |
|---|---|
| CRITICAL | o banco parou ou vai recusar conexão agora |
| HIGH | usuários já sentem, ou falta menos de 1 dia para parar |
| MEDIUM | degradação que merece ação nesta semana |
| LOW | melhoria; ninguém está parado |
| INFO | bom saber |

Um assunto que não foi medido (consulta que saiu do top 20, por exemplo) só fecha quando a regra inteira devolve `ok`.

## 5. Avaliação no worker (T-80)

```text
agendador (a cada DIAGNOSTICS_INTERVAL_MS) → instances_due_for_evaluation() → job por banco (id = banco + janela)
  → DiagnosticsEvaluator: banco e coletores esperados (último heartbeat) sob RLS
  → coletores esperados: intervalo efetivo por ciclo (rápido/lento), carência e buffer do agente (T-110)
  → MetricsQueryService.rawSeries (cada métrica pela maior janela entre as regras que a usam)
  → banco que responde pelo servidor: hostRawSeries (6,5 h) + hostSampledSeries (uma por hora, 9 dias, cache por hora) (T-148)
  → linha de base das regras que a declaram (janelas comparáveis, cache por hora; §5a)
  → advisory lock do banco → achados não resolvidos → evaluate(DEFAULT_RULE_SET, openFindings, baselines) → planLifecycle → findings/finding_evidences
```

Variáveis do worker: `VICTORIAMETRICS_URL` (obrigatória para ligar), `DIAGNOSTICS_INTERVAL_MS` (60 s, provisório), `DIAGNOSTICS_INGEST_LAG_MS` (30 s, provisório), `DIAGNOSTICS_CONCURRENCY` (4). Teste de ponta a ponta com PostgreSQL real em `packages/diagnostics/src/evaluator.int.test.ts`; no ambiente completo, o passo de diagnósticos do `vm-test.sh`.

Resumo mensal (T-167): `MONTHLY_SUMMARY_INTERVAL_MS` (1 h) é o intervalo entre as rodadas que guardam os dias encerrados e fecham o mês; código em `packages/diagnostics/src/monthly/`.

## 5a. Linha de base histórica (E11-12, T-105)

Para separar "está alto" de "está alto **para este banco, neste horário**", as regras de performance e capacidade com limiar provisório comparam o valor de agora com o **nível habitual da instância**. O limiar fixo continua valendo como **piso de segurança**.

**Janelas comparáveis.** A hora comparável é a hora cheia do relógio que contém o fim da avaliação; uma avaliação às 14:37 usa a hora 14:00–15:00. Cada janela comparável termina no fim dessa hora, deslocada para trás:
- **semanal:** mesmo dia da semana, de 1 a 4 semanas atrás. As 4 semanas cabem na retenção padrão de 30 dias (`VM_RETENTION`); janela fora da retenção só volta vazia;
- **diária:** mesma hora, de 1 a 6 dias atrás. O dia 7 já é a semana 1.

A regra roda o próprio cálculo (`baseline.summarize`) em cada janela comparável e obtém um nível por assunto (a instância, um banco, uma consulta). O nível habitual é a **mediana** entre as janelas, que resiste a uma semana atípica:
- com pelo menos 2 janelas semanais com dado, vale a mediana delas (`weekly`, mesma hora e dia da semana);
- senão, com pelo menos 3 janelas diárias, vale a mediana delas (`daily`);
- senão, **não há linha de base**. A regra usa só o limiar fixo, e a evidência diz quantas janelas havia. Nada é estimado ou preenchido.

| Configuração (`BASELINE_SETTINGS`) | Padrão | Provisório |
|---|---|---|
| hora comparável (`slotMs`) | 1 h | **sim** |
| semanas para trás (`weeks`) | 4 | **sim** (limitado pela retenção de 30 dias) |
| dias para trás (`days`) | 6 | **sim** |
| mínimo de janelas semanais (`minWeeklyWindows`) | 2 | **sim** |
| mínimo de janelas diárias (`minDailyWindows`) | 3 | **sim** |

**Como cada regra usa a linha de base.** Toda regra que usa baseline mostra na última evidência (`kind: threshold`) se havia linha de base, de onde veio (semanal ou diária, quantas janelas), o nível habitual, o limiar fixo e o limiar efetivo.

| Regra | Nível habitual por janela | Uso |
|---|---|---|
| DB-005 (v2) | crescimento em bytes de cada banco nas mesmas 6 h | mínimo em bytes = `baselineFactor` × habitual, com o fixo como piso e `maxBaselineRaise` × o fixo como teto; a razão mínima continua fixa |
| DB-006 (v3+) | quantil 95 das tarefas em espera na hora | os dois limiares (MEDIUM e HIGH) = `baselineFactor` × habitual, com piso e teto como na DB-005 |
| DB-007 (v2+) | mediana da duração por execução de cada consulta na hora | compara com a maior entre a mediana da janela e a habitual; com histórico, avalia também consulta recém-chegada ao top 20 |

O teto existe para que um problema crônico não desapareça só porque sempre acontece. Na DB-006, uma instância que costuma ter 20 tarefas esperando ainda abre MEDIUM a partir de 8 (4 × 2).

**Regras que continuam só com limiar fixo**, de propósito:
- DB-001 (indisponível) e DB-010 (falha de coleta) não dependem de nível;
- DB-002 (sessões bloqueadas), DB-003 (deadlocks) e DB-004 (saturação de conexões) usam limiares da pesquisa de mercado (D-18). Bloqueio, deadlock e falta de conexão são problema mesmo quando são habituais, e a baseline esconderia isso;
- DB-008 e DB-009 medem estado (varreduras, estatísticas), não carga do horário. A DB-008 lê as janelas comparáveis só para saber há quantos dias um índice está sem uso.

**Onde é calculada (T-105).** No worker, pelo mesmo export cru da avaliação (`MetricsQueryService.rawSeries`). Para cada duração de janela (1 h: DB-006, DB-007 e DB-008; 6 h: DB-005), o worker faz uma leitura por janela comparável (10) e roda o `summarize` de cada regra. O resultado (números por assunto) fica num **cache em memória por hora** (`MemoryBaselineCache`), então na mesma hora o histórico não é relido: são cerca de 20 leituras por banco por hora, contra 180 da avaliação de cada minuto.

Com intervalo de instância longo, as janelas comparáveis de 1 h podem não ter amostras suficientes (DB-006: 10 intervalos; DB-007: 2 coletas). Nesse caso não há baseline e vale o limiar fixo, com o motivo na evidência.

Se a leitura do histórico falhar, a avaliação segue com o limiar fixo, o motivo vai para a evidência e a hora não é cacheada (a próxima avaliação tenta de novo). Limitação: a baseline absorve um problema que se repete toda semana no mesmo horário. É a redução de falso positivo pedida, e o teto evita que ela esconda o caso grave.

## 6. Pendências (P-29 / D-18)

Os limiares foram decididos em D-18. Ficam em aberto:
- revisar os valores **provisórios** da §3 (convenção nossa) com os dados reais do piloto;
- o denominador da DB-004 no Oracle: hoje `sessions`; `V$RESOURCE_LIMIT` fica para depois (§3, DB-004);
- a versão mínima de engine de cada regra (`minEngineVersion: null`), que depende de P-27.

### Sinais que ainda faltam

As métricas de DB-006 (PostgreSQL), DB-007, DB-008 e DB-009 chegaram com T-98 a T-101. Falta no SQL Server o que depende da decisão sobre permissão de metadados:

| Regra | Falta | Por que as métricas atuais não servem |
|---|---|---|
| DB-008 no SQL Server, índices existentes | uso de cada índice (`sys.dm_db_index_usage_stats`) | depende da permissão de metadados; os índices ausentes sugeridos já entram na regra |
| DB-009 no SQL Server | idade e linhas modificadas desde a última atualização (`sys.dm_db_stats_properties`: `last_updated`, `modification_counter`) | depende da permissão de metadados (`sys.stats`); no PostgreSQL a regra já existe |

