# ARCHITECTURE — AI Database Advisor

**Status:** aprovado (T-01..T-11, ADR-0001..0005). Sprint 1 implementada e validada na VM — ver [ROADMAP.md §5](ROADMAP.md) e [SECURITY.md](SECURITY.md).
**Fonte da verdade do produto:** [PRODUCT.md](PRODUCT.md) (documento mestre v1.0)
**Documentos relacionados:** [DIAGNOSTICS.md](DIAGNOSTICS.md) · [DATABASE_MODEL.md](DATABASE_MODEL.md) · [API_CONTRACTS.md](API_CONTRACTS.md) · [ROADMAP.md](ROADMAP.md) · [DECISIONS.md](DECISIONS.md)

Este documento registra a análise técnica do documento mestre, as inconsistências encontradas, dependências e riscos, a estrutura definitiva proposta do monorepo e a responsabilidade de cada módulo.

Itens marcados **[APROVAR]** são propostas técnicas que precisam de validação antes de virarem regra. Itens marcados **[PENDENTE]** são decisões de negócio que não serão inventadas.

---

## 1. Inconsistências e lacunas técnicas no documento mestre

| # | Onde | Problema | Proposta |
|---|---|---|---|
| I-01 | §9.1 × §9.2 | `Plan` e `UsageRecord` aparecem nas entidades operacionais **e** comerciais. Dois donos para a mesma entidade viola a regra "não duplicar regras de negócio". | `Plan*` pertence ao **catálogo** (módulo `billing/catalog`). `UsageRecord` pertence a **entitlements** (é consumo medido contra limites). Os demais módulos apenas registram uso via porta do entitlements. |
| I-02 | §19 | Prefixo `/api/v1`, mas rotas do agente usam `/agent/v1/*`, e o enrollment claim (`/agents/enrollments/claim`) — chamado pelo agente sem sessão de usuário — está na API de usuário. | Dois namespaces com guards, rate limits e versionamento distintos: `/api/v1/*` (usuário, cookie de sessão) e `/agent/v1/*` (agente, credencial de agente). O claim vira `POST /agent/v1/enroll`. **[APROVAR]** — ver ADR-0004. |
| I-03 | §19.4 × §19.9 | `POST /agents/enrollments` e `POST /onboarding/agent-enrollment` fazem a mesma coisa. | Onboarding **não cria** enrollment: apenas agrega estado (checklist). A UI de onboarding chama o endpoint de agentes. Remover `/onboarding/agent-enrollment` ou torná-lo alias documentado. **[APROVAR]** |
| I-04 | §19.3, §19.5 | Rotas de recursos do tenant (`/instances`, `/findings`) não dizem como a organização ativa é determinada; §9.3 proíbe confiar no `organization_id` do frontend. | Organização ativa explícita no caminho: `/api/v1/orgs/:orgId/instances`. Um `TenantGuard` valida a Membership a cada request e abre a transação com `SET LOCAL app.org_id` (RLS). O `orgId` do caminho é uma *intenção*, nunca autoridade. **[APROVAR]** — ADR-0003. |
| I-05 | §20 | O contrato de telemetria lista `organization_id` como label. Se o agente envia o label, o backend estaria confiando em dado do cliente. | O agente **não envia** `organization_id` nem `instance_id` livres: o backend os deriva da identidade do agente e da instância registrada, e sobrescreve qualquer label reservado. Payload com label reservado → rejeitado. |
| I-06 | §7.2 × §13.1 | §7.2 diz "HTTPS e evolução para mTLS"; §13.1 lista "certificado individual" como requisito. Não há CA no stack, e o Traefik termina TLS. | Fase C inicia com HTTPS + credencial individual do agente (segredo assinado, rotacionável, revogável). mTLS entra como tarefa própria, exigindo decisão sobre CA interna e sobre `passTLSClientCert` / TLS passthrough no Traefik. **[APROVAR]** |
| I-07 | §24 × §6 | "Retenção por plano" e "métricas agregadas por 12 meses" com VictoriaMetrics. A versão open-source tem **uma retenção global por instância** e **não tem downsampling** (downsampling e retention filters são recursos Enterprise). | (a) VM "raw" com retenção = maior retenção detalhada vendida; o backend limita a janela de consulta conforme `retention_days` do entitlement; (b) agregados via recording rules (`vmalert`) gravados numa segunda instância VM de longa retenção; (c) purga sob demanda via `delete_series` no encerramento de contrato. **[APROVAR]** — `vmalert` é componente do ecossistema VictoriaMetrics, não tecnologia nova. |
| I-08 | §9.3 × VM | Isolamento multi-tenant está definido para o PostgreSQL, mas o VM single-node não tem isolamento: todos os tenants na mesma base. | VM **nunca** é exposto ao frontend nem à internet. Toda consulta passa por um `MetricsQueryService` que injeta `{organization_id="<do token>"}` em cada seletor (reescrita de query, não concatenação de string). Testes de isolamento cobrem o VM também. |
| I-09 | §6.2 | Pacotes `billing`, `payments`, `entitlements` existem, mas não há pacotes para **agentes, instâncias, telemetria, auditoria** — que são núcleo do produto. Também não está claro o que vai em `packages/*` vs `apps/api`. | Ver §3: domínio em `packages/<domínio>` (módulos Nest sem HTTP), controllers em `apps/api`, processors em `apps/worker`. Adicionar `agents`, `instances`, `telemetry`, `audit`, `notifications`, `reports` (este, só em fase G). |
| I-10 | §6.2 × §7.3 | Contratos em `packages/contracts` (TS) **e** `agent/pkg/contracts` (Go) → duas definições do mesmo contrato, com drift garantido. | Fonte única: **JSON Schema** em `packages/contracts/schemas/agent/`. Tipos TS gerados (validação com zod/ajv) e structs Go gerados (`go generate`). Fixtures compartilhadas validadas nos dois lados em CI. **[APROVAR]** |
| I-11 | §5.1 × §5.2 | Site de marketing tem páginas de Login e Cadastro, mas "autenticação independente" por app. Dois fluxos de auth = duplicação de regra de segurança. | Login/Cadastro vivem **somente** em `app.dominio`. O marketing linka para lá (com `?plan=` para preservar intenção de compra). **[APROVAR]** |
| I-12 | §11 | "Dimensões sem dados não devem ser consideradas perfeitas", mas a fórmula para dimensão ausente não está definida. "Saúde operacional" não tem métricas definidas. | Proposta: score calculado sobre dimensões cobertas com pesos renormalizados + `coverage` (0–1) exibido; se `coverage < 0.6`, exibir "dados insuficientes" no lugar do número. **[PENDENTE de aprovação de produto]** |
| I-13 | §10.4 | `NEW` × `OPEN` sem distinção definida. | Proposta: `NEW` = criado e ainda não visualizado/triado; `OPEN` = confirmado em reavaliação posterior (persistente). **[APROVAR]** |
| I-14 | §14.2 × §28 | Trial dá "recursos do Professional com limites definidos", mas limites do Professional estão pendentes. | Trial é um `PlanVersion` próprio (`trial-v1`) no catálogo, com limites configuráveis em dados. Nada hard-coded. Valores **[PENDENTE]**. |
| I-15 | §6 | Stack não define: ORM/migrations, gerenciador de pacotes/monorepo, framework de testes, validação de schemas, provedor de hospedagem, CI, registry de imagens. | Ver [DECISIONS.md](DECISIONS.md) §2 — propostas técnicas com justificativa, todas **[APROVAR]**. |
| I-16 | §15.4 | Estado do trial ao terminar: `EXPIRED` ou `CANCELLED`? E `SUSPENDED` vs `PAST_DUE` em trial sem cartão. | `TRIALING → EXPIRED` ao fim sem contratação; `PAST_DUE/SUSPENDED` só existem para assinaturas pagas. Máquina de estados formal no Épico 04. |
| I-17 | §5 × §6.2 | Documentação "aplicação web de documentação" sem tecnologia definida. | **[PENDENTE]** — não bloqueia até a Fase C. |
| I-18 | §8.x | Fontes de deadlock diferem muito por engine (SQL Server: sessão XE `system_health`; PostgreSQL: contador `pg_stat_database.deadlocks`; Oracle: estatística `enqueue deadlocks` em `V$SYSSTAT` + alert log). DB-003 não terá a mesma profundidade nas três. | Registrar no catálogo de capabilities por engine/versão (`deadlock_count`, `deadlock_graph`). A UI mostra o que é suportado. |
| I-19 | §4 / §28 | Não há menção a **LGPD**, residência de dados, DPA com provedor LLM, nem a hospedagem/região. Dados de clientes (texto de SQL redigido) irão para um LLM externo. | **[PENDENTE]** jurídico/negócio. Arquitetura já prevê redaction, opt-in de IA por organização e registro de provedor/modelo. |

---

## 2. Dependências e riscos

### 2.1 Grafo de dependências entre épicos

```text
E01 Fundação ──┬──> E03 Catálogo/Trial ──> E06 Entitlements ──┬──> E07 Checkout
               │            │                    ▲            │
               │            └──> E04 Billing ────┘            │
               │                    ▲                         │
               │       E05 Gateway ─┘ (depende de [PENDENTE] gateway)
               │
               ├──> E09 Agent Gateway + Agente Go ──> E10 Métricas/Dashboard ──> E11 Intelligence ──> E12 AI Advisor
               │            ▲                                                          (depende de [PENDENTE] LLM)
               ├──> E08 Onboarding (depende de E09 e de [PENDENTE] e-mail transacional)
               └──> E02 Site comercial (paralelo; checkout real só após E04–E07)
E13 Segurança/Lançamento: transversal, fecha tudo.
```

Observação: **E06 Entitlements precisa existir em forma mínima antes de E09**, porque limite de instâncias/agentes é verificado já no enrollment. Proposta: entitlements "estático" (plano de desenvolvimento ilimitado em dados) na Sprint 3, real depois.

### 2.2 Riscos

| ID | Risco | Prob. | Impacto | Mitigação |
|---|---|---|---|---|
| R-01 | **Escopo do MVP**: três engines + billing completo + IA é grande demais para uma primeira entrega. | Alta | Alto | Fatias verticais: primeira coleta ponta a ponta com **PostgreSQL** (mais fácil de testar em contêiner), depois SQL Server, depois Oracle. Billing em sandbox em paralelo. |
| R-02 | **Vazamento entre tenants** (PostgreSQL, VictoriaMetrics, Redis, filas, cache de IA). | Média | Crítico | Defesa em profundidade: `TenantGuard` + repositórios que exigem `TenantContext` + RLS PostgreSQL + reescrita de query no VM + chaves Redis prefixadas por org + suíte de testes de isolamento obrigatória em CI desde a Sprint 1. |
| R-03 | **Ambiente local sem Docker e sem Go** (verificado nesta máquina: Node 26 presente; `docker`, `go`, `pnpm` ausentes). | Certa | Alto | Instalar Docker Desktop (ou equivalente com licença adequada) e Go antes da Sprint 1 terminar; testes de integração dependem de PostgreSQL/Redis reais. **Ação do usuário.** |
| R-04 | **VictoriaMetrics OSS** sem retenção por tenant nem downsampling. | Certa | Médio | Ver I-07. |
| R-05 | **Oracle**: driver Go. `godror` exige Oracle Instant Client + cgo (quebra o binário estático e complica a instalação); `go-ora` é Go puro, mas precisa de validação de cobertura (CDB/PDB, autenticação). Ambiente de teste Oracle (imagem Oracle Free) tem termos de licença próprios. | Alta | Alto | Spike técnico dedicado antes do adapter Oracle. Não depender de AWR/ASH. |
| R-06 | **mTLS através do Traefik** e operação de uma CA interna. | Média | Alto | Fase C começa com credencial individual por agente sobre HTTPS; mTLS como entrega separada com ADR. |
| R-07 | **Gateway de pagamento indefinido** (Mercado Pago, Asaas, Stripe têm modelos diferentes para PIX Automático e recorrência). | Certa | Alto | Interface `PaymentProvider` + adapter `fake` para testes. Épico 05 começa com avaliação comparativa. Checkout de produção bloqueado até decisão. |
| R-08 | **Carga de rule engine**: avaliação periódica por instância × 10 regras no worker. | Média | Médio | Jobs agrupados por organização/instância, janelas alinhadas, MetricsQL agregada; testes de carga no E13. |
| R-09 | **Custo e privacidade do LLM**. | Média | Alto | IA desligável por org, redaction obrigatória antes do envio, cota por entitlement, cache de explicação por finding+versão. |
| R-10 | **Sessão cross-subdomain** (app.dominio → api.dominio): cookies, CORS com credenciais, CSRF. | Média | Alto | Cookies `HttpOnly; Secure; SameSite=Lax` no domínio da API, CORS restrito a origens conhecidas, token CSRF (double submit) em métodos mutáveis. ADR-0005. |
| R-11 | **Volume de ingestão**: coleta a cada 15 s × instâncias × séries. | Média | Médio | Controle de cardinalidade no agente e na API, limite de tamanho de lote, compressão gzip, escrita direta no VM (sem passar por fila) com deduplicação nativa do VM. |
| R-12 | **Decisões comerciais pendentes** (preços, limites, tolerância) atrasam E03–E07. | Alta | Médio | Tudo em dados versionados (`PlanVersion`, `PlanLimit`); o código nunca conhece nomes de planos. |
| R-13 | **LGPD / residência de dados** não tratada. | Média | Alto | Levantar com jurídico antes do piloto (E13). |

---

## 3. Estrutura definitiva proposta do monorepo **[APROVAR]**

Mantém a estrutura do documento mestre, com os ajustes de I-09 e I-10.

```text
ai-database-advisor/
├── apps/
│   ├── marketing/            # Next.js — site público (dominio.com.br)
│   ├── app/                  # Next.js — SaaS autenticado (app.dominio.com.br)
│   ├── api/                  # NestJS — HTTP: /api/v1 (usuário), /agent/v1 (agente), /webhooks
│   │   └── src/
│   │       ├── main.ts
│   │       ├── http/          # controllers, guards, filtros de erro, OpenAPI
│   │       └── app.module.ts  # compõe módulos de packages/*
│   └── worker/               # Node.js + BullMQ (NestJS application context, sem HTTP)
│       └── src/
│           ├── main.ts
│           └── processors/    # um processor por fila
│
├── agent/                    # Go — estrutura do §7.3 do documento mestre
│   └── internal/contracts/    # gerado a partir de packages/contracts/schemas (não editar à mão)
│
├── packages/
│   ├── contracts/            # Schemas (zod + JSON Schema) da API, filas e agente; fonte única
│   ├── database/             # cliente PostgreSQL, schema, migrations, TenantContext, RLS, seeds
│   ├── config/               # carregamento/validação de env, configs de lint/tsconfig compartilhadas
│   ├── core/                 # erros de domínio, Result, clock, ids, logger (pino) — sem regra de negócio
│   ├── auth/                 # identidade: usuários, senhas, sessões, verificação de e-mail
│   ├── organizations/        # organizações, memberships, convites, RBAC (políticas)
│   ├── audit/                # AuditLog (append-only) — porta usada por todos
│   ├── instances/            # DatabaseInstance, InstanceCapability
│   ├── agents/               # Agent, AgentCredential, enrollment, heartbeat, config remota
│   ├── telemetry/            # ingestão, validação, cardinalidade, cliente VictoriaMetrics, MetricsQueryService
│   ├── diagnostics/          # rule engine, regras DB-001..DB-010, findings, lifecycle, evidências
│   ├── intelligence/         # correlação, baseline, Health Score
│   ├── ai-advisor/           # porta LLM, preparo de contexto, redaction, validação de resposta
│   ├── billing/              # catálogo (Product/Plan/PlanVersion/...), Customer, Subscription, Invoice, máquina de estados
│   ├── payments/             # PaymentProvider (porta), adapters, Payment/PaymentAttempt, webhooks
│   ├── entitlements/         # cálculo de features/limites, UsageRecord, checagem atômica de consumo
│   ├── onboarding/           # checklist derivado de estado (não é dono de nenhum agregado)
│   ├── notifications/        # canais, templates, histórico (porta de e-mail)
│   ├── monitoring/           # métricas da própria plataforma (HTTP, filas, processo) → VictoriaMetrics
│   └── ui/                   # design system React compartilhado (marketing + app)
│
├── infrastructure/
│   ├── docker/               # compose de desenvolvimento e Dockerfiles
│   ├── traefik/
│   └── monitoring/           # observabilidade da própria plataforma
│
└── docs/
    ├── PRODUCT.md  ARCHITECTURE.md  DATABASE_MODEL.md  API_CONTRACTS.md
    ├── BILLING.md  SECURITY.md  ONBOARDING.md  ROADMAP.md  DECISIONS.md
    └── adr/                  # Architecture Decision Records numerados
```

### 3.1 Regras de dependência entre pacotes (verificadas por lint de fronteiras)

1. `apps/*` dependem de `packages/*`; **nunca** o contrário.
2. `packages/<domínio>` não importa repositórios ou tabelas de outro domínio. Comunicação entre domínios por **serviço público exportado** (porta) ou **evento de domínio**.
3. `payments` não conhece `entitlements`. `billing` não chama gateway diretamente — usa a porta exposta por `payments`. `entitlements` lê estado de `billing` e nunca o altera.
4. `ai-advisor` depende de `diagnostics` (leitura de findings/evidências) e de nenhum adapter de banco de cliente. Não existe caminho de código do `ai-advisor` para o agente.
5. `onboarding` só lê (agentes, instâncias, telemetria); não tem tabelas de estado próprias além do progresso declarado pelo usuário.
6. Nada importa `apps/*`. `ui` não importa domínio.

### 3.2 Por que domínio em `packages/` e não em `apps/api/src/modules`

API e worker precisam da **mesma** regra de negócio (ex.: processamento de webhook roda no worker, consulta de assinatura roda na API). Colocar o domínio em pacotes compartilhados por ambos os apps evita duplicação (regra 8 do §1 do documento mestre) e mantém o monólito modular — é um único deploy lógico com dois processos, não microserviços.

---

## 4. Módulos e responsabilidades

| Módulo | É dono de (escrita) | Expõe | Não faz |
|---|---|---|---|
| **auth** | User, Credential (hash de senha), Session/RefreshToken, EmailVerification, PasswordReset | registro, login, refresh, logout, verificação de e-mail, `AuthenticatedUser` | decidir permissões em organização |
| **organizations** | Organization, Membership, Invitation | criação de org, convites, papéis, `TenantContext`, políticas RBAC (`can(user, action, resource)`) | consultar plano (pergunta ao entitlements) |
| **audit** | AuditLog (append-only) | `audit.record(event)` | regra de negócio |
| **instances** | DatabaseInstance, InstanceCapability | CRUD, capabilities por engine/versão | coletar |
| **agents** | Agent, AgentCredential, EnrollmentToken, AgentHeartbeat, CollectionJob/Status | enrollment, rotação/revogação, config remota, heartbeat | gravar métricas |
| **telemetry** | (VictoriaMetrics) + IngestionBatch (recibo/idempotência) | ingestão validada, `MetricsQueryService` com escopo de tenant | interpretar métricas |
| **diagnostics** | RuleDefinition (versionada), Finding, FindingEvidence, Recommendation, FindingFeedback | avaliação de regras, deduplicação, lifecycle | chamar LLM |
| **intelligence** | HealthScoreSnapshot, Baseline, Correlation | Health Score, correlação | alterar findings de outro jeito que não pela API do diagnostics |
| **ai-advisor** | AIConversation, AIMessage, AIRequestLog (provedor, modelo, prompt version, custo) | explicação de finding, chat contextual | acessar banco do cliente, executar SQL, ver credenciais |
| **billing** | Product, Plan, PlanVersion, PlanFeature, PlanLimit, Coupon, Customer, Subscription, SubscriptionItem, SubscriptionHistory, Invoice, CheckoutSession | catálogo, trial, máquina de estados de assinatura, eventos `subscription.changed` | processar pagamento, decidir acesso a feature |
| **payments** | Payment, PaymentAttempt, BillingEvent (webhook bruto), ProviderCustomerMapping | `PaymentProvider` (createCustomer, createCheckout, getSubscription, cancelSubscription, refundPayment, verifyWebhook), eventos `payment.*` | mudar estado de assinatura diretamente |
| **entitlements** | EntitlementSnapshot (por org), UsageRecord | `check(org, feature)`, `consume(org, limit, n)` atômico, recálculo em `subscription.changed` | conhecer nomes de planos ou gateways |

Estado na Sprint 3: `packages/agents` (enrollment, HMAC, heartbeat, config), `packages/instances` (cadastro mínimo de banco), `packages/telemetry` (ingestão → VictoriaMetrics, limites, idempotência) e `packages/entitlements` (porta com política "piloto" de configuração, T-33) existem; `MetricsQueryService`, snapshots e consumo de cota ainda não. As rotas `/agent/v1` (ADR-0004) ficam em `apps/api/src/agents/`.
| **onboarding** | OnboardingProgress (passos declarativos) | checklist derivado | criar agentes ou instâncias |
| **notifications** | NotificationChannel, NotificationLog | envio por porta (e-mail etc.) | decidir quando alertar (recebe eventos) |

Fluxo comercial (respeitando a separação exigida):

```text
Gateway ──webhook──> payments (valida, persiste BillingEvent, idempotência) ──evento payment.confirmed──>
billing (transição de Subscription + SubscriptionHistory + audit) ──evento subscription.changed──>
entitlements (recalcula snapshot) ──> notifications
```

Na implementação (T-142, T-143, [BILLING.md](BILLING.md)) as setas não são filas: o webhook grava o evento, o worker o aplica, e assinatura, histórico, auditoria, snapshot e aviso ficam na mesma transação.

---

## 5. Visão de runtime

```text
Internet ──> Traefik v3 ──┬──> marketing (Next.js)          [<domínio>, www]
                          ├──> app (Next.js)               [app.<domínio>]
                          └──> api (NestJS) ──> PostgreSQL  [app.<domínio>/api/* — mesma origem, T-23]
                                    │      ├──> Redis (BullMQ, rate limit, idempotência)
                                    │      └──> VictoriaMetrics (somente rede interna)
                                    │
                          worker (NestJS ctx + BullMQ) ──> PostgreSQL / Redis / VictoriaMetrics / LLM / e-mail
Agente Go (rede do cliente) ──HTTPS outbound──> Traefik ──> api /agent/v1
```

- VictoriaMetrics, PostgreSQL e Redis **não** são publicados pelo Traefik.
- Webhooks de pagamento entram por `/webhooks/:provider` (rota pública, autenticidade validada por assinatura do provedor).

## 6. Princípios transversais

- **Tenant context obrigatório**: toda operação de domínio recebe `TenantContext { orgId, userId|agentId, roles }` construído pelo backend. Repositórios de entidades com tenant não aceitam chamada sem ele.
- **RLS como segunda linha**: a aplicação conecta como papel sem `BYPASSRLS`; migrations rodam com papel separado.
- **Erros**: `application/problem+json` (RFC 9457) com `code` estável.
- **Logs**: JSON estruturado (pino), `requestId`, `orgId`, nunca segredos/credenciais/SQL de cliente.
- **Métricas da plataforma**: ver §8. Rótulos nunca carregam `orgId`, `userId` nem ids de URL.
- **Tempo**: UTC em tudo; `timestamptz` no PostgreSQL.
- **IDs**: UUIDv7 (ordenável) como identificador público.
- **Feature flags de capacidade**: métrica não suportada → `null` + motivo, nunca `0`.

---

## 7. Exposição pela Cloudflare Tunnel (D-10)

```text
Agente (cliente) ──HTTPS 443──> Cloudflare (borda) ══túnel cifrado══> cloudflared (VM) ──HTTP──> Traefik ──> api / app / marketing
Navegador        ──HTTPS 443──> Cloudflare (borda) ══túnel cifrado══> cloudflared (VM) ──HTTP──> Traefik
```

- **Criptografia do agente:** o tráfego é cifrado do agente até a Cloudflare (TLS) e da Cloudflare até a VM (túnel). Não há porta de entrada na VM nem no cliente.
- **A Cloudflare termina o TLS** e, portanto, enxerga o conteúdo em trânsito. Isso tem três efeitos:
  1. **Autenticação do agente na camada de aplicação** (ADR-0004: credencial individual + assinatura HMAC de cada request com timestamp e nonce). Ela funciona de ponta a ponta mesmo com o TLS terminado na borda, e a Cloudflare não consegue forjar nem reaproveitar requests.
  2. **mTLS por agente (E09-15)** deixa de ser de ponta a ponta: o certificado do cliente seria validado pela Cloudflare, não pela plataforma. A tarefa fica rebaixada para "avaliar" e a HMAC passa a ser o mecanismo principal.
  3. **LGPD:** a Cloudflare passa a ser suboperadora e deve constar da lista de suboperadores. Como o agente já mascara literais de SQL antes do envio (D-02/ONBOARDING), o que trafega são métricas e textos redigidos. Se algum cliente exigir, dá para acrescentar cifragem do corpo do lote com a chave pública da plataforma (avaliar depois; não entra no MVP).
- **WAF e bot protection da Cloudflare** podem bloquear o agente, que não é um navegador. É preciso uma regra que libere `/agent/v1/*` dos desafios de bot, mantendo rate limit.
- **IP real do cliente:** a API usa o cabeçalho `CF-Connecting-IP` somente quando a requisição vem do `cloudflared`; qualquer outro valor é ignorado (rate limit e auditoria dependem disso).
- **Limites da borda:** corpo de request até 100 MB e timeout de cerca de 100 s no plano gratuito; o lote de telemetria (≤ 1 MiB) e as chamadas do agente ficam bem abaixo.
- **Bancos e filas** (PostgreSQL, Redis, VictoriaMetrics) continuam só na rede interna da VM; o túnel publica apenas os hostnames de marketing, app e API.

---

## 8. Observabilidade da própria plataforma (E01-24)

Métricas **da plataforma** (não dos bancos dos clientes, que chegam pelo agente no E10). Ficam no
mesmo VictoriaMetrics da rede interna, separadas por `job` (`api`, `worker`) e pelo prefixo
`advisor_`.

```text
api ─────┐  a cada 15 s: POST /api/v1/import/prometheus?extra_label=job=api&extra_label=instance=<host>
worker ──┴──> VictoriaMetrics (rede backend, sem porta publicada)
```

- **Envio por push** (DECISIONS T-26). Nenhum app abre endpoint de métricas: não há `/metrics` para o
  Traefik ou o túnel publicarem. O worker continua sem HTTP. Falha de envio não derruba o processo; o
  log avisa na primeira falha e na recuperação, sem a URL.
- **`packages/monitoring`** depende só de `core` (logger). Expõe `MetricsRegistry`, `HttpMetrics`,
  `QueueMetrics`, `registerProcessMetrics` e `MetricsPusher`. Não conhece BullMQ nem Express: recebe
  interfaces mínimas (`getJobCounts`, modelo da rota).
- **Cardinalidade**: o registro recusa rótulos de identificador (`orgId`, `userId`, `requestId`,
  `*_id`…); cada métrica tem teto de 500 séries e o excedente é descartado e contado em
  `advisor_metrics_dropped_samples_total`. A rota é o **modelo** do Express
  (`/api/v1/orgs/:orgId/members`); sem rota casada vira `(sem rota)`; segmento com cara de id (UUID,
  número, token longo) vira `:id` por garantia. O `vm-test.sh` falha se algum valor de `route` no VM
  tiver UUID.

| Métrica | Tipo | Rótulos | Origem |
|---|---|---|---|
| `advisor_http_requests_total` | counter | `method`, `route`, `status` | api |
| `advisor_http_request_duration_seconds` | histogram | `method`, `route`, `status_class` | api |
| `advisor_queue_jobs` | gauge | `queue`, `state` (waiting, active, delayed, prioritized, waiting-children, failed) | worker; inclui a DLQ `<fila>.dlq` |
| `advisor_queue_jobs_processed_total` | counter | `queue`, `outcome` (completed, failed — cada tentativa) | worker |
| `advisor_queue_job_duration_seconds` | histogram | `queue`, `outcome` | worker |
| `advisor_queue_dead_lettered_total` | counter | `queue` (fila de origem) | worker |
| `advisor_process_resident_memory_bytes`, `advisor_process_heap_used_bytes` | gauge | — | ambos |
| `advisor_process_event_loop_delay_seconds` | gauge | `quantile` (0.5, 0.99, 1) | ambos |
| `advisor_process_start_time_seconds` | gauge | — | ambos |
| `advisor_metrics_dropped_samples_total` | counter | `metric` | ambos |

Consultas úteis (MetricsQL, de dentro da rede interna):

- latência p95 por rota: `histogram_quantile(0.95, sum(rate(advisor_http_request_duration_seconds_bucket{job="api"}[5m])) by (le, route))`
- erros 5xx: `sum(rate(advisor_http_requests_total{status=~"5.."}[5m])) by (route)`
- backlog: `sum(advisor_queue_jobs{state=~"waiting|prioritized|delayed"}) by (queue)`
- DLQ crescendo: `increase(advisor_queue_dead_lettered_total[1h]) > 0`

Fora do escopo do E01-24: painéis (Grafana não é tecnologia aprovada) e alertas (`vmalert`, T-10,
entra com as regras de alerta). Até lá, as consultas acima rodam pela API HTTP do VM, de dentro da
rede interna.

---

## 9. Imagens de produção e staging (E01-25)

```text
commit ──git archive──> scripts/build-images.sh ──> advisor-{api,worker,app,marketing}:<commit-12>
                                                         │ (Docker da VM; sem registry por ora — P-28)
compose.staging.yml (projeto advisor-staging) ──────────┘
  Traefik 127.0.0.1:8180/8181 ─> app.staging.localhost (app + /api), staging.localhost (site)
  redis, victoriametrics, worker: só rede interna        PostgreSQL da VM: banco advisor_staging
```

- **Imagens**: multi-stage; Node em versão exata (`26.15.1`, digest opcional); pnpm do
  `packageManager`; `--frozen-lockfile`; api e worker com `pnpm deploy --prod`; app e site com o
  standalone do Next.js. Runtime com arquivos do root e usuário `node`. Rótulos
  `org.opencontainers.image.{title,version,revision,created}`: `docker inspect` leva do contêiner ao commit.
- **Build com cache (T-118)**: estágios `manifests` → `deps` → `build` → `runtime`. O `pnpm install`
  depende só dos `package.json` e do lockfile; o store do pnpm, o cache do turbo e o `.next/cache`
  ficam em caches do BuildKit (fora das camadas, chaveados por conteúdo). `docs/`, `agent/`,
  `scripts/`, `infrastructure/`, `*.md` e testes ficam fora do contexto (`.dockerignore`): mudar só
  eles não refaz imagem. O `build-images.sh` reaproveita as camadas do build de dev do mesmo conteúdo.
- **Staging**: as mesmas imagens que iriam para produção, nenhum `build:`. Endurecimento comum
  (`x-hardening`): read-only, `/tmp` em tmpfs, `cap_drop: ALL`, `no-new-privileges`, `init`, rotação
  de logs; limites de memória por serviço. Única pasta gravável do Next.js: `.next/cache` (tmpfs).
- **Convivência com o dev**: projeto, redes, volumes, banco, segredos e portas próprios. Os dois Traefiks
  usam `providers.docker.constraints` com o rótulo `com.docker.compose.project`, para um não rotear os
  contêineres do outro.
- **Validação** (`vm-test.sh`): gera as imagens do commit testado e confere rótulo de commit e usuário;
  confere que o compose de staging recusa subir sem versões fixas; com `.env.staging`, aplica as
  migrations, sobe o staging e confere app, API, site, read-only e ausência de portas publicadas.

---

## 10. Agente local Go (E09-07..09, E09-24, ligação ao gateway)

```text
coletores (E09-10+) ──Envelope──> payload.ToItem (JSON + gzip ≤ 1 MiB) ──> buffer (SQLite, disco)
                                                                              │
scheduler ── buffer.flush (5 s ± jitter) ──> Forwarder ── Breaker ── Client ──┴──HTTPS 443──> /agent/v1/telemetry
          ├─ platform.heartbeat (intervalo da plataforma) ── Breaker ── Client ──────> /agent/v1/heartbeat
          │                         └─ configVersion mudou ── If-None-Match ────────> /agent/v1/config
          └─ buffer.prune (10 min) ──> descarte por idade + estatísticas

advisor-agent enroll ── token aet_ ──> /agent/v1/enroll ──> identity.json (0600) ──> identity.Signer
```

- **Tudo passa pelo buffer**: o coletor nunca espera a rede. Sem plataforma, os lotes ficam no
  SQLite (mínimo 24 h, padrão 72 h, teto padrão 512 MiB); o excesso descarta o mais antigo.
- **Formato isolado**: buffer e transporte só conhecem `payload.Envelope` (tipo, `batchId`,
  content type, bytes). O lote de telemetria segue o contrato v1 de `packages/contracts` (T-45).
- **Autenticação plugável**: `transport.Signer` recebe o request e os bytes exatos do corpo
  (já comprimidos), que é o que a assinatura ADV1-HMAC-SHA256 (T-31) cobre; `identity.Signer` assina
  com a credencial do enrollment. Heartbeat e config não passam pelo buffer (T-47).
- **Detalhes e decisões**: [agent/README.md](../agent/README.md), DECISIONS T-40 a T-47.

## 11. Dashboard por banco (E10-03, E10-06)

```
navegador ──/api/v1/orgs/:org/instances/:id/dashboard──▶ api (TenantGuard, org.read)
                                                          │ InstanceDashboardService
                                                          │  ├─ InstancesService.get (RLS)
                                                          │  └─ MetricsQueryService.rawSeries (escopo de tenant)
                                                          ▼
                                                    VictoriaMetrics (/api/v1/export, rede interna)
```

- A agregação fica em `packages/telemetry/src/dashboard.ts` (funções puras, testadas): 60 intervalos por janela, gauge somado entre séries, contador como aumento por intervalo, `null` sem amostra (T-97).
- O app (`/orgs/[orgId]/servidores/bancos/[instanceId]`) busca o dashboard e os achados abertos do banco a cada 30 s. Os widgets ficam em `apps/app/src/components/widgets/` e a montagem das opções dos gráficos em `apps/app/src/lib/dashboard.ts`, sem navegador nos testes.
- Gráficos: Apache ECharts (D-19), importado por módulos dentro de `useEffect`, cores lidas das variáveis CSS do tema (D-13). Top N e listas são HTML, legíveis por leitor de tela; cada gráfico tem um resumo em texto.
- Sem telemetria na janela, a página mostra um estado vazio que explica o que falta, sem números inventados.

## 12. Onboarding e painel global (E08, E10-04)

- `packages/onboarding` (só leitura): `deriveOnboarding` calcula o checklist a partir de agentes, bancos e da primeira coleta válida; `liveStatus` lê o último heartbeat do agente de cada banco. Nada é gravado pelo usuário.
- A ingestão (`packages/telemetry`) grava `first_collection_at`/`last_collection_at` do banco quando um `db_up = 1` é gravado no VictoriaMetrics (T-106).
- O painel global (`GlobalDashboardService`) usa `InstanceDashboardService.build` para cada banco listado sob RLS, com até 4 consultas simultâneas, e junta `FindingsService.countsByInstance` (injetado pela API, sem dependência entre pacotes). O resultado por banco fica em cache no processo por 15 a 60 s, conforme o intervalo.
- `packages/panels` (E10-08): painéis personalizáveis (tabela `panels`), só o layout. Os dados dos widgets vêm das mesmas rotas do painel global, do painel do banco e dos achados.
- Telas: `/orgs/[orgId]/primeiros-passos` (checklist, ação do passo atual, GRANT por versão e status ao vivo, atualização a cada 10 s) e `/orgs/[orgId]/painel` (a cada 30 s). A Visão geral mostra o mesmo progresso.
