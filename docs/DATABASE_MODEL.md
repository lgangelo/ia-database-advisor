# DATABASE_MODEL — AI Database Advisor

**Status:** Camada 1 implementada (`packages/database/migrations/0001_identity_orgs_audit.sql`) e validada na VM; Camadas 2 e 3 seguem lógicas.
**Banco:** PostgreSQL (dados de negócio, configuração, findings, estados, auditoria). Séries temporais ficam no VictoriaMetrics (§9.3 do documento mestre).

O modelo é entregue em camadas. A **Camada 1** é detalhada (entra na Sprint 1). As demais estão em nível lógico e serão detalhadas no início do respectivo épico.

---

## 1. Convenções

| Regra | Implementação |
|---|---|
| Schema | Tabelas da aplicação no schema `advisor`; `public` só para extensões (T-16). |
| Identificador | `id uuid PRIMARY KEY` gerado na aplicação (UUIDv7). Sem IDs sequenciais expostos. |
| Tenant | `organization_id uuid NOT NULL REFERENCES organizations(id)` em toda tabela de negócio com tenant. Exceções explícitas: `users`, catálogo global (`products`, `plans`, `plan_versions`…), tabelas de identidade. |
| Tempo | `timestamptz`, sempre UTC. `created_at`/`updated_at NOT NULL DEFAULT now()`; `updated_at` mantido pela aplicação. |
| Exclusão | Entidades comerciais e de auditoria nunca são apagadas fisicamente pela aplicação. Onde houver remoção lógica: `deleted_at timestamptz NULL`. |
| Nomes | `snake_case`, tabelas no plural. |
| Enums | `text` + `CHECK` (evita migrations dolorosas de `ENUM` do PostgreSQL). |
| Dinheiro | `amount_cents bigint` + `currency char(3)`. Nunca `float`. |
| Texto sensível | Segredos nunca em claro: hash (tokens) ou criptografia em nível de aplicação (envelope) quando precisar ser recuperável. |
| Integridade | FKs sempre declaradas; `ON DELETE RESTRICT` por padrão. |

### 1.1 Isolamento (defesa em profundidade)

1. **Aplicação**: `TenantGuard` + repositórios que exigem `TenantContext`.
2. **RLS**: toda tabela com `organization_id` recebe:

```sql
ALTER TABLE <t> ENABLE ROW LEVEL SECURITY;
ALTER TABLE <t> FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON <t>
  USING (organization_id = current_setting('app.org_id', true)::uuid)
  WITH CHECK (organization_id = current_setting('app.org_id', true)::uuid);
```

   A API abre uma transação por request (`withTenant`) e define `app.org_id`, `app.user_id` e, no aceite de convite, `app.invitation_token_hash` com `set_config(..., true)` (equivale a `SET LOCAL`). As políticas leem esses valores pelas funções `advisor.current_org_id()`, `advisor.current_user_id()` e `advisor.current_invitation_token_hash()`, que devolvem NULL quando o valor está ausente ou vazio: sem contexto, nenhuma linha (falha fechada).

   **Implementado** em `packages/database/migrations/0001_identity_orgs_audit.sql`, com políticas separadas por operação:

   | Tabela | SELECT | INSERT / UPDATE |
   |---|---|---|
   | organizations | org ativa **ou** membro ativo (`app.user_id`) | só a org ativa |
   | memberships | org ativa **ou** as do próprio usuário | só a org ativa |
   | invitations | org ativa **ou** quem tem o hash do token | org ativa (UPDATE também pelo hash, mas só para registrar o aceite: trigger da migration `0007`) |
   | audit_logs | org ativa | org ativa ou evento global (`organization_id` NULL); sem UPDATE/DELETE |
   | users, sessions, email_verification_tokens, login_failures, login_known_ips | sem RLS (identidade global); acesso restrito ao módulo `auth` | — |
3. **Papéis de banco**: `advisor_migrator` (dono do schema, roda migrations) e `advisor_app` (DML apenas, **sem** `BYPASSRLS`). Operações sistêmicas cross-tenant (ex.: job de expiração de trial) usarão um papel `advisor_system` dedicado, auditado, usado somente pelo worker (**ainda não criado**).
4. **Testes**: `packages/database/src/rls.int.test.ts` prova o RLS como única barreira (consultas diretas como `advisor_app`, sem a aplicação); `apps/api/src/tenant-isolation.int.test.ts` prova, por HTTP, que os 5 papéis da org A recebem 404 em todos os endpoints da org B.

---

### 1.2 Índices (T-133, migration 0014)

- Toda consulta de serviço precisa de um índice que atenda o filtro. `watchPlans` (`@advisor/database/testing`) cobra isso nos testes de integração: entregue `plans.pool` ao serviço e termine com `expect(await plans.unindexed()).toEqual([])`.
- Toda chave estrangeira para tabela que é apagada tem índice completo (não parcial), conferido em `rls.int.test.ts`. Chaves para `users` ficam de fora: usuário nunca é apagado.
- Filtre `organization_id` de forma explícita, além do RLS.
- Evite subconsulta por linha e `max()` com filtro sobre o histórico: monte a lista uma vez, ou leia o mais recente pelo índice.
- Índice custa em toda gravação: só entra com plano medido, e o que virou cópia de outro sai.

## 2. Camada 1 — Identidade, organizações, auditoria (Sprint 1)

```sql
-- Identidade (global, sem tenant)
CREATE TABLE users (
  id                 uuid PRIMARY KEY,
  email              citext NOT NULL UNIQUE,
  name               text   NOT NULL,
  password_hash      text   NOT NULL,              -- argon2id
  email_verified_at  timestamptz NULL,
  status             text   NOT NULL DEFAULT 'active' CHECK (status IN ('active','locked','disabled')),
  failed_login_count int    NOT NULL DEFAULT 0,
  locked_until       timestamptz NULL,
  last_login_at      timestamptz NULL,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE sessions (                            -- uma linha por dispositivo/login
  id                 uuid PRIMARY KEY,
  user_id            uuid NOT NULL REFERENCES users(id),
  refresh_token_hash text NOT NULL UNIQUE,          -- sha-256 do token opaco
  family_id          uuid NOT NULL,                 -- detecção de reuso (rotação)
  user_agent         text NULL,
  ip                 inet NULL,
  expires_at         timestamptz NOT NULL,
  revoked_at         timestamptz NULL,
  revoked_reason     text NULL,
  created_at         timestamptz NOT NULL DEFAULT now(),
  last_used_at       timestamptz NULL
);
CREATE INDEX ON sessions (user_id) WHERE revoked_at IS NULL;

CREATE TABLE email_verification_tokens (
  id          uuid PRIMARY KEY,
  user_id     uuid NOT NULL REFERENCES users(id),
  token_hash  text NOT NULL UNIQUE,
  expires_at  timestamptz NOT NULL,
  used_at     timestamptz NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);
-- password_reset_tokens: mesma forma — implementada na migration 0002 (E01-21)

-- Tenant
CREATE TABLE organizations (
  id          uuid PRIMARY KEY,
  name        text NOT NULL,
  slug        citext NOT NULL UNIQUE,
  status      text NOT NULL DEFAULT 'active' CHECK (status IN ('active','suspended','closed')),
  created_by  uuid NOT NULL REFERENCES users(id),
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  -- Encerramento (migration 0003, E01-23, D-12); obrigatórios quando status = 'closed'
  closed_at   timestamptz NULL,
  closed_by   uuid NULL REFERENCES users(id),
  purge_after timestamptz NULL
);
-- Expurgo: advisor.purge_closed_organizations(limit) — SECURITY DEFINER, chamada pelo worker a cada
-- hora. Apaga audit_logs, invitations, memberships e a organização quando status = 'closed' e
-- purge_after <= now(). As políticas de DELETE (TO advisor_migrator) repetem essa condição, então
-- nem a própria função apaga dado de organização ativa. Tabela nova com organization_id precisa de
-- política de expurgo e de entrar na função (um teste de integração confere).
-- RLS em organizations: USING (id = current_setting('app.org_id', true)::uuid)
-- A listagem "minhas organizações" é feita via memberships (papel advisor_app com política por user).

CREATE TABLE memberships (
  id               uuid PRIMARY KEY,
  organization_id  uuid NOT NULL REFERENCES organizations(id),
  user_id          uuid NOT NULL REFERENCES users(id),
  role             text NOT NULL CHECK (role IN ('owner','admin','member','viewer','billing')),
  status           text NOT NULL DEFAULT 'active' CHECK (status IN ('active','removed')),
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, user_id)
);
-- Invariante (aplicação + teste): toda organização ativa tem >= 1 owner ativo.

CREATE TABLE invitations (
  id               uuid PRIMARY KEY,
  organization_id  uuid NOT NULL REFERENCES organizations(id),
  email            citext NOT NULL,
  role             text NOT NULL CHECK (role IN ('admin','member','viewer','billing')),
  token_hash       text NOT NULL UNIQUE,
  invited_by       uuid NOT NULL REFERENCES users(id),
  expires_at       timestamptz NOT NULL,
  accepted_at      timestamptz NULL,
  revoked_at       timestamptz NULL,
  created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX ON invitations (organization_id, email) WHERE accepted_at IS NULL AND revoked_at IS NULL;

-- Auditoria (append-only)
CREATE TABLE audit_logs (
  id               uuid PRIMARY KEY,
  organization_id  uuid NULL REFERENCES organizations(id),  -- NULL para eventos de identidade globais
  actor_type       text NOT NULL CHECK (actor_type IN ('user','agent','system','provider')),
  actor_id         uuid NULL,
  action           text NOT NULL,          -- ex.: 'organization.created', 'membership.role_changed'
  target_type      text NULL,
  target_id        uuid NULL,
  request_id       text NULL,
  ip               inet NULL,
  metadata         jsonb NOT NULL DEFAULT '{}',   -- nunca segredos
  occurred_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON audit_logs (organization_id, occurred_at DESC);
-- advisor_app recebe apenas INSERT e SELECT (sem UPDATE/DELETE) nesta tabela.
-- Retenção (12 meses) via particionamento mensal por occurred_at — Épico 13.
```

### 2.1 RBAC inicial

Matriz de permissões em código, versionada e testada (não em banco nesta fase):

| Ação | owner | admin | member | viewer | billing |
|---|:-:|:-:|:-:|:-:|:-:|
| Ver organização / dados operacionais | ✔ | ✔ | ✔ | ✔ | — |
| Gerenciar instâncias e agentes | ✔ | ✔ | ✔ | — | — |
| Alterar status de findings | ✔ | ✔ | ✔ | — | — |
| Criar painéis próprios e ver os compartilhados (E10-08) | ✔ | ✔ | ✔ | ✔ | — |
| Compartilhar painel próprio com a organização (`panels.share`) | ✔ | ✔ | ✔ | — | — |
| Gerir destinos de alerta e janelas de manutenção (`alerts.manage`) | ✔ | ✔ | — | — | — |
| Desligar o texto das consultas e apagar os guardados (`query_text.manage`, D-25) | ✔ | ✔ | — | — | — |
| Convidar / remover membros, mudar papéis | ✔ | ✔¹ | — | — | — |
| Ver / gerir assinatura e faturamento | ✔ | — | — | — | ✔ |
| Transferir propriedade, encerrar organização | ✔ | — | — | — | — |
| Ver auditoria | ✔ | ✔ | — | — | — |

¹ admin não pode promover a owner nem rebaixar/remover owner.
**[APROVAR]** — os papéis exatos são decisão de produto; a estrutura permite alterá-los sem migrar dados.

---

## 3. Camada 2 — Catálogo, billing, payments, entitlements (Épicos 03–07)

**Implementado** na migration `0016_billing.sql` (T-140 a T-146; regras em [BILLING.md](BILLING.md)). A
migration não grava plano, preço nem assinatura.

| Tabela | Módulo dono | Tenant | Pontos-chave |
|---|---|:-:|---|
| plans | billing | — | `code` estável, nunca usado em `if` no código; no máximo um plano de teste (`is_trial`) |
| plan_versions | billing | — | imutável depois de publicada (trigger); uma versão à venda por plano; `trial_days`, `grace_days` (NULL = nunca suspende sozinho), `invoice_lead_days` |
| plan_features / plan_limits | billing | — | por versão; limite NULL = sem limite |
| plan_prices | billing | — | (versão, intervalo, moeda) único, em centavos; valores **[PENDENTE]** (P-03) |
| subscriptions | billing | ✔ | **uma linha por organização, para sempre**; sem linha = piloto; `next_action_at` é a próxima passagem por tempo |
| subscription_history | billing | ✔ | só inserção: evento, de, para, quem causou |
| invoices | billing | ✔ | no máximo uma em aberto por organização; não é documento fiscal (P-16); a aplicação não altera o valor |
| checkout_sessions | billing | ✔ | no máximo uma aberta; chave de idempotência única por organização |
| billing_notices | billing | ✔ | avisos por e-mail, gravados na transação da passagem |
| provider_customers | payments | ✔ | id da organização no provedor |
| billing_events | payments | ✔/— | evento normalizado, único por (provedor, id); é a fila do worker; sem organização = referência desconhecida |
| payments | payments | ✔ | uma linha por pagamento no provedor; nunca dado de cartão |
| entitlement_snapshots | entitlements | ✔ | acesso que vale agora; sem linha = política piloto |

As tabelas com tenant têm RLS (`FORCE`), FK composta com `organization_id` e política de DELETE só para o
expurgo de D-12. O `advisor_app` só lê o catálogo e não tem DELETE em nenhuma delas. As funções
SECURITY DEFINER do worker devolvem só ids.

**Fora por enquanto:** `products`, `coupons` e `subscription_items` (nada usa); `customers` (depende dos
dados fiscais, P-16); `trial_grants` (a linha única da assinatura já garante um teste por organização);
`usage_counters` (E06-03, quando houver limite de consumo).

## 4. Camada 3 — Agentes, instâncias, diagnóstico, IA (Épicos 08–12, lógico)

**Implementado na Sprint 3** (migration `0004_agents_instances_ingestion.sql`; T-32, T-34, T-36):

| Tabela | Colunas principais | Regras |
|---|---|---|
| agents | `id`, `organization_id`, `name`, `os`, `hostname`, `arch`, `os_version`, `agent_version`, `enrolled_at`, `last_heartbeat_at`, `last_heartbeat` (jsonb), `last_seen_ip`, `config_version`, `revoked_at`/`revoked_by`, `created_by` | `UNIQUE (organization_id, id)` para as FKs compostas; nome único (sem caixa) entre não revogados; status derivado, não gravado |
| agent_enrollment_tokens | `token_hash` (único), `expires_at`, `used_at`, `revoked_at` | no máximo um pendente por agente; lido no enroll pelo contexto `app.enrollment_token_hash` |
| agent_credentials | `secret_ciphertext` (bytea, AES-256-GCM), `key_version`, `fingerprint`, `revoked_at` | uma ativa por agente; lida na autenticação pelo contexto `app.agent_id` |
| database_instances | `agent_id`, `name`, `engine`, `environment`, `collection_interval_seconds` (15–3600), `deleted_at`, `first_collection_at`/`last_collection_at` (primeira e última coleta válida, gravadas pela ingestão; 0009) | nome único (sem caixa) por organização entre ativos; **sem credencial do banco** |
| ingestion_batches | PK `(agent_id, batch_id)`, `status` (`received`/`stored`), `samples`, `received_at` | recibo de idempotência; apagado após 7 dias por `purge_expired_ingestion_batches` |

Todas com `organization_id`, RLS (`FORCE`), FK composta `(organization_id, agent_id) → agents(organization_id, id)` nas filhas e política DELETE para o expurgo de organizações encerradas. O `advisor_app` tem só SELECT, INSERT e UPDATE.

**Implementado na Sprint 6** (migration `0005_findings.sql`; T-58, T-59):

| Tabela | Colunas principais | Regras |
|---|---|---|
| findings | `instance_id` (problema do servidor: o banco que responde por ele, T-148), `rule_id`, `rule_version`, `rule_set_version`, `dedup_key`, `subject`, `severity`, `dimension`, `status`, `title`/`summary`/`recommendation` (templates já renderizados), `params` (jsonb, com marca de provisório), `first_seen_at`, `last_seen_at`, `occurrences`, `resolved_at`, `status_changed_at`/`status_changed_by` | no máximo um não resolvido por `(organization_id, dedup_key)` (índice único parcial); `resolved_at` preenchido se e só se `RESOLVED`; FK composta `(organization_id, instance_id) → database_instances` |
| finding_evidences | `finding_id`, `role` (`detected`/`escalated`/`resolved`), `window_start`/`window_end`, `ref` (`E1..`), `kind`, `description`, `metric`, `labels`, `points` (≤ 120), `evidence_values`, `truncated` | append-only para a aplicação (só SELECT e INSERT); gravada na detecção, no agravamento e na resolução |

Ambas com RLS (`FORCE`) e política DELETE para o expurgo. A função `instances_due_for_evaluation()` (SECURITY DEFINER) devolve só os pares `(organization_id, instance_id)` de bancos ativos de agentes instalados e não revogados em organizações ativas, para o agendador do worker; `database_instances` ganhou `UNIQUE (organization_id, id)`.

**Painéis personalizáveis** (migration `0010_panels.sql`; E10-08, T-115):

| Tabela | Colunas principais | Regras |
|---|---|---|
| panels | `owner_user_id`, `name` (1–80), `visibility` (`private`/`organization`), `layout_version`, `layout` (jsonb, objeto de até 64 KB), `revision`, `deleted_at` | RLS (`FORCE`): lê o dono ou, se `organization`, qualquer membro; só o dono insere e altera. Remoção lógica (o `advisor_app` não tem DELETE); políticas próprias para o expurgo da organização |

`advisor.count_panels(org)` (SECURITY DEFINER) devolve só a quantidade de painéis ativos da organização do contexto, para o limite `panels.max`.

**Avisos de problema** (migrations `0012_alerts.sql` e `0013_alert_link_consumed.sql`; E14, T-127, T-128):

| Tabela | Colunas principais | Regras |
|---|---|---|
| alert_destinations | `kind` (`email`/`telegram`/`teams`), `user_id`, `telegram_chat_id` ou `webhook_ciphertext` (cifrado, com `webhook_hash` para não repetir), `link_token_hash` (uso único, com prazo), `min_severity`, `notify_resolved`, `enabled`, `last_error` | RLS (`FORCE`); um e-mail por membro e uma vez cada conversa por organização; remoção física |
| alert_events | `finding_id`, `kind` (`opened`/`escalated`/`resolved`), `severity`, `processed_at`, `held_until` (espera o fim da janela de manutenção) | gravada na transação do achado; apagada 90 dias depois de processada |
| alert_deliveries | `destination_id`, `status` (`pending`/`held`/`sent`/`failed`; `held` espera o resumo do dia seguinte), `announced` (achados anunciados), `message` (jsonb), `attempts`, `next_attempt_at`, `error` | uma mensagem por destino; guardada 90 dias |
| maintenance_windows | `instance_id` ou `agent_id`, `name`, `kind` (`once`/`weekly`), `timezone`, `starts_at`/`ends_at` ou `weekdays`/`start_time`/`end_time` | RLS (`FORCE`); migration `0017_alerts_enterprise.sql` (T-158); apagada com o banco, o servidor ou a organização |
| alert_email_usage | `day`, `user_id`, `sent`, `limit_reached_at` | RLS (`FORCE`); e-mails de alerta por pessoa e dia (T-159); guardada 90 dias |

`organizations_with_due_alerts(segundos)` e `link_telegram_destination(hash, conversa, nome)` são SECURITY DEFINER: a primeira devolve só ids de organizações ativas com algo a enviar; a segunda só liga a conversa a quem apresenta um código válido. `maintenance_until` e `finding_maintenance_until` dizem até quando vale a janela em curso; rodam com as permissões de quem chama, sob RLS.

**Quem causa o bloqueio** (migration `0011_blocking_snapshots.sql`; E10-14, T-123):

| Tabela | Colunas principais | Regras |
|---|---|---|
| blocking_snapshots | `instance_id` (PK), `collected_at`, `sessions` (jsonb, lista de até 32 KB), `received_at` | Uma linha por banco: a foto mais nova substitui a anterior, a mais antiga é ignorada; sem histórico. RLS (`FORCE`) e FK composta `(organization_id, instance_id)`. Apagada na remoção do banco (mesma transação) e no expurgo da organização |

**Resumo mensal** (migration `0018_monthly_summary.sql`; E10-33, E10-34, T-167 a T-170):

| Tabela | Colunas principais | Regras |
|---|---|---|
| monthly_summary_days | (`organization_id`, `instance_id`, `day`) PK, `data` (jsonb), `captured_at` | Leitura de um dia encerrado, só números e nomes de bancos. Descartada pelo worker depois que o mês seguinte fecha |
| monthly_summaries | (`organization_id`, `month`) PK, `version`, `data` (jsonb), `closed_at`, `notified_at` | Retrato do mês. A aplicação insere e só pode alterar `notified_at` |
| monthly_summary_subscribers | (`organization_id`, `user_id`) PK | Quem pediu o e-mail; sem linha = desligado |

As três têm RLS (`FORCE`), política DELETE para o expurgo e saem com a organização por `ON DELETE CASCADE`. `organizations_for_monthly_summary()` (SECURITY DEFINER) devolve ao worker só ids de organizações ativas com banco.

**Texto das consultas** (migration `0020_query_texts.sql`; D-25, T-176, T-179):

| Tabela | Colunas principais | Regras |
|---|---|---|
| query_text_consents | `instance_id` (PK), `consent_id`, `enabled_at`, `disabled_at` | Uma linha por banco que já ligou. O id nasce no servidor do cliente e chega pelo heartbeat; a plataforma só reconhece ou desliga. RLS (`FORCE`) |
| query_texts | `(instance_id, database_name, query_id)` (PK), `sql_text` (até 4.000, já sem valores; `null` = o agente não garantiu a limpeza), `received_at`, `last_seen_at` | RLS (`FORCE`). Apagada ao desligar, ao remover o banco (mesma transação), no expurgo da organização (cascata) e por prazo, com `purge_expired_query_texts(dias, limite)` |

Desenho lógico completo da camada:

| Tabela | Módulo dono | Pontos-chave |
|---|---|---|
| agents | agents | nome, versão reportada, SO, `status`, `last_heartbeat_at`, `revoked_at` |
| agent_enrollment_tokens | agents | hash, expiração curta (15 min por padrão, ≤ 1 h), uso único (`used_at`); reuso revoga a credencial emitida no primeiro uso |
| agent_credentials | agents | hash do segredo / fingerprint do certificado, `rotated_at`, `revoked_at` |
| database_instances | instances | engine, versão detectada, ambiente, `agent_id`, nome amigável. **Sem credenciais do banco do cliente** — ficam apenas no agente (§28) |
| instance_capabilities | instances | (instance_id, capability_key, status: supported/unsupported/permission_denied/unknown, detalhe) |
| collection_jobs / collection_status | agents | por coletor: último sucesso, último erro, lag |
| ingestion_batches | telemetry | `batch_id` UNIQUE por agente, recebido em, nº amostras (TTL 7 dias) |
| rule_definitions | diagnostics | id+versão (DB-001…), engine, capabilities requeridas, thresholds em jsonb |
| findings | diagnostics | `dedup_key` UNIQUE parcial para status abertos, severidade, status, first/last_seen, contagem |
| finding_evidences | diagnostics | snapshot das métricas/consultas (redigidas) que suportam o finding |
| recommendations | diagnostics | texto de template + `requires_dba_approval` |
| finding_feedback | diagnostics | |
| health_score_snapshots | intelligence | score, por dimensão, `coverage`, `weights_version` |
| ai_conversations / ai_messages | ai-advisor | conteúdo redigido; retenção configurável |
| ai_request_logs | ai-advisor | provedor, modelo, prompt_version, tokens, custo, latência, resultado da validação |
| alerts / notification_logs | notifications | |

Este documento será atualizado no início de cada épico com o DDL definitivo da camada correspondente.
