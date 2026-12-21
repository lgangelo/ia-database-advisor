# DIAGNOSTICS — Rule engine e regras DB-xxx

**Status:** E11-01 (rule engine + DB-010) DB-001, DB-002 e DB-004 com código pronto. Só lógica pura e testes unitários: ainda sem persistência de findings, sem migrations, sem endpoints e sem leitura do VictoriaMetrics.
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
       regra.evaluate → ok | insufficient_data | triggered (FindingDraft[])
  → Finding: dedupKey, templates renderizados, evidências com ref E1..En, parâmetros usados
```

- **Função pura:** sem relógio, rede ou banco; a mesma entrada dá a mesma saída (testado).
- **Versionamento:** cada regra tem `version`; `RuleRegistry` guarda várias versões e devolve a maior; o `RuleSet` tem versão própria (`DEFAULT_RULE_SET.version`), que vai no relatório (`ruleSetVersion`, o mesmo campo do job `diagnostics.evaluate`).
- **Dado ausente nunca é violação:** um buraco maior que o permitido entre amostras quebra o trecho contínuo; métrica sem amostras na janela dá `insufficient_data`, não `ok`. Ausência de coleta é assunto da DB-010.
- **Evidências:** todo finding precisa de pelo menos uma (o engine recusa finding sem evidência). Tipos: `series` (pontos que sustentam a conclusão), `absence` (silêncio de coleta), `threshold` (limiar aplicado). No máximo 120 pontos por evidência (início e fim do trecho, `truncated: true`).
- **Deduplicação:** `dedupKey = regra:instância:assunto`, sem tempo. A deduplicação e o lifecycle em si são da E11-11.
- **Health Score:** cada regra declara a dimensão que afeta (§11). O cálculo fica no pacote `intelligence` (E11-13).

## 3. Regras implementadas

Parâmetros marcados **provisório** não estão definidos no documento mestre: valem até o responsável decidir (pendência P-29) e podem ser trocados por chamada (`evaluate(…, { params: { 'DB-010': { … } } })`). O finding registra o valor usado e se ele era o padrão provisório.

### DB-001 — Banco indisponível (v1) · dimensão: disponibilidade

`db_up = 0` contínuo por pelo menos `minDownMs` (da primeira à última amostra em falha). Várias séries de `db_up` no mesmo instante: vale a pior. Um buraco maior que `maxGapMs` quebra o trecho. Vale o trecho mais longo da janela; o finding diz se a instância continuava caída na última coleta ou quando voltou. Severidade **CRITICAL** (provisório). Sem `db_up` na janela → `insufficient_data` (o silêncio é da DB-010).

| Parâmetro | Padrão | Provisório |
|---|---|---|
| `windowMs` | 15 min | sim |
| `minDownMs` | 60 s | sim |
| `maxGapMs` | 2 min | sim |

Borda: exatamente `minDownMs` dispara.

### DB-002 — Sessões bloqueadas (v1) · dimensão: concorrência

Soma `db_blocked_sessions` de todos os bancos em cada instante e procura bloqueio contínuo (soma ≥ `minBlockedSessions`) por pelo menos `minDurationMs`. Vale o trecho mais longo. Severidade **MEDIUM**, ou **HIGH** se o pico do trecho chegar a `highBlockedSessions` (ambas provisórias). Evidências: a soma em cada coleta do trecho, a distribuição por banco no instante do pico e os limiares.

| Parâmetro | Padrão | Provisório |
|---|---|---|
| `windowMs` | 15 min | sim |
| `minBlockedSessions` | 1 | sim |
| `minDurationMs` | 2 min | sim |
| `highBlockedSessions` | 10 | sim |
| `maxGapMs` | 3 min | sim |

Borda: exatamente `minDurationMs` dispara. A soma por instante pressupõe que os bancos da instância são coletados juntos (mesmo `collectedAt`).

### DB-004 — Saturação de conexões (v1) · dimensão: capacidade

Uso = `db_connections_total` ÷ `db_connections_max`, com o limite mais recente informado até o instante de cada amostra (limite informado só depois não vale). Finding quando o uso fica ≥ `saturationRatio` por pelo menos `minDurationMs`. Severidade **HIGH**, ou **CRITICAL** se o pico chegar a `criticalRatio` (ambas provisórias). Evidências: uso em cada coleta do trecho, conexões abertas, limite usado e limiares. Sem uma das duas métricas, ou sem limite conhecido antes das amostras → `insufficient_data`.

| Parâmetro | Padrão | Provisório |
|---|---|---|
| `windowMs` | 15 min | sim |
| `saturationRatio` | 0,90 | sim |
| `criticalRatio` | 0,98 | sim |
| `minDurationMs` | 5 min | sim |
| `maxGapMs` | 3 min | sim |

Borda: exatamente 90% por exatamente 5 min dispara.

### DB-010 — Falha de coleta (v1) · dimensão: saúde operacional

Por coletor (label reservado `collector`):
1. **Silêncio:** coletor esperado (`expectedCollectors`) sem nenhuma amostra, de qualquer métrica, há mais de `intervalo × missedIntervals`. Severidade **HIGH** (provisório).
2. **Falha explícita:** `db_collector_up = 0` em `minConsecutiveFailures` coletas seguidas. Severidade **MEDIUM** (provisório).

| Parâmetro | Padrão | Provisório |
|---|---|---|
| `windowMs` | 15 min | sim |
| `missedIntervals` | 3 | sim |
| `minConsecutiveFailures` | 3 | sim |

Borda: silêncio exatamente igual ao limite não dispara (precisa ser maior). Sem coletores esperados nem séries `db_collector_up` → `insufficient_data`.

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

Limitação conhecida (v1): numa regra com vários assuntos (DB-010, por coletor), um coletor que volta ao normal só tem o achado resolvido quando a regra inteira devolve `ok` para o banco. É conservador: nunca resolve sem evidência, mas pode manter aberto por mais tempo.

## 5. Avaliação no worker (T-80)

```text
agendador (a cada DIAGNOSTICS_INTERVAL_MS) → instances_due_for_evaluation() → job por banco (id = banco + janela)
  → DiagnosticsEvaluator: banco e coletores esperados (último heartbeat) sob RLS
  → MetricsQueryService.rawSeries (todas as métricas do catálogo, maior janela entre as regras)
  → evaluate(DEFAULT_RULE_SET) → advisory lock do banco → planLifecycle → findings/finding_evidences
```

Variáveis do worker: `VICTORIAMETRICS_URL` (obrigatória para ligar), `DIAGNOSTICS_INTERVAL_MS` (60 s, provisório), `DIAGNOSTICS_INGEST_LAG_MS` (30 s, provisório), `DIAGNOSTICS_CONCURRENCY` (4). Teste de ponta a ponta com PostgreSQL real em `packages/diagnostics/src/evaluator.int.test.ts`; no ambiente completo, o passo de diagnósticos do `vm-test.sh`.

## 6. Pendências para o responsável (P-29)

Valores provisórios, severidades e janelas de cada regra (tabelas da §3), e a versão mínima de engine de cada regra (`minEngineVersion: null`, depende de P-27).
