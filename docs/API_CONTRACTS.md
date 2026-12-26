# API_CONTRACTS — AI Database Advisor

**Status:** proposta para aprovação (v0.1 — 2026-12-20)

Contratos entre: **Frontend ↔ API**, **API ↔ Worker**, **Agente ↔ API**, **Backend ↔ VictoriaMetrics**, **Backend ↔ LLM**, **Gateway ↔ API (webhooks)**.

Fonte única de verdade: `packages/contracts`.
- HTTP do usuário: schemas zod → OpenAPI 3.1 gerado (`/api/v1/openapi.json` em ambientes não-produção).
- Agente (E09-01, T-30): schemas zod em `packages/contracts/src/agent/` → JSON Schema 2020-12 gerado em `packages/contracts/schemas/agent/*.schema.json` (structs Go gerados dele). Fixtures válidas e inválidas em `packages/contracts/fixtures/agent/{valid,invalid}/<mensagem>/` e vetores da assinatura em `fixtures/agent/hmac/`, validados pelos testes do TS **e** do Go.
- Filas: schemas zod por fila em `packages/contracts/src/queues/`.

Mudanças incompatíveis exigem nova versão (`/api/v2`, `schemaVersion: 2`). Mudanças compatíveis (campo opcional novo) não.

---

## 1. Frontend ↔ API (`/api/v1`)

### 1.0 Documento OpenAPI (T-116)

Em desenvolvimento, `GET /api/v1/openapi.json` devolve o OpenAPI 3.1 de **todas** as rotas (usuário e
agente), gerado dos schemas zod de `@advisor/contracts` e dos decorators dos controllers. Em produção
fica desligado (`OPENAPI_ENABLED=true` liga). As tabelas abaixo continuam sendo o resumo para leitura;
em divergência de formato, vale o schema zod (e portanto o OpenAPI).

### 1.1 Convenções

| Tema | Regra |
|---|---|
| Base | `https://app.<dominio>/api/v1` — mesma origem do app, roteada pelo Traefik (T-23). Implementado na Sprint 1. |
| Autenticação | Cookies `__Host-`/domínio da API, `HttpOnly; Secure; SameSite=Lax`: `access` (JWT curto, 10 min) e `refresh` (opaco, rotativo, 30 dias, `Path=/api/v1/auth`). Nomes: `adv_access` (Path=/, Lax), `adv_refresh` (Path=/api/v1/auth, Strict), `adv_csrf` (legível pelo JS). ADR-0005 aprovado. |
| CSRF | Métodos mutáveis exigem header `X-CSRF-Token` igual ao cookie `adv_csrf` (double submit). Só exigido quando a requisição traz cookie de sessão; cadastro, login e verificação de e-mail dispensam. |
| CORS | Desnecessário para o app (mesma origem). A API mantém allowlist (`CORS_ORIGINS`, `credentials: true`) para outros clientes. |
| Tenant | Recursos de organização sob `/orgs/:orgId/...`. Membership validada no servidor a cada request. Não-membro recebe **404** (não revela existência). **[APROVAR]** ADR-0003 |
| Erros | `application/problem+json`: `{ type, title, status, code, detail?, requestId, errors?[] }`. `code` estável, ex.: `AUTH_INVALID_CREDENTIALS`, `ORG_FORBIDDEN`, `ENTITLEMENT_FEATURE_LOCKED`, `ENTITLEMENT_LIMIT_EXCEEDED`. |
| Paginação | Cursor: `?limit=50&cursor=...` (1–100) → `{ items: [], nextCursor: string \| null }` (`Page<T>` em `packages/contracts`). |
| Idempotência | `POST` sensíveis aceitam `Idempotency-Key` (obrigatório em checkout). |
| Datas | ISO-8601 UTC (`2026-12-20T14:00:00Z`). |
| Rate limit | Por IP + por usuário; `429` com `Retry-After`. Login com limite mais agressivo. |
| Capacidade ausente | Campo métrico `null` + `availability: { status: 'unsupported' \| 'permission_denied' \| 'not_collected', reason }`. Nunca `0`. |

### 1.2 Endpoints da Sprint 1

Todos implementados e cobertos por testes HTTP (`apps/api/src/**/*.test.ts`); schemas zod em `packages/contracts/src/http`. Listas sem paginação (`GET /orgs`, convites) respondem `{ items }`.

| Método e rota | Auth | Corpo / resposta (resumo) |
|---|---|---|
| `POST /auth/register` | público | `{ email, password, name }` → `202` sempre (e-mail novo ou existente), para não enumerar contas. Senha ≥ 12. |
| `POST /auth/verify-email` | público | `{ token }` → `204` |
| `POST /auth/verify-email/resend` | público | `{ email }` → `202` sempre. Só envia para conta ativa não verificada, no máximo 1 por minuto; invalida os links anteriores |
| `POST /auth/password/forgot` | público | `{ email }` → `202` sempre (não revela se a conta existe). No máximo 1 e-mail por conta por minuto. **Sprint 2 (E01-21)** |
| `POST /auth/password/reset` | público | `{ token, password }` → `204` e cookies apagados. Token de uso único, 1 h; encerra todas as sessões, desbloqueia a conta e confirma o e-mail. `AUTH_TOKEN_INVALID` se inválido/expirado. **Sprint 2 (E01-21)** |
| `POST /auth/login` | público | `{ email, password }` → `200 { user }` + cookies. Erro genérico `AUTH_INVALID_CREDENTIALS`. Bloqueio progressivo. |
| (qualquer escrita) | — | Deadlock ou falha de serialização no banco → `409 CONCURRENT_UPDATE` (nada foi gravado; repetir resolve). |
| `POST /auth/refresh` | cookie refresh | → `204` + cookies rotacionados. Reuso de refresh já rotacionado → revoga a família inteira (`401 AUTH_SESSION_REVOKED`), **exceto** nos primeiros 30 s após a rotação: aí é corrida entre abas, responde `409 AUTH_REFRESH_CONCURRENT`, não revoga e não apaga cookies (o cliente repete a chamada original). Cookies só são apagados em `401`. |
| `POST /auth/logout` | sessão | → `204`, revoga a sessão. |
| `GET /me` | sessão | `{ user, memberships: [{ organization: {id,name,slug}, role }] }` |
| `GET /me/sessions` | sessão | `{ items: [{ id, current, userAgent, ip, createdAt, lastSeenAt, expiresAt }] }`: uma linha por aparelho; o `id` é o da família de rotação e não muda no refresh. **E01-22** |
| `DELETE /me/sessions/:id` | sessão + CSRF | `204`. Encerra a sessão na hora (access e refresh). Se for a atual, apaga os cookies. Sessão de outro usuário ou já encerrada → `404`. **E01-22** |
| `POST /me/sessions/revoke-others` | sessão + CSRF | `{ revoked }`: encerra todas menos a atual. **E01-22** |
| `GET /orgs` | sessão | organizações do usuário |
| `POST /orgs` | sessão + e-mail verificado | `{ name }` → `201 { organization }`; criador vira `owner`; audit |
| `GET /orgs/:orgId` | membro | `{ organization, role }` |
| `PATCH /orgs/:orgId` | owner/admin | `{ name }` |
| `POST /orgs/:orgId/close` | owner + CSRF | `{ confirmName }` (nome exato da organização) → `200 { organization, closedAt, purgeAfter }`. Bloqueia na hora; dados apagados após 30 dias. Nome diferente → `400 ORG_CLOSE_CONFIRMATION_MISMATCH`. **E01-23** |
| `GET /closed-orgs` | sessão | `{ items: [{ organization, closedAt, purgeAfter }] }`: encerradas dentro do prazo em que o usuário é owner. **E01-23** |
| `POST /closed-orgs/:orgId/reopen` | owner + CSRF | `200 { organization, role }`. Fora do prazo, não owner ou não encerrada → `404`. **E01-23** |
| `GET /orgs/:orgId/members` | membro | lista paginada |
| `PATCH /orgs/:orgId/members/:membershipId` | owner/admin | `{ role }` (respeita invariante de owner) |
| `DELETE /orgs/:orgId/members/:membershipId` | owner/admin | soft remove |
| `POST /orgs/:orgId/invitations` | owner/admin | `{ email, role }` → `201`; e-mail via porta de notificação (adapter de log em dev) |
| `GET /orgs/:orgId/invitations` | owner/admin | convites pendentes |
| `DELETE /orgs/:orgId/invitations/:invitationId` | owner/admin | revoga (`204`) |
| `POST /invitations/preview` | pública | `{ token }` → `200 { organizationName, inviterName, email, role, expiresAt }`. Só leitura; não diz se o e-mail tem conta. Vencido, usado, cancelado ou desconhecido → `400 INVITATION_INVALID`. Limite de 20/min por IP |
| `POST /invitations/accept` | sessão | `{ token }` → `200 { organization, role }`. Só o e-mail convidado, já verificado (`INVITATION_EMAIL_MISMATCH`, `AUTH_EMAIL_NOT_VERIFIED`); convite vale 7 dias |
| `GET /orgs/:orgId/audit-logs` | owner/admin | paginado |
| `GET /health/live`, `GET /health/ready` | público (rede interna) | liveness / readiness (PG, Redis) |

### 1.2.1 Servidores e agentes (Sprint 3)

Schemas em `packages/contracts/src/http/agents.ts`. Ver: `org.read`; alterar: `instances.manage` (owner, admin, member). Agente ou banco de outra organização → `404`.

| Método e rota | Auth | Corpo / resposta (resumo) |
|---|---|---|
| `GET /orgs/:orgId/agents` | membro | `{ items: AgentSummary[] }`: `status` (`pending_install`, `online`, `offline`, `revoked`), máquina, versão, último heartbeat, validade do comando pendente |
| `POST /orgs/:orgId/agents` | instances.manage + CSRF | `{ name, os }` → `201 AgentSummary`. Nome repetido (entre não revogados) → `409 AGENT_NAME_TAKEN`; limite `agents.max` → `403 ENTITLEMENT_LIMIT_EXCEEDED` |
| `GET /orgs/:orgId/agents/:agentId` | membro | `AgentSummary` |
| `POST /orgs/:orgId/agents/:agentId/enrollments` | instances.manage + CSRF | `201 { agentId, enrollmentToken, expiresAt, installCommands: { linux, windows }, installer: { available, message } }`. Token só nesta resposta (`Cache-Control: no-store`); revoga o comando anterior. Agente revogado → `409 AGENT_REVOKED` |
| `POST /orgs/:orgId/agents/:agentId/revoke` | instances.manage + CSRF | `200 AgentSummary`; a credencial para de valer na próxima chamada |
| `GET /orgs/:orgId/agents/:agentId/instances` | membro | `{ items: DatabaseInstance[] }` |
| `POST /orgs/:orgId/agents/:agentId/instances` | instances.manage + CSRF | `{ name, engine, environment, collectionIntervalSeconds? }` → `201 DatabaseInstance`. Sem credencial do banco (D-08). Nome repetido → `409 INSTANCE_NAME_TAKEN` |

### 1.2.1 Achados de diagnóstico (Sprint 6)

Schemas em `packages/contracts/src/http/findings.ts`. Ver: `org.read` (owner, admin, member, viewer); mudar status: `findings.update` (owner, admin, member). Achado de outra organização → `404`. Resolver é sempre automático, com evidência (T-59): não existe `RESOLVED` manual.

| Rota | Quem | Contrato |
|---|---|---|
| `GET /orgs/:orgId/findings` | org.read | query `state` (`open` padrão, `resolved`, `all`), `instanceId` (inclui os problemas do servidor dele), `agentId` (só os do servidor, T-148), `severity`, `limit` (≤ 100), `offset` → `{ items: FindingSummary[], total }`; filtro inválido → `400 VALIDATION_FAILED` |
| `GET /orgs/:orgId/findings/counts` | org.read | `{ open, bySeverity, lastSeenAt }` (card "Achados abertos" da Visão geral) |
| `GET /orgs/:orgId/findings/:findingId` | org.read | `FindingDetail`: achado + `evidence[]` (detectado, escalado, resolvido), parâmetros com marca de provisório |
| `POST /orgs/:orgId/findings/:findingId/status` | findings.update + CSRF | `{ status: 'ACKNOWLEDGED' \| 'SUPPRESSED' \| 'OPEN' }` → `200 FindingSummary` (repetir a situação atual é idempotente); `RESOLVED` ou outro valor fora do schema → `400 VALIDATION_FAILED`; transição não permitida (ou achado resolvido) → `409 FINDING_STATUS_INVALID`; auditado como `finding.status_changed` |

### 1.2.2 Bancos e dashboard por banco (E10-03)

Schemas em `packages/contracts/src/http/dashboard.ts`. Ver: `org.read` (owner, admin, member, viewer; billing → `403 ORG_FORBIDDEN`). Banco de outra organização ou id que não é UUID → `404 NOT_FOUND`. Os dados vêm só do `MetricsQueryService` (escopo de tenant); o navegador nunca consulta o VictoriaMetrics.

| Rota | Quem | Contrato |
|---|---|---|
| `GET /orgs/:orgId/instances` | org.read | `{ items: DatabaseInstance[] }`, ordenados por nome |
| `GET /orgs/:orgId/instances/:instanceId` | org.read | `DatabaseInstance` |
| `PATCH /orgs/:orgId/instances/:instanceId` | instances.manage + CSRF | `{ name?, engine?, environment?, collectionIntervalSeconds?: number\|null }` (ao menos um campo) → `200 DatabaseInstance`; auditado (`instance.updated`, antes e depois). Engine depois da primeira coleta → `409 INSTANCE_ENGINE_LOCKED`; nome repetido → `409 INSTANCE_NAME_TAKEN`; removido ou de outra organização → `404` (T-111) |
| `DELETE /orgs/:orgId/instances/:instanceId` | instances.manage + CSRF | `204`; marca `deleted_at` e audita (`instance.removed`). Some de listas, painéis, onboarding, config remota, avaliação e achados; séries históricas mantidas (T-111) |
| `GET /orgs/:orgId/instances/:instanceId/dashboard` | org.read; 60 req/min por IP | query `range` = `15m`, `1h` (padrão), `6h` ou `24h` (outro valor → `400 VALIDATION_FAILED`) → `InstanceDashboard`: 60 intervalos (`range.stepMs`), `hasData`, disponibilidade, números com tendência (`current`, `first`, `null` sem amostra), séries de sessões e conexões (`[ms, valor\|null][]`), waits (mapa de calor em ms/s e top 5), maiores bancos, coletores e cobertura do catálogo. Oracle (T-172): `backupHistory` por tipo, `standbys` e `routines` (`null` = não verificado; vazio = consultado, não há) e `series.standbyLag`. VictoriaMetrics fora → `503 METRICS_UNAVAILABLE` |
| `GET /orgs/:orgId/instances/:instanceId/blocking` | org.read | Quem causa o bloqueio (E10-14, T-123): `{ snapshot: { collectedAt, sessions[] } \| null }` (`packages/contracts/src/http/blocking.ts`). Só a última foto do banco, sem histórico; `null` = nenhuma. `user` e `program` vêm do servidor do cliente: exibir só como texto |
| `GET /orgs/:orgId/instances/:instanceId/query-texts?ids=a,b` | org.read | Texto das consultas (D-25, T-176): `{ enabled, enabledAt, disabledAt, items: [{ database, queryId, text \| null, receivedAt }] }` (`packages/contracts/src/http/query-texts.ts`). Até 50 ids; sem `ids`, só a situação. `text: null` = o agente não garantiu a limpeza. Endpoint próprio: painel, laudo, aviso e IA não recebem esses textos |
| `DELETE /orgs/:orgId/instances/:instanceId/query-texts` | query_text.manage (owner, admin) + CSRF | `204`; desliga, apaga os textos guardados e audita (`instance.query_text_disabled`). Não existe rota que ligue: só o comando do agente |
| `GET /orgs/:orgId/agents/:agentId/host-dashboard` | org.read; 60 req/min por IP | Página do servidor (E09-25, T-121), schema em `http/host-dashboard.ts`. Query `range` como no painel do banco → `HostDashboard`: `agent`, `status` (`ok`, `no_data`, `os_not_supported` — hoje só Linux coleta —, `feature_disabled` — recurso `host_metrics.collect` desligado, nada é lido), números com tendência (CPU, iowait, carga, CPUs, memória, swap, tempo ligado; `null` sem amostra), séries de CPU, carga, memória, disco (bytes/s por `device` e fração do tempo ocupado) e rede (bytes/s por `interface`), e `filesystems` (valor mais recente por montagem, do mais cheio ao mais vazio). Agente de outra organização → `404` antes de qualquer leitura no VictoriaMetrics. Agente revogado continua visível (histórico). VictoriaMetrics fora → `503 METRICS_UNAVAILABLE` |
| `GET /orgs/:orgId/instances/:instanceId/report` | org.read; 10 req/min por IP | Laudo técnico (D-06, T-114). Query `range` = `24h`, `7d` (padrão) ou `30d` (outro valor → `400 VALIDATION_FAILED`) → `TechnicalReport` (`packages/contracts/src/http/reports.ts`): identificação, período observado, resumo para gestor montado por regras (`conclusive: false` com cobertura baixa ou sem coleta), cobertura e lacunas por coletor, disponibilidade, capacidade, achados não resolvidos e resolvidos no período (até 200, evidências sem pontos), regras avaliáveis e limitações. Lê o período em fatias de 24 h pelo `MetricsQueryService`. Cada laudo gerado grava `report.generated` na auditoria. VictoriaMetrics fora → `503 METRICS_UNAVAILABLE`, sem auditoria |
| `GET /orgs/:orgId/latest-data` | org.read; 30 req/min por IP | Últimas coletas (E10-11, T-120; schemas em `http/latest-data.ts`). Query `targetId` (uuid do banco; `targetType` = `instance`, único tipo por ora), `collector`, `status` (`fresh`/`late`/`missing`), `q` (nome técnico, coletor, valores de rótulo), `metrics` (nomes resolvidos pelo app a partir dos nomes legíveis), `limit` (até 200, padrão 100), `offset` → `LatestDataResponse`: alvo e agente, estado de cada coletor (heartbeat + execuções e falhas de `db_collector_up` na janela), contagem por situação e uma linha por série (último valor, variação por segundo nos contadores, horário, coletor, situação e motivo). Métricas do catálogo sem série também aparecem, com `value: null`. Uma leitura no VictoriaMetrics, janela de 3 × o maior intervalo efetivo (até 3 h). Banco de outra organização → `404` antes de qualquer leitura; VictoriaMetrics fora → `503 METRICS_UNAVAILABLE` |
| `GET /orgs/:orgId/latest-data/history` | org.read; 30 req/min por IP | Histórico de uma série: `targetId`, `metric` (catálogo), `labels` (JSON com os rótulos da linha; só `database`, `wait_class`, `table`, `query_id`, `tablespace`, `contents`), `range` (`15m`, `1h` padrão, `6h`, `24h`) → `LatestDataHistory`: 60 intervalos; gauge pelo valor, contador por segundo com o acumulado em `raw` |

### 1.2.3 Onboarding e painel global (E08, E10-04)

Schemas em `packages/contracts/src/http/onboarding.ts` e `dashboard.ts`. Ver: `org.read`. Outra organização → `404`.

| Rota | Quem | Contrato |
|---|---|---|
| `GET /orgs/:orgId/onboarding` | org.read | `OnboardingResponse`: `steps[]` (`organization`, `server_registered`, `agent_installed`, `agent_online`, `instance_added`, `first_collection`; cada um `{ key, done, at }`), `current` (primeiro não cumprido; `null` quando concluído), `completed` só com a primeira coleta válida, `agents[]` e `instances[]` com status ao vivo (`connection`, `permissionErrors`, `partialCoverage`, `firstCollectionAt`, `lastCollectionAt`) |
| `GET /orgs/:orgId/dashboard` | org.read; 60 req/min por IP | Dados de cada banco reaproveitados por 15 s (15m, 1h), 30 s (6h) ou 60 s (24h), como no painel do banco. Filtros globais (E10-09, T-115): `instanceId` (uuid) e `environment` opcionais, aplicados no servidor (totais batem com a lista); a resposta traz `filters` (aplicados) e `options` (todos os bancos, para o seletor). Banco de outra organização não casa com nada (RLS); valor inválido → `400`. query `range` (`15m` padrão, `1h`, `6h`, `24h`) → `GlobalDashboard`: um item por banco (`health` = `up`/`down`/`no_data`/`unknown`, números com tendência, coletores com falha, achados não resolvidos por severidade) e `totals`; `metricsAvailable: false` quando o VictoriaMetrics não respondeu (não é 503) |
| `GET /orgs/:orgId/management` | org.read; 30 req/min por IP | Painel Gestão (T-132). Query `period` = `7d` ou `30d` (padrão), `instanceId` e `environment` opcionais → `ManagementOverview` (`packages/contracts/src/http/management.ts`): por banco, a pior situação de cada 24 h, tempo afetado, tamanho e backup; problemas abertos e resolvidos por dia; espaço somado; discos com previsão. Leitura reaproveitada por 60 s. Métricas fora do ar → `metricsAvailable: false`, sem erro |
| `GET /orgs/:orgId/monthly-summary` | org.read | Resumo do mês (T-167 a T-170) → `MonthlySummaryList` (`packages/contracts/src/http/monthly-summary.ts`): meses com resumo, o atual primeiro com `closed: false`, e `email: { available, enabled }` de quem pergunta |
| `GET /orgs/:orgId/monthly-summary/:month` | org.read; 60 req/min por IP | `month` = `AAAA-MM` → `MonthlySummary`. Mês encerrado: retrato gravado. Mês atual: calculado na hora, parcial, `previous: null`. Sem resumo → `404`; formato inválido → `400`. Dado que faltou vem `null` |
| `PATCH /orgs/:orgId/monthly-summary/email` | org.read + CSRF; 30 req/min por IP | `{ enabled }` → `{ available, enabled }`. Só a preferência de quem pede; auditado. Sem SMTP → `422 ALERT_CHANNEL_UNAVAILABLE` |
| `GET /orgs/:orgId/panels` | org.read | Painéis próprios e compartilhados: `{ items: PanelSummary[], limits: { panels, widgets } }`. **E10-08** |
| `POST /orgs/:orgId/panels` | org.read + CSRF; 120/min por IP | `{ name, visibility?, layout? }` → `201 Panel`. `visibility: organization` exige `panels.share`. Layout inválido → `400`; outra versão → `422 PANEL_LAYOUT_VERSION`; banco fixado de fora da organização → `422 PANEL_INSTANCE_UNKNOWN`; limite → `403 ENTITLEMENT_LIMIT_EXCEEDED` |
| `GET /orgs/:orgId/panels/:panelId` | org.read | `Panel` com `layout`; se o gravado não abre no formato atual, `layout: null` e `layoutError`. Privado de outra pessoa → `404` |
| `PATCH /orgs/:orgId/panels/:panelId` | dono + CSRF; 120/min por IP | `{ revision, name?, visibility?, layout? }`; revisão desatualizada → `409 PANEL_REVISION_CONFLICT` |
| `DELETE /orgs/:orgId/panels/:panelId` | dono + CSRF | `204` |
| `GET /orgs/:orgId/alerts` | org.read | Destinos de alerta (`dailyLimit: { waiting, resumesAt }` quando o limite de e-mails do dia acabou): `{ items: AlertDestination[], channels: { email, telegram, teams }, limit }`; `target` é sempre `null` no Teams. **E14** |
| `POST /orgs/:orgId/alerts` | alerts.manage + CSRF; 60/min por IP | `{ channel: 'email', userId }` `{ channel: 'telegram', name }` ou `{ channel: 'teams', name, webhookUrl }`, mais `minSeverity` (padrão `HIGH`) e `notifyResolved` → `201 { destination, link }`; `link` só no Telegram e só nesta resposta. `409 ALERT_DESTINATION_EXISTS`, `422 ALERT_CHANNEL_UNAVAILABLE`, `422 ALERT_DESTINATION_NOT_READY`, limite → `403` |
| `PATCH /orgs/:orgId/alerts/:destinationId` | alerts.manage + CSRF | `{ name?, minSeverity?, notifyResolved?, enabled?, webhookUrl? }` (`webhookUrl` só no Teams); pausar descarta o que estava na fila |
| `DELETE /orgs/:orgId/alerts/:destinationId` | alerts.manage + CSRF | `204`; apaga a conversa e o histórico de envios |
| `POST /orgs/:orgId/alerts/:destinationId/link` | alerts.manage + CSRF | Novo link de conexão (o anterior deixa de valer) |
| `POST /orgs/:orgId/alerts/:destinationId/test` | alerts.manage + CSRF; 5/min por IP | `202 { queued: true }`; o resultado aparece em `state` e `lastError`. `422 ALERT_DAILY_LIMIT_REACHED` se o limite de e-mails do dia acabou |
| `GET /orgs/:orgId/maintenance-windows` | org.read | Janelas de manutenção: `{ items: MaintenanceWindow[] }`, com `state` (`active`/`scheduled`/`ended`) e `activeUntil`. **E10-28** |
| `POST /orgs/:orgId/maintenance-windows` | alerts.manage + CSRF | `{ name, target: { type: 'server' \| 'instance', id }, schedule }` → `201`. `schedule`: `{ kind: 'once', timezone, start, end }` (hora local, até 31 dias) ou `{ kind: 'weekly', timezone, weekdays, startTime, endTime }` (0 = domingo; fim menor que o início termina no dia seguinte). `422 MAINTENANCE_SCHEDULE_INVALID`, `MAINTENANCE_LIMIT_REACHED` (200 por organização) |
| `PATCH /orgs/:orgId/maintenance-windows/:windowId` | alerts.manage + CSRF | Corpo inteiro, igual ao da criação |
| `DELETE /orgs/:orgId/maintenance-windows/:windowId` | alerts.manage + CSRF | `204`; os alertas que esperavam saem em seguida |

### 1.3 Mapeamento das rotas do documento mestre (§19) para o padrão proposto

| Documento mestre | Proposto |
|---|---|
| `GET /organizations`, `POST /organizations`, `GET /organizations/:id` | `/orgs`, `/orgs/:orgId` |
| `/organizations/:id/members`, `/invitations` | `/orgs/:orgId/members`, `/orgs/:orgId/invitations` |
| `/instances/*` | `/orgs/:orgId/instances/*` |
| `/findings/*` | `/orgs/:orgId/findings/*` |
| `/ai/conversations/*` | `/orgs/:orgId/ai/conversations/*` |
| `/billing/*` (exceto planos públicos) | `/orgs/:orgId/billing/*` |
| `/onboarding/*` | `/orgs/:orgId/onboarding/*` (somente leitura + progresso) |
| `POST /agents/enrollments` | `POST /orgs/:orgId/agents/enrollments` |
| `POST /agents/enrollments/claim` | `POST /agent/v1/enroll` |
| `/agent/v1/*` | mantido (namespace do agente) |
| `GET /public/plans`, `POST /webhooks/:provider` | sob `/api/v1` (ver §1, Assinatura, e §6) |

### Assinatura (E03 a E07, T-140 a T-146)

Schemas em `packages/contracts/src/http/billing.ts`; regras em [BILLING.md](BILLING.md). As rotas com
`:orgId` ficam sob `/orgs/:orgId/billing`.

| Rota | Permissão | Resposta e erros |
|---|---|---|
| `GET /public/plans` | pública | versões à venda, com preços e limites; lista vazia sem catálogo |
| `GET access` | `billing.access` (todos os papéis) | situação do acesso, sem valores |
| `GET entitlements` | `billing.access` | recursos e limites que valem agora |
| `GET overview`, `GET plans`, `GET invoices` | `billing.manage` (owner, billing) | assinatura, fatura e pedido em aberto; planos; faturas |
| `POST checkout` | `billing.manage` + CSRF + `Idempotency-Key` | `{ priceId }` ou `{ invoiceId }` → `201 Checkout`; a mesma chave devolve o mesmo pedido. Sem provedor → `BILLING_CHECKOUT_UNAVAILABLE` |
| `GET checkout/:checkoutId` | `billing.manage` | andamento do pagamento |
| `POST checkout/:checkoutId/cancel` | `billing.manage` + CSRF | desiste do pedido |
| `POST checkout/:checkoutId/simulate` | `billing.manage` + CSRF | só com a simulação ligada (`404` fora dela) → `202` |
| `POST subscription/cancel` | `billing.manage` + CSRF | `{ when: period_end \| now }` |
| `POST subscription/reactivate` | `billing.manage` + CSRF | desfaz o cancelamento agendado |
| `POST subscription/change-plan` | `billing.manage` + CSRF | `{ priceId }`; `null` desfaz a troca |

Ação que a situação não permite → `409 BILLING_STATE_INVALID`. Com o acesso só de consulta, as rotas que
cadastram ou recebem coleta respondem `403 ENTITLEMENT_READ_ONLY`.

---

## 2. Agente ↔ API (`/agent/v1`)

### 2.1 Identidade e enrollment

```text
0. Usuário (app) ── POST /api/v1/orgs/:orgId/agents { name, os: 'linux'|'windows' } ──> { agent (status: pending_install) }
1. Usuário (app) ── POST /api/v1/orgs/:orgId/agents/:agentId/enrollments ──>
      { enrollmentToken (uso único, TTL 15 min por padrão, máx. 1 h), expiresAt,
        installCommands: { linux, windows }, installer: { available, message } }
      (ver ONBOARDING.md §1.1; pacotes .deb/.rpm/.msi chegam com o instalador, Sprint 4)
   Gerar novo comando revoga o token anterior.
2. Agente ── POST /agent/v1/enroll { enrollmentToken, agent: { hostname, os, arch, version } }
         <── 201 { schemaVersion, agentId, credential: { type: 'secret', secret }, heartbeatIntervalSeconds }
      Token inválido, expirado, revogado ou já usado → 401 AGENT_ENROLLMENT_INVALID (reuso vai para a auditoria)
      (fase mTLS: o agente envia CSR e recebe certificado; credential.type = 'certificate')
3. Demais chamadas: Authorization: Agent <agentId>.<assinatura>, X-Agent-Timestamp, X-Agent-Nonce
   - assinatura ADV1-HMAC-SHA256 (T-31): ver packages/contracts/src/agent/signature.ts
   - proteção contra replay: janela de ±5 min + nonce de uso único no Redis
```

`organization_id` e `instance_id` **nunca** são aceitos como autoridade vindos do agente: derivam do `agentId` autenticado.

### 2.2 Endpoints

| Rota | Função |
|---|---|
| `POST /agent/v1/enroll` | troca token de enrollment por credencial |
| `GET /agent/v1/config` | config remota (instâncias, coletores, intervalos limitados), `ETag`/`configVersion` |
| `POST /agent/v1/heartbeat` | `{ schemaVersion, agentVersion, hostname, uptimeSeconds, configVersion, buffer: { bytes, oldestAt, droppedBatches }, collectors: [{ id, instanceRef, state, lastSuccessAt, lastError }] }` → `{ serverTime, configVersion, heartbeatIntervalSeconds }` |
| `POST /agent/v1/telemetry` | lote de métricas (2.3) → `202 { schemaVersion, batchId, duplicate, samples, droppedSamples }` |
| `POST /agent/v1/capabilities` | capacidades detectadas por instância (**Sprint 4–5**, ainda não existe) |
| `POST /agent/v1/collection-status` | resultado de coleta por coletor (**Sprint 4–5**, ainda não existe) |
| `POST /agent/v1/events` | eventos discretos, já redigidos (**Sprint 4–5**, ainda não existe) |

Respostas relevantes: `202` aceito — inclusive lote já gravado (`duplicate: true`, T-36; não há `409`); `413 PAYLOAD_TOO_LARGE` corpo/lote grande demais; `422 TELEMETRY_INVALID` (fora do contrato, do catálogo ou da janela de horário) e `422 TELEMETRY_UNKNOWN_INSTANCE` (banco que não é do agente; banco do agente removido no app não recusa o lote: os itens dele são descartados e contados em `droppedSamples`, T-111) — não reenviar igual; heartbeat e enroll fora do contrato → `422 VALIDATION_FAILED`; `429`/`503 TELEMETRY_STORAGE_UNAVAILABLE` — reenviar com backoff + jitter; `401 AGENT_UNAUTHENTICATED` / `AGENT_CLOCK_SKEW` / `AGENT_REPLAY` — corrigir relógio ou assinatura; `401 AGENT_REVOKED` — parar e reportar localmente.

**Consentimento do texto das consultas (D-25, T-176).** O heartbeat aceita a lista opcional `queryTextConsents: [{ instanceRef, consentId, enabledAt }]`, com os bancos ligados naquele servidor. Lista vazia = nenhum (a plataforma desliga e apaga o que tinha); campo ausente = nada muda. A config responde por banco com `queryText: { acceptedConsentId, revokedConsentId }`: o agente só envia textos se o id local for o reconhecido, e apaga a autorização local se for o revogado.

**Texto das consultas (D-25, T-178).** Lote à parte, na mesma rota de telemetria, com `items` vazio e `queryTexts: [{ instanceRef, consentId, texts: [{ database, queryId, text | null }] }]` (até 50 textos por banco, 4.000 caracteres cada; campo a mais recusa o lote). `text: null` = o agente não garantiu a limpeza. Consentimento diferente do que está em vigor: os textos são ignorados. Texto em que ainda houver valor: é descartado, fica só o identificador (`null`), e o log registra o motivo, nunca o conteúdo.

### 2.3 Telemetria (`schemaVersion: 1`)

```json
{
  "schemaVersion": 1,
  "batchId": "0193f6c3-...",
  "sentAt": "2026-12-20T14:00:05Z",
  "agentVersion": "0.1.0",
  "items": [
    {
      "instanceRef": "0193f6a0-...",
      "collector": "postgres.activity",
      "collectedAt": "2026-12-20T14:00:00Z",
      "metrics": [
        { "name": "db_active_sessions", "type": "gauge", "value": 12, "unit": "sessions", "labels": { "database": "erp" } },
        { "name": "db_deadlocks_total", "type": "counter", "value": 41, "unit": "count", "labels": {} }
      ]
    }
  ]
}
```

O agente não envia `agentId` no corpo: a identidade vem do cabeçalho assinado.

**Métricas do servidor (E09-25, T-121).** O lote aceita uma lista opcional `host`, com itens `{ collector, collectedAt, metrics }` **sem** `instanceRef` (campo a mais recusa o item) e `collector` com prefixo `host.` (`host.cpu`, `host.memory`, `host.filesystem`, `host.disk`, `host.network`, `host.uptime`). `items` pode vir vazio só se `host` tiver pelo menos um item; lotes sem `host` (agentes 0.1.x) continuam válidos. O agente só coleta e só envia `host` quando a config remota traz `hostMetrics: { enabled: true, intervalSeconds }`; campo ausente = desligado. O estado dos coletores `host.*` vai no heartbeat com `instanceRef: null`; `lastError.code`: `HOST_PARTIAL` (state `ok`, parte não lida), `HOST_READ_FAILED` (`error`) ou `HOST_NOTHING_TO_READ` (`disabled`). A página do servidor mostra esse motivo por coletor (vem em `AgentSummary.heartbeat.collectors`, sem rota nova). Lote de `host` recusado com `403 ENTITLEMENT_FEATURE_LOCKED`: o agente descarta só esse lote e segue com os dos bancos; esse código não muda sem combinar com o agente.

```json
"host": [
  { "collector": "host.filesystem", "collectedAt": "2026-12-25T14:00:00Z",
    "metrics": [ { "name": "host_filesystem_available_bytes", "type": "gauge", "value": 53687091200, "unit": "bytes", "labels": { "mount": "/" } } ] }
]
```

Mensagens de cada endpoint (todas com `schemaVersion: 1`):

| Mensagem | JSON Schema |
|---|---|
| enroll (requisição/resposta) | `enroll-request`, `enroll-response` |
| heartbeat | `heartbeat-request`, `heartbeat-response` |
| config | `config-response` (com `ETag` = `configVersion`; `If-None-Match` igual → `304`) |
| telemetria | `telemetry-batch`, `telemetry-accepted` |
| erro | `problem` (mesmo formato da API de usuário) |

Capabilities, collection-status e events ficam para quando houver coletores (Sprints 4–5).

Regras (validadas no servidor):
- `type` obrigatório (`gauge` | `counter`). Counters vão crus; deltas, resets e taxas são calculados na consulta (`increase()`/`rate()` no MetricsQL).
- `instanceRef` precisa pertencer ao agente autenticado.
- Escopo (T-121): cada métrica do catálogo é de banco (`scope: instance`, `db_*`, só em `items`) ou do servidor (`scope: host`, `host_*`, só em `host`). No escopo errado → `422 TELEMETRY_INVALID` com `scope_mismatch`. Métricas `host_*` com rótulo (`mount`, `device`, `interface`) têm teto de 20 séries por servidor em cada item (`HOST_SERIES_PER_METRIC`, provisório). Lote com `host` e recurso `host_metrics.collect` desligado → `403 ENTITLEMENT_FEATURE_LOCKED`. Séries do servidor gravadas com `organization_id`, `agent_id` e `collector` injetados, **sem** `instance_id`, `engine` e `environment`; cardinalidade por agente (`telemetry.max_host_series_per_agent`, 1 000 séries em 24 h; excedente descartado e contado em `droppedSamples`); idempotência pelo mesmo recibo `(agent_id, batch_id)`. A config remota traz `hostMetrics: { enabled: true, intervalSeconds: 60 }` (limitado pelo mínimo da política) quando o recurso está liberado; sem ele, o campo não vem.
- Métrica, tipo, unidade e labels conferidos contra o catálogo `METRIC_CATALOG` de `@advisor/contracts` (`validateMetricSample`, T-50).
- Labels: whitelist por métrica no catálogo; labels reservados (`organization_id`, `instance_id`, `engine`, `environment`, `collector`) são **injetados** pelo backend e rejeitados se enviados. Proibido SQL, texto de consulta, parâmetros, session IDs ou dados de negócio em labels.
- Limites: corpo ≤ 1 MiB como trafega (gzip aceito, ≤ 8 MiB descomprimido), ≤ 500 itens e ≤ 5 000 amostras por lote (somando `items` e `host`), 60 lotes por minuto por agente, 10 000 séries por banco em 24 h (excedente descartado e contado em `droppedSamples`). Valores da política piloto (T-33), ajustáveis por configuração.
- Horário: `collectedAt` até 5 min no futuro e 7 dias no passado.
- Idempotência: `batchId` único por agente (`ingestion_batches`) + deduplicação nativa do VictoriaMetrics para amostras repetidas (T-36).

---

## 3. API ↔ Worker (BullMQ / Redis)

| Fila | Produtor | Consumidor | Payload (resumo) | Garantias |
|---|---|---|---|---|
| `notifications.email` | api, worker | worker | `{ template, to, locale, data, orgId? }` | retry exponencial, DLQ |
| `diagnostics.evaluate` | worker (agendador, T-80) | worker | `{ orgId, instanceId, windowEnd (ISO), ruleSetVersion }` (`diagnosticsJobSchema`) | job id determinístico `diag-<instanceId>-<windowEnd ms>`; 3 tentativas exponenciais |
| `ai.explain` | api | worker | `{ orgId, findingId, requestedBy, promptVersion }` | timeout, fallback, cota consumida antes |

**Cobrança não usa fila do BullMQ** (T-142, T-143): o worker lê `billing_events`, as passagens por tempo e os avisos direto do PostgreSQL, e o acesso é recalculado na mesma transação.

Regras: payload contém **IDs**, nunca dados sensíveis; todo job carrega `orgId` e o worker reabre o `TenantContext` a partir dele (o job é produzido apenas pelo backend). Chaves Redis prefixadas `adv:{orgId}:...`.

## 4. Backend ↔ VictoriaMetrics

- Escrita: `POST /api/v1/import` (JSON lines) apenas pelo módulo `telemetry`.
- Leitura: apenas via `MetricsQueryService`, que recebe consulta estruturada (métrica, filtros permitidos, janela, step) e monta MetricsQL com `organization_id` e `instance_id` injetados; consulta livre vinda do frontend **não existe**. Implementado em E10-02 (T-57): `rawSeries({ orgId, instanceId }, { metrics, startMs, endMs })` exporta amostras cruas (`/api/v1/export`) para o rule engine, depois de conferir o banco sob RLS.
- Janela: até 24 h, amostras cruas; 7 e 30 dias, a última amostra de cada passo (`last_over_time`, no máximo 2.000 pontos por série), sem média nem interpolação (T-129).
- Janela limitada pelo `retention_days` do entitlement.

## 5. Backend ↔ LLM

Porta `LlmProvider.complete({ model, system, messages, responseSchema, timeoutMs, metadata })`. Provedor definitivo **[PENDENTE]**; adapter `fake` determinístico para testes.

Resposta validada contra o schema do §12.3 do documento mestre:

```ts
{
  summary: string;
  probable_causes: { cause: string; confidence: 'low'|'medium'|'high'; evidence_refs: string[] }[];
  confidence: 'low'|'medium'|'high';
  evidence: { ref: string; description: string }[];   // refs devem existir no contexto enviado
  impact: string;
  recommended_actions: { action: string; risk: 'low'|'medium'|'high'; requires_dba_approval: true }[];
  risk: 'low'|'medium'|'high';
  requires_dba_approval: boolean;
  missing_information: string[];
}
```

Resposta inválida ou que cita evidência inexistente → descartada, registrada em `ai_request_logs` e o usuário vê a explicação determinística do template do finding.

## 6. Gateway ↔ API (webhooks)

`POST /api/v1/webhooks/:provider` → confere a assinatura sobre o corpo exato recebido (inválida → `401`, nada é gravado; provedor que não é o configurado → `404`) → grava o evento normalizado em `billing_events` (único por provedor e id) → `200` → o worker aplica (T-143). O redirect de sucesso do checkout nunca ativa assinatura.
