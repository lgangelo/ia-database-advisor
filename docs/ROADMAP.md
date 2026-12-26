# ROADMAP — Backlog executável, critérios de aceite e Sprint 1

**Status:** proposta para aprovação (v0.1 — 2026-12-20)

## 0. Definition of Done (vale para toda tarefa)

Derivada do §27 do documento mestre. Uma tarefa só fecha quando tem:

1. Implementação real (sem mock não identificado).
2. Contrato em `packages/contracts` (quando houver interface).
3. Autorização validada no backend + teste de isolamento multi-tenant (quando acessa dado de tenant).
4. Testes automatizados passando em CI (unitário + integração contra PostgreSQL/Redis reais).
5. Erros tratados com `problem+json` e `code` estável.
6. Logs estruturados sem segredos.
7. Documentação atualizada (este diretório `docs/`).
8. Evidência registrada no PR: comandos executados e resultado.

Tamanho de tarefa: ≤ 2 dias. Maior que isso → quebrar.

---

## 1. Sprint 1 — Fundação SaaS (2 semanas)

**Objetivo:** monorepo funcional, infraestrutura local, autenticação, organizações, memberships, RBAC e isolamento multi-tenant comprovado por testes.

**Fora da Sprint 1 (explicitamente):** billing, payments, entitlements, agente Go, VictoriaMetrics em uso, telas de produto além de login/cadastro/organização, site de marketing além do esqueleto.

**Pré-requisitos (ação do usuário):** aprovar ADR-0001 a ADR-0005 e as propostas de [DECISIONS.md](DECISIONS.md) §2; instalar Docker e Go na máquina de desenvolvimento (hoje ausentes); definir onde o código será versionado (git remoto) e o CI.

| ID | Tarefa | Depende de | Critérios de aceite | Testes |
|---|---|---|---|---|
| S1-01 | Monorepo: pnpm workspaces + Turborepo, TS strict, ESLint/Prettier, tsconfig base, `.editorconfig`, `.nvmrc` | — | `pnpm install && pnpm build && pnpm lint && pnpm test` verdes num clone limpo | pipeline executa sem erro |
| S1-02 | Lint de fronteiras entre pacotes (regras de ARCHITECTURE §3.1) | S1-01 | import proibido (ex.: `payments` → `entitlements`) falha o lint | teste com fixture de import proibido |
| S1-03 | `infrastructure/docker/compose.dev.yml`: PostgreSQL, Redis, VictoriaMetrics, Traefik v3 (rotas `api.localhost`, `app.localhost`) | — | `docker compose up` sobe tudo com healthchecks verdes; VM/PG/Redis não expostos via Traefik | script `infra:check` valida healthchecks |
| S1-04 | `packages/config`: carregamento e validação de env com schema; falha rápida | S1-01 | app não sobe com env inválido e mostra a variável faltante | unitário |
| S1-05 | `packages/core`: erros de domínio, UUIDv7, clock injetável, logger pino com redaction de campos sensíveis | S1-01 | log de objeto com `password`/`token`/`secret` sai mascarado | unitário |
| S1-06 | `packages/database`: cliente, migrations, papéis `advisor_migrator`/`advisor_app`, helper `withTenant(ctx, fn)` que faz `SET LOCAL app.org_id` | S1-03 | migrations sobem e descem; `advisor_app` sem `BYPASSRLS` | integração: consulta sem `app.org_id` retorna 0 linhas |
| S1-07 | Migration Camada 1 (users, sessions, email_verification_tokens, organizations, memberships, invitations, audit_logs) + RLS | S1-06 | DDL conforme DATABASE_MODEL §2; `advisor_app` sem UPDATE/DELETE em audit_logs | integração: RLS bloqueia leitura cruzada; UPDATE em audit_logs falha |
| S1-08 | `apps/api` esqueleto NestJS: filtro problem+json, requestId, logging, `/health/live`, `/health/ready`, OpenAPI gerado, CORS, helmet, rate limit (Redis) | S1-04, S1-05 | `/health/ready` falha se PG ou Redis caem; OpenAPI publicado em dev | e2e (supertest) |
| S1-09 | `packages/auth` + controllers: register, verify-email, login, refresh (rotação + detecção de reuso), logout, `/me`; argon2id; bloqueio progressivo; CSRF | S1-07, S1-08 | fluxos de API_CONTRACTS §1.2; refresh reutilizado revoga a família; nenhuma resposta permite enumerar e-mails | unitário + e2e de cada fluxo e dos casos de erro |
| S1-10 | Porta de e-mail + adapter de desenvolvimento (grava no log/arquivo) e fila `notifications.email` | S1-08 | e-mail de verificação enfileirado e "entregue" pelo adapter de dev; sem provedor real (**[PENDENTE]**) | integração com Redis real |
| S1-11 | `apps/worker` esqueleto: NestJS application context + BullMQ, graceful shutdown, DLQ | S1-10 | job com falha vai para DLQ após N tentativas; SIGTERM conclui job em andamento | integração |
| S1-12 | `packages/organizations`: criar org (criador = owner), listar, detalhar, atualizar; `TenantGuard` (404 para não-membro) | S1-09 | criar org exige e-mail verificado; slug único | unitário + e2e |
| S1-13 | Memberships e convites: convidar, aceitar, mudar papel, remover; invariante "≥ 1 owner" | S1-12 | admin não promove a owner; último owner não pode sair | unitário + e2e |
| S1-14 | RBAC: matriz de DATABASE_MODEL §2.1 em código + decorator `@Can(action)` | S1-12 | toda rota de org declara ação; rota sem declaração falha no teste de cobertura de rotas | teste que varre rotas registradas + matriz papel × ação |
| S1-15 | `packages/audit` + gravação em: login, falha de login, criação de org, convite, mudança de papel, remoção | S1-07 | eventos gravados com actor, alvo, requestId, sem segredos | integração |
| S1-16 | **Suíte de isolamento multi-tenant**: duas orgs, todos os endpoints de org × todos os papéis; variante com filtro da aplicação desligado (só RLS) | S1-12..S1-15 | zero acesso cruzado; suíte obrigatória em CI | e2e dedicado |
| S1-17 | `apps/app` (Next.js): login, cadastro, verificação de e-mail, criar/selecionar organização, lista de membros; cliente HTTP tipado a partir de `packages/contracts` | S1-09, S1-12 | fluxo completo funciona contra a API local via Traefik | e2e de browser (Playwright) no fluxo feliz + erro de login |
| S1-18 | `apps/marketing` (Next.js) esqueleto: layout, Home placeholder **identificada como placeholder**, links para `app/login` e `app/register` | S1-01 | build e deploy local via Traefik | smoke test |
| S1-19 | CI: install, lint, typecheck, unit, integração com serviços PG/Redis, isolamento, build | S1-01..S1-16 | PR não pode ser mergeado com etapa vermelha | — |
| S1-20 | Docs: README de setup, atualização de ARCHITECTURE/DATABASE_MODEL/API_CONTRACTS com o que foi implementado, `docs/SECURITY.md` inicial (auth, sessões, RLS) | todas | um dev novo sobe o ambiente seguindo só o README | revisão manual |

**Critério de saída da Sprint 1** (§25 Épico 01): um usuário se cadastra, verifica e-mail, cria organização, convida outro usuário com papel; e a suíte S1-16 prova que nenhuma organização acessa dados de outra — tudo rodando localmente via Docker + Traefik e em CI.

**Sprint 1 concluída (2026-12-20):** critério de saída atendido na VM, com o fluxo pelo Traefik e a suíte S1-16 passando.

**Demonstração da sprint:** gravação do fluxo + saída do CI + relatório da suíte de isolamento.

---

## 2. Backlog por épico (tarefas pequenas)

Formato: `ID — tarefa → critério de aceite principal`. Testes seguem a DoD (§0). Itens marcados **⛔** dependem de decisão pendente.

### Épico 01 — Fundação SaaS (Sprint 1 + Sprint 2)
Sprint 1 acima. Sprint 2:
- E01-21 — Reset de senha → token uso único, expira, invalida sessões.
- E01-22 — Gestão de sessões (listar/revogar dispositivos) → revogação imediata no próximo refresh.
- E01-23 — Encerramento de organização → acesso bloqueado na hora, dados apagados após 30 dias (D-12), auditado.
- E01-24 — Observabilidade base da plataforma (métricas HTTP/filas do próprio sistema no VM interno) → latência e backlog visíveis.
- E01-25 — Imagens Docker de produção (api, worker, app, marketing) + compose de staging → build reprodutível.
- E01-26 — MFA (TOTP) → **[APROVAR escopo — não está no documento mestre]**.

### Ajustes de interface do app (anotados para revisar)
- UI-01 — Página Organizações: criar organização só aparece no fim da página, abaixo das encerradas → ação "Nova organização" no topo (botão no cabeçalho que abre o formulário) e lista de encerradas por último. Anotado pelo responsável em 2026-12-20. **Feito** (2026-12-21): botão no cabeçalho, formulário no topo (aberto direto sem organizações ou por `#nova`), encerradas por último.
- UI-02 — Página Organizações: mostrar o status de cada organização (Ativa / Encerrada) nos cards e na lista, para não depender só da seção "Organizações encerradas". Anotado pelo responsável em 2026-12-21. **Feito em 2026-12-24:** chip de status (Ativa, Suspensa, Encerrada; texto, não só cor) nos cards e coluna Status na lista de encerradas.

### Épico 02 — Site comercial
- E02-01 Design system base em `packages/ui` (tokens provisórios) → ⛔ identidade visual definitiva; usar tema neutro configurável.
- E02-02..08 Páginas Home, Plataforma, Recursos, Bancos (SQL Server/PostgreSQL/Oracle), Segurança, FAQ, Sobre → conteúdo original, responsivo, Lighthouse ≥ 90.
- E02-09 Preços lendo `GET /public/plans` → nada hard-coded; ⛔ preços.
- E02-10 SEO técnico (sitemap, robots, metadados, OG) → validado por ferramenta de SEO.
- E02-11 Analytics + eventos de conversão → ⛔ ferramenta de analytics; consentimento LGPD.
- E02-12 Demo fictícia com banner "dados fictícios" permanente → nunca usa API real.
- E02-13 Blog (MDX) → ⛔ termos/política de privacidade dependem do jurídico.

> **Épicos 03 a 07, estado em 2026-12-26:** a base está pronta em código e testada com a simulação
> (T-140 a T-146, [BILLING.md](BILLING.md)). **Prontos:** E03-01 a E03-06, E04-02, E04-03, E04-05,
> E04-06, E05-02 a E05-05, E06-01, E06-02 e E06-04, E07-01, E07-03 e E07-04. **Em parte:** E04-04
> (mesma transação no lugar do evento), E04-07 (troca só na próxima fatura, P-51), E04-08 (fatura sem
> documento fiscal, P-16), E06-05 (sem IA, usuários e exportação) e E07-02 (sem escolha de método).
> **Faltam:** E03-07, E03-08, E04-01, E05-06 a E05-09, E06-03 e E06-06. Contratação desligada
> por padrão; nenhuma cobrança real é possível.

### Épico 03 — Catálogo e trial
- E03-01 Tabelas de catálogo + seed via dados → nenhuma referência a nome de plano no código (lint).
- E03-02 Publicação de PlanVersion imutável → alterar versão publicada falha.
- E03-03 `GET /public/plans` → só versões vigentes.
- E03-04 Trial: `trial_grants` + início ao criar org (ou por escolha) → 1 trial por org; 7 dias; sem cartão.
- E03-05 Expiração de trial (job `billing.lifecycle`) → `TRIALING → EXPIRED` exatamente uma vez.
- E03-06 Avisos de expiração (D-3, D-1, D0) → enfileirados uma vez por marco.
- E03-07 Admin de planos (interno) → ⛔ quem opera o backoffice.
- E03-08 Sinais anti-abuso de trial → ⛔ política.

### Épico 04 — Billing
- E04-01 Customer (dados fiscais criptografados) → ⛔ campos fiscais exigidos (NF-e?).
- E04-02 Máquina de estados de Subscription como função pura + tabela de transições → 100% das transições testadas; transição inválida rejeitada.
- E04-03 SubscriptionHistory + audit em toda transição.
- E04-04 Evento `subscription.changed` (outbox transacional) → nenhum evento perdido se o processo cair.
- E04-05 Inadimplência e tolerância → ⛔ prazo; parametrizável.
- E04-06 Cancelamento imediato × fim de período.
- E04-07 Upgrade / downgrade preservando versão contratada → ⛔ regra de proporcionalidade.
- E04-08 Invoice → ⛔ emissão fiscal.

### Épico 05 — Gateway e webhooks
- E05-01 Relatório comparativo Mercado Pago × Asaas × Stripe (PIX, PIX Automático, recorrência em cartão, webhooks, sandbox, taxas) → entregue para decisão ⛔. **Pronto:** [comparação](pesquisas/gateway-de-pagamento.md), aguardando a escolha.
- E05-02 Interface `PaymentProvider` + adapter `fake` → billing testável sem gateway.
- E05-03 Endpoint `/webhooks/:provider` com verificação de assinatura → assinatura inválida = 401 e nada persistido.
- E05-04 Persistência + idempotência de BillingEvent → evento repetido processado uma vez.
- E05-05 Processor `payments.webhook` com retry + DLQ.
- E05-06 Adapter do gateway escolhido (sandbox) → ⛔.
- E05-07 PIX avulso / PIX Automático / cartão → ⛔ capacidades do gateway.
- E05-08 Reembolso; E05-09 Reconciliação diária → divergência gera alerta interno.

### Épico 06 — Entitlements
- E06-01 Catálogo de features e limites (chaves do §16) em `packages/contracts`.
- E06-02 `EntitlementSnapshot` derivado de assinatura + PlanVersion → recalculado em `subscription.changed`.
- E06-03 `check(feature)` e `consume(limit, n)` atômico → teste concorrente: 50 requisições paralelas nunca excedem o limite.
- E06-04 Erros distintos `FEATURE_LOCKED` × `LIMIT_EXCEEDED`.
- E06-05 Aplicar em instâncias, agentes, IA, usuários, exports.
- E06-06 Retenção → `retention_days` aplicado nas consultas de métricas.

### Épico 07 — Checkout
- E07-01 CheckoutSession (criação, retomada, expiração) com `Idempotency-Key`.
- E07-02 Fluxo UI plano → cadastro → org → método → aguardando confirmação.
- E07-03 Estados sucesso/pendente/falha dirigidos por webhook, nunca por redirect.
- E07-04 Gestão de assinatura no app (ver, cancelar, reativar, trocar plano).
- **Checkout de produção desligado por flag até E04–E06 validados.**

### Épico 08 — Onboarding
- E08-01 Checklist derivado de estado real (não marcado à mão) → "agente registrado" ≠ concluído; conclusão = primeira coleta válida. Código pronto (T-106), Aguardando VM.
- E08-02 Seleção de engine + instruções por engine (permissões mínimas por engine/versão) → versões da D-17. Código pronto (T-106), Aguardando VM.
- E08-03 Geração de enrollment token pela UI → reutiliza endpoint de agentes.
- E08-04 Status ao vivo (agente, conexão, erros de permissão, última coleta). Código pronto (T-106), Aguardando VM.
- E08-05 Retomada de fluxo interrompido. Código pronto (T-106), Aguardando VM.
- Gestão de bancos na interface (adicionar a qualquer momento, editar, remover). Código pronto (T-111), Aguardando VM. Pendências: mover banco entre agentes, expurgo de séries de banco removido.

### Épico 09 — Agent Gateway e agente Go
- E09-01 Schemas JSON do agente + geração TS/Go + fixtures compartilhadas.
- E09-02 Enrollment (token uso único, TTL) + credencial individual + revogação.
- E09-03 Autenticação HMAC de requests + anti-replay.
- E09-04 Heartbeat e status do agente.
- E09-05 Config remota com limites de intervalo.
- E09-06 Ingestão de telemetria → VM com labels injetados, limites, idempotência.
- E09-07 Agente: esqueleto Go (config, logging sem segredos, scheduler com jitter, graceful shutdown).
- E09-08 Agente: buffer persistente (SQLite Go puro) com limite de tamanho e descarte controlado → sobrevive a restart e a 24 h sem rede.
- E09-09 Agente: transporte com retry, backoff, circuit breaker.
- E09-10 Adapter SQL Server com scripts próprios (sessões, requests, waits, locks/bloqueios, tamanho/crescimento, Query Store quando habilitado, deadlocks via `system_health`) → **primeiro adapter (D-04)**. SQL Server: código pronto (T-60, T-64), ✔ validado na VM (07c2764). Estado dos bancos, desempenho, latência, memória, CPU, log e volumes (T-149, T-150): código pronto, Aguardando CI e VM.
- E09-11 Spike Oracle: `go-ora` × `godror` → relatório e decisão. ✔ `go-ora` (T-103, [relatório](pesquisas/oracle-driver-e-conteiner.md)); contêiner de teste 26ai Free (T-104).
- E09-12 Adapter Oracle com scripts próprios: `V$SESSION`, `V$SQL`, `V$SYSTEM_EVENT`, `V$SYSSTAT`, `V$LOCK`, tablespaces, CDB/PDB; **amostragem própria de sessões** no lugar de ASH (D-02) → ⛔ política RAC. Código pronto para instância única, RAC recusado (T-107).
- E09-13 Adapter PostgreSQL (activity, locks, database, tamanho, `pg_stat_statements` opcional, redaction) → segundo adapter (D-14: antes do Oracle). Código pronto (T-68, T-69), ✔ validado na VM (a539751).
- E09-14 Detecção de capabilities e diagnóstico de permissões por engine. SQL Server e PostgreSQL: código pronto, ✔ validado na VM (07c2764).
- E09-15 mTLS (CA interna, CSR, rotação) → ⛔ ADR específica.
- E09-16 Binário assinado, versionamento semântico, canal stable/beta. Pipeline de assinatura e verificação pronto (`scripts/signing/`, T-70, ADR-0006) e workflow manual `release-agent.yml` (T-112), primeira release só Linux → ⛔ segredos do Environment `release` e primeiro ensaio; chave atual provisória (D-21), a definitiva bloqueia o primeiro cliente (P-34); Windows espera o certificado (P-25). Canal stable/beta: só o sufixo de pré-release por enquanto.
- E09-17 Testes de resiliência (rede instável, banco caído, restart). Código pronto (transporte, buffer, coletor PostgreSQL, DB-010 com o que o agente manda na queda do banco; e2e com a api do compose parada no meio), Aguardando VM.
- E09-18 Pré-cadastro do agente no app + geração dos comandos de instalação Linux/Windows com token de uso único → comando expira e não pode ser reutilizado.
- E09-19 `install.sh` (systemd, usuário sem root, verificação de assinatura) → instala e conecta numa VM limpa Ubuntu/RHEL com um comando.
- E09-20 `install.ps1` + serviço Windows (conta virtual) → instala e conecta numa VM limpa Windows Server com um comando.
- E09-21 Pacotes `.deb`/`.rpm`/`.msi` para ambientes sem `curl | bash`.
- E09-22 `advisor-agent db add` (credencial local, DPAPI no Windows) + teste de conexão e de permissões com o GRANT faltante exato. Código pronto para SQL Server (T-63), ✔ validado na VM (07c2764).
- E09-23 Scripts de usuário de monitoramento por engine/versão em `agent/scripts/grants/`, testados contra contêineres. SQL Server: código pronto (T-65), ✔ validado na VM (07c2764).
- E09-24 Guarda de licenciamento: teste em CI que falha se qualquer script do agente referenciar objeto de pack pago (lista negada em `agent/scripts/licensing/denylist.txt`).
- E09-25 Métricas do sistema operacional do servidor (D-22, T-121): CPU, carga, memória, swap, sistemas de arquivos, disco e rede. Linux primeiro, Windows depois → visíveis na página do servidor, sem privilégio novo para o agente. Plataforma com código pronto: contrato e catálogo (d1f1249), ingestão por agente, consulta, recurso `host_metrics.collect`, config remota e página do servidor (T-121). **Agente Linux: código pronto, Aguardando VM** (`agent/internal/hostmetrics`; passo `host_metrics_isolated` do `vm-test.sh`); nunca rodou num Linux.

### Épico 10 — Métricas e Dashboard
- E10-01 Catálogo de métricas normalizadas (nome, tipo, unidade, labels permitidos, engines). ✔ código pronto (T-50).
- E10-02 `MetricsQueryService` com escopo de tenant → teste de isolamento no VM. Código pronto (T-57), ✔ validado na VM (a539751).
- E10-03 Dashboard por instância (sessões, locks, waits, capacidade, coletores, cobertura). Código pronto (T-97); API ✔ validado na VM (07c2764) (passo `dashboard_flow`); a tela não tem teste automatizado na VM.
- E10-04 Dashboard global. Código pronto (T-106), Aguardando VM.
- E10-05 Retenção e agregação (vmalert → VM de longa retenção) → ⛔ política por plano.
- E10-06 Widgets padronizados (número com tendência, série temporal, top N, mapa de calor de waits, lista de achados) lendo só do `MetricsQueryService` → todo widget respeita tenant, intervalo e permissão; nenhum lê o VictoriaMetrics direto do navegador. Código pronto (T-97), Aguardando VM; a grade personalizável fica no E10-08.
- E10-07 Painéis prontos por papel (DBA, desenvolvedor, gestor) montados com os mesmos widgets → legíveis sem configuração. Código pronto (T-115), Aguardando VM: `/orgs/[orgId]/paineis`, com o painel de gestão sem jargão.
- E10-08 **Painéis personalizáveis**: arrastar, redimensionar, adicionar e remover widgets numa grade; salvar por usuário e compartilhar na organização → layout salvo como JSON versionado e validado por schema; teclado e leitor de tela conseguem mover os widgets. Código pronto (T-115; bibliotecas em D-19), Aguardando VM (migration `0010_panels.sql`).
- E10-09 Filtros globais do painel (instância, intervalo, ambiente) e link compartilhável do painel. Código pronto (T-115), Aguardando VM: `?banco=&ambiente=&intervalo=` no painel global e `?intervalo=` na página do banco; filtro aplicado no servidor.
- E10-10 Limite de widgets e painéis por organização via Entitlements (sem nome de plano no código). Código pronto (T-115), Aguardando VM: `panels.max` e `panels.max_widgets`, valores técnicos.
- E10-11 Tela "Últimas coletas" (D-22): cada métrica com último valor, horário, coletor, situação e motivo da falta, com busca e histórico → responde "coletou ou não, e por quê" sem abrir log. Código pronto (T-120), Aguardando VM: `/orgs/:id/coletas`, filtros na URL, estado dos coletores, histórico de 15 min a 24 h; métricas de servidor (T-121) entram como segundo tipo de alvo.
- E10-12 Visão geral para quem já monitora: situação em uma frase, o que olhar primeiro em linguagem comum (com o nome técnico ao lado) e cada banco. Só reorganiza achados e métricas existentes, sem limiar novo; falta de dado nunca aparece como saúde. Antes da primeira coleta, continua a lista de próximos passos. Código pronto (`apps/app/src/lib/summary.ts`), Aguardando VM.
- E10-13 Achado em linguagem comum: significado e ação primeiro, parte técnica recolhida, horário local, nomes e unidades legíveis (também no laudo); DB-006 dominada por lock aponta para a DB-002 aberta no mesmo banco. Só apresentação (`apps/app/src/lib/finding-text.ts`): regra, limiar e evidência gravada não mudam. Código pronto, Aguardando VM.
- E10-14 Achado de bloqueio mostra quem o causa: número da sessão, usuário, programa e tempo com a transação aberta (T-123). Feito para PostgreSQL e SQL Server; Oracle depois.
- E10-15 Gráficos do que já é coletado (T-129): movimento, cache, disco, conflitos, consultas mais pesadas, tabelas e índices, crescimento com previsão, períodos de 7 e 30 dias, comparação com o período anterior e problemas marcados. Código pronto, Aguardando VM.
- E10-16 Painel Gestão para quem decide (T-132): risco, prazo, tendência, backup, dia a dia e espaço em 7 ou 30 dias, com a mesma situação da Visão geral. Código pronto, Aguardando VM.
- E10-17 Consultas personalizadas com modelo YAML (P-35). Desenho pronto, aguardando decisão.
- E10-18 Banco do produto pronto para crescer (T-133): índices, consultas, agenda e expurgo sem limite silencioso, com teste que cobra índice em toda consulta. ✔ Validado na VPS (157dac0). Sessões e códigos vencidos há mais de 30 dias são apagados (T-134).
- E10-19 Problema com passos, atualização sozinha e prova de encerramento; situação no topo do banco e do servidor (T-147). Código pronto, Aguardando VM.
- E10-20 Navegação sem recarregar, causa e efeito num problema só na Visão geral, copiar resumo e abrir o banco no período do problema (T-151). Código pronto, Aguardando VM.
- E10-21 Gráficos do SQL Server com a coleta nova (T-150): comandos, vida útil da página, latência de disco, log, memória, volumes e bancos fora do ar. Cada cartão só aparece no motor que coleta a métrica. Código pronto, Aguardando VM.
- E10-22 Busca, situação, ordem e páginas em Servidores, Bancos, Painel geral e Diagnósticos (T-153). Código pronto, Aguardando VM.
- E10-23 Primeiros passos numa tela só, mensagem para quem cuida do servidor, convite com prévia, senha visível e reenvio da confirmação (T-154). Código pronto, Aguardando VM.
- E10-24 `db setup` oferece acrescentar a linha do agente no `pg_hba.conf` (T-155). Código pronto, aguarda VM e a versão 0.3.1 do agente.
- E10-26 `db setup` do SQL Server e do Oracle, no Linux e no Windows (T-156). Código pronto, aguarda VM, um Windows com SQL Server e a versão 0.4.0 do agente.
- E10-27 `db setup` do PostgreSQL que pede senha no acesso local (T-157). Código pronto, aguarda VM e a versão 0.4.0 do agente.
- E10-25 Banco que nunca mandou dados mostra o que falta (instalar o agente, agente sem sinal ou ligar o banco) e o comando, na própria tela. Código pronto, Aguardando VM.
- E10-28 Janela de manutenção por banco ou servidor, única ou semanal, com fuso (T-158). Código pronto, Aguardando VM.
- E10-29 Limite diário de e-mails de alerta por organização e por pessoa, com resumo no dia seguinte (T-159). Código pronto, Aguardando VM; os números dependem de P-64.
- E10-30 Canal Microsoft Teams por webhook dos Fluxos de trabalho, com endereço cifrado e teste (T-160, T-161). Código pronto, Aguardando VM e um teste num Teams de verdade.
- E10-31 Menu em grupos (T-163) e vocabulário comum com o termo técnico ao lado (T-164,
  [GLOSSARIO](GLOSSARIO.md)). Código pronto, Aguardando VM.
- E10-32 Tabelas em cartões no celular e borda dos campos com contraste (T-165) e diálogo único das
  ações perigosas (T-166). Código pronto, Aguardando VM.
- E10-33 Resumo do mês para gestores: tempo no ar, problemas, tempo até resolver, backup, espaço, três pontos de atenção com o que fazer, comparação e o que faltou de dado; seletor de mês e impressão em A4 (T-167 a T-169). Código pronto, Aguardando VM.
- E10-34 E-mail do resumo do mês, opcional e desligado por padrão, só com o link (T-170). Código pronto, Aguardando VM com SMTP.
- E10-35 Coleta do RMAN, do banco de reserva e das rotinas do Oracle (T-171, T-172, T-175). Código pronto, aguarda CI (Go), VM e nova versão do agente. Banco DR alimentado por script próprio: P-72.
- E10-36 "Backup e DR" na página do banco Oracle: resposta em uma frase, fluxo, o que foi conferido e gráfico da defasagem (T-174). Código pronto, Aguardando VM.
- E10-37 "Rotinas" na página do banco Oracle, com as que falharam ou atrasaram primeiro (T-174). Código pronto, Aguardando VM. SQL Server Agent: P-74.
- E10-38 Texto das consultas mais pesadas, opcional, desligado por padrão e sem os valores digitados, nos três bancos (D-25, T-176 a T-179). Código pronto, aguarda CI do Go, VM e a versão 0.5.0 do agente.
- E10-39 Gráficos mais informativos nas páginas do banco e do servidor (T-180): valor de agora em destaque, tabela de agora, mínimo e máximo, áreas, limite tracejado e esperas empilhadas por motivo. Código pronto, Aguardando VM.

**Viabilidade dos painéis personalizáveis (E10-08), avaliada em 2026-12-20: viável, sem mudar a arquitetura.**
- Os dados já passam por um único ponto com escopo de tenant (`MetricsQueryService`, E10-02); um widget é só uma consulta do catálogo (E10-01) com parâmetros validados. A personalização não abre acesso novo aos dados.
- O layout é um documento JSON pequeno (posição, tamanho e configuração de cada widget) numa tabela com RLS, como as demais.
- Ordem sugerida: E10-06 e E10-07 primeiro (painéis fixos e bons, que já resolvem a leitura fácil); E10-08 só depois que os widgets estiverem estáveis, para não personalizar algo que ainda muda.
- Precisa de decisão (P-30): biblioteca de gráficos (ex.: uPlot ou Apache ECharts) e de grade arrastável (ex.: `react-grid-layout` ou `dnd-kit`). Todas são de código aberto e servidas pelo próprio app, sem CDN; a escolha vai com comparação de tamanho, acessibilidade e licença.

### Épico 11 — Intelligence Engine
- E11-01 Rule engine (definições versionadas, avaliação por janela) + DB-010 (falha de coleta) primeiro. ✔ código pronto (T-51..T-53).
- E11-02..10 DB-001…DB-009, uma por tarefa, cada uma com fixtures de séries temporais (positivo, negativo, borda, dados ausentes). DB-001: ✔ código pronto (T-54). DB-002: ✔ código pronto (T-55). DB-003: ✔ código pronto (T-84). DB-004: ✔ código pronto (T-56). DB-005: ✔ código pronto (T-85). DB-006: ✔ código pronto (T-86; PostgreSQL desde a v2, com a métrica de T-98; Oracle desde a v4, T-107). DB-007: ✔ código pronto (T-89; Oracle desde a v3). DB-008: ✔ código pronto (T-88). DB-009: ✔ código pronto, só PostgreSQL (T-87). No SQL Server, DB-009 e o uso de índices existentes aguardam a permissão de metadados ([DIAGNOSTICS.md](DIAGNOSTICS.md) §6).
- DB-012 Tablespace quase cheia (Oracle; regra nova aprovada pelo responsável). ✔ código pronto (T-108): 85%/97% (padrões do Oracle), histerese em 80%, projeção de quando enche, TEMP e UNDO fora pelo rótulo `contents="permanent"`, que o coletor envia desde c1c2ad9. Ainda não rodou contra um Oracle real (passo Oracle do vm-test). Conjunto de regras v16.
- DB-013 Banco sem backup recente (SQL Server, T-131; backup por script no PostgreSQL e no Oracle, T-135; RMAN no Oracle, T-173). Código pronto, Aguardando VM.
- DB-016 Banco fora do ar dentro da instância (SQL Server; T-149). Código pronto, Aguardando VM. Regras para disco, log e latência: P-62.
- DB-017 Banco de reserva defasado e DB-018 Rotina agendada com falha ou atrasada (Oracle; T-174). Código pronto, Aguardando VM. Limites provisórios: P-73.
  - Backup por script na cron, PostgreSQL e Oracle (P-36, T-135): comando na frente do script, com descoberta no cron. Código pronto, Aguardando VM e nova versão do agente. Faltam as fontes arquivo/log e registro da ferramenta (pgBackRest, Barman, RMAN).
  - Descoberta de bancos na máquina do agente (P-38). Desenho pronto, aguardando decisão.
- DB-014 Disco enchendo e DB-015 Servidor sem folga (T-148), com aviso, gráfico, Visão geral, página do servidor e laudo. Conjunto de regras v23. Código pronto, Aguardando VM (consultas novas só testadas com banco falso). Só Linux, até o agente Windows coletar o servidor. Faltam: servidor sem banco (P-56), inodes.
- E11-11 Deduplicação e lifecycle (resolução automática só com evidência). Código pronto (T-58, T-59), ✔ validado na VM (a539751).
- DB-010 v3 (T-110): intervalo efetivo por coletor (ciclo rápido/lento, mapa conferido contra o agente), carência para banco ou agente novo, buffer em trânsito não abre silêncio; simulação de 24 h com jitter sem falso positivo. DB-007 v4 e DB-012 v2 aceitam ciclo lento acima de 5 min. Conjunto de regras v17. Ainda não rodou na VM.
- E11-12 Baseline histórica. ✔ código pronto (T-105): janelas comparáveis (mesma hora e dia da semana; dias anteriores como reserva), mediana, cálculo no worker com cache por hora; DB-005 v2, DB-006 v3 e DB-007 v2 usam, com o limiar fixo como piso; conjunto de regras v14. Ainda não rodou na VM.
- Laudo técnico exportável v1 (D-06, Sprint 6). Código pronto (T-114): por banco e período (24 h, 7 e 30 dias), com identificação, resumo para gestor por regras, cobertura e lacunas, disponibilidade, achados com evidência e versão da regra, capacidade e limitações. Página de impressão A4 no app (o navegador salva o PDF), acessível pelo painel do banco, e `GET .../instances/:id/report` auditado. Impressão conferida com 0, 1 e 100 achados e textos longos (Edge, HTML de teste). PDF no servidor depende da biblioteca, pendente do responsável. Aguardando VM.
- E11-13 Health Score versionado com cobertura → ⛔ regra para dimensões ausentes (I-12).
- E11-14 Correlação; E11-15 Feedback.

### Épico 12 — AI Advisor
- E12-01 Porta LLM + adapter fake → ⛔ provedor.
- E12-02 Montagem de contexto a partir de finding/evidências + redaction (com testes de vazamento).
- E12-03 Schema de resposta + validação + checagem de referências de evidência.
- E12-04 Proteção contra prompt injection (conteúdo de banco delimitado como dado; testes com payloads adversariais).
- E12-05 Cota/custo por organização via entitlements; timeout; fallback para explicação determinística.
- E12-06 Chat contextual.

### Épico 14 — Avisos de problema (D-23)
- E14-01 Alertas por e-mail e Telegram: abriu, agravou, resolveu; gravidade mínima por destino; agrupamento; teste e estado de entrega na tela. Código pronto (T-127), Aguardando VM. Configuração em [ALERTAS.md](ALERTAS.md).
- E14-02 Microsoft Teams e webhook genérico → novos canais na mesma estrutura.
- E14-03 WhatsApp → ⛔ custo por mensagem e provedor.
- E14-04 Horário de silêncio, filtro por banco e lembrete de problema aberto há muito tempo.

### Épico 13 — Segurança, documentação e lançamento
Documentação de instalação/permissões/segurança, termos e privacidade (⛔ jurídico), particionamento/retenção de auditoria, testes de carga, testes de segurança (OWASP ASVS nível 2 como referência **[APROVAR]**), observabilidade completa, piloto, correções, lançamento.

---

## 3. Sequência de sprints (revisada em 2026-12-20)

Incorpora a pesquisa de mercado ([reports/Pesquisa de mercado AI Database Advisor.md](../reports/Pesquisa%20de%20mercado%20AI%20Database%20Advisor.md)) e as decisões D-01 a D-08 (todas aprovadas) de [DECISIONS.md](DECISIONS.md) §4.

| Sprint | Foco | Resultado verificável |
|---|---|---|
| 1 | Fundação SaaS (§1, sem alteração) | cadastro → org → convite; suíte de isolamento verde |
| 2 | Fechamento do E01 + **site público** com o posicionamento "fim da caixa-preta" (sem preços, sem checkout) | site no ar em staging, CTA leva ao cadastro |
| 3 | Agent Gateway (E09-01..06) + Entitlements "piloto" + **pré-cadastro do agente e comandos de instalação** (E09-18) | o app gera o comando com token de uso único |
| 4 | Agente Go (E09-07..09) + **instaladores Linux e Windows** (E09-19, E09-20) | um comando instala e conecta em VM limpa Linux e Windows |
| 5 | **Coletor SQL Server** com scripts próprios (E09-10, E09-22..24) + dashboard por instância | **primeira coleta ponta a ponta em SQL Server** |
| 6 | Intelligence: DB-010, DB-001, DB-002, DB-004 + **laudo exportável v1** + onboarding (E08) | primeiro finding com evidência e laudo em PDF → **piloto SQL Server pode começar** |
| 7 | **Coletor PostgreSQL** (E09-13) — antecipado em 2026-12-20 (D-14) | coleta e diagnóstico ponta a ponta testados no PostgreSQL da própria VM |
| 8 | AI Advisor (E12) — ⛔ provedor LLM | explicação validada contra evidências |
| 9 | Spike e **coletor Oracle** sem packs (E09-11, E09-12) + DB-011 homologação ERP | três engines coletando; CI prova que nenhum objeto pago do Oracle é usado |
| 10+ | Demais regras, notificações, pacotes `.deb/.rpm/.msi`, E13, lançamento | — |
| Depois | E03 Catálogo/Trial, E04 Billing, E05 Gateway, E07 Checkout | base pronta com simulação ([BILLING.md](BILLING.md)); venda depende de preços, limites e gateway (P-02 a P-06) |

### 3.1 O que muda com o billing adiado (D-01)

- **Entitlements continua existindo como porta** desde a Sprint 3. Todo código que precisa de limite pergunta ao `EntitlementService`, que nesta fase responde com uma política "piloto" lida de configuração. Quando o billing chegar, muda só a fonte da política.
- **Tabelas comerciais:** adiadas em D-01 e criadas depois, na migration 0016, vazias (T-140). Organização sem assinatura continua piloto (T-146).
- **Site público:** "Preços" vira "Planos em breve / Fale conosco"; o CTA leva ao cadastro no app ou à lista de acesso antecipado (P-24).
- **Pilotos:** a pesquisa recomenda pilotos pagos faturados manualmente, para validar disposição a pagar antes de construir o billing. Quando o billing voltar: PIX, boleto e NFS-e automática são requisitos de entrada no B2B brasileiro.

### 3.2 Coleta sem recursos pagos (D-02)

- Todos os scripts de coleta vivem em `agent/scripts/<engine>/<coletor>.sql`, escritos e revisados pela equipe, com versão mínima declarada no cabeçalho.
- **Oracle:** proibido qualquer objeto dos Diagnostics/Tuning Packs (`DBA_HIST_*`, `V$ACTIVE_SESSION_HISTORY`, `V$SQL_MONITOR*`, `DBMS_SQLTUNE`, `DBMS_WORKLOAD_REPOSITORY`, SQL Tuning/Access Advisor). O histórico de atividade vem de **amostragem própria de `V$SESSION`** pelo agente (ex.: a cada 15 s), agregada antes do envio. O agente também lê `control_management_pack_access` só para informar o cliente, nunca para decidir usar pack.
- **SQL Server:** DMVs, Query Store (quando o cliente já tiver habilitado; o agente nunca habilita sozinho) e a sessão `system_health` de Extended Events. Nada que dependa de edição Enterprise.
- **Guarda automática** (E09-24): CI falha se algum script contiver item da lista negada.
- **Testes:** cada script roda contra contêineres oficiais de desenvolvimento (SQL Server Developer, Oracle Free, PostgreSQL) nas versões mínimas suportadas (P-27).

### 3.3 Instalação em 2–3 cliques (D-03)

Fluxo e regras de segurança em [ONBOARDING.md](ONBOARDING.md). Resumo: o usuário cadastra o agente, copia o comando (Linux ou Windows) com token de uso único e o agente aparece conectado. Banco de dados é adicionado depois, com script de usuário de monitoramento gerado pelo app e credencial digitada localmente (ou, opcionalmente, no app com criptografia ponta a ponta — D-08).

---

## 4. Primeiros passos (em ordem)

| # | Passo | Quem | Bloqueia |
|---|---|---|---|
| 1 | ~~Aprovar propostas técnicas e ADRs~~ ✔ aprovadas em 2026-12-20 | — | — |
| 2 | ~~Instalar pnpm~~ ✔ pnpm 12.30.1 | — | — |
| 3 | ~~Criar o repositório git remoto~~ ✔ GitHub `lgangelo/ia-database-advisor` (público por enquanto). CI: GitHub Actions para lint/unit; integração na VM via `scripts/vm-test.sh` | — | — |
| 4 | Responder P-24: cadastro aberto, por convite ou lista de acesso antecipado? | você | Sprint 2 (CTA do site) |
| 5 | Escolher o nome e o domínio (relatório de branding em andamento) | você | Sprint 2 (site) |
| 6 | Definir versões mínimas de SQL Server e Oracle do piloto (P-27) | você + eu | scripts da Sprint 5 |
| 7 | Começar a rascunhar os scripts de coleta SQL Server e Oracle em paralelo às Sprints 1–4 (seu conhecimento + revisão minha), já no formato `agent/scripts/` | você + eu | Sprints 5 e 7 |
| 8 | Listar 5–10 empresas candidatas a piloto (com SQL Server, de preferência com ERP nacional) e agendar as entrevistas sugeridas na pesquisa | você | piloto na Sprint 6 |
| 9 | Iniciar a Sprint 1 (S1-01 em diante) | eu | — |

---

## 5. Status da Sprint 1

| Tarefa | Status | Validação |
|---|---|---|
| S1-01 Monorepo | ✔ feito | `pnpm verify` local e CI |
| S1-02 Lint de fronteiras | ✔ feito | 4 testes + execução no `pnpm lint` |
| S1-03 Compose de desenvolvimento | ✔ feito | VM: compose sobe, healthchecks e Traefik ok (rodada `f1fe351`) |
| S1-04 `packages/config` | ✔ feito | 3 testes |
| S1-05 `packages/core` | ✔ feito | 8 testes |
| S1-06 `packages/database` (pool, migrations, `withTenant`) | ✔ feito | 3 unitários + 17 de integração na VM (rodada `54cf472`) |
| S1-07 Migration da Camada 1 + RLS | ✔ feito | suíte de integração RLS na VM (rodada `54cf472`) |
| S1-19 CI | ✔ feito | GitHub Actions (`pnpm verify`) |
| S1-08 Esqueleto da API | ✔ feito | 14 testes HTTP (health, problem+json, requestId, helmet, CORS, rate limit, log sem segredos). **OpenAPI ainda não gerado** (será gerado dos schemas zod) |
| S1-09 Autenticação | ✔ feito | 7 unitários (argon2id, JWT, bloqueio) + 13 HTTP (cookies, CSRF, rotas protegidas por padrão) + 12 de integração. **Validado na VM** (rodada `b9015b1`). E-mail de verificação enfileirado em `notifications.email` |
| S1-10 Porta de e-mail + fila `notifications.email` (`packages/notifications`) | ✔ feito | 9 testes unitários (templates pt-BR com escape de HTML, validação do job, adapter de arquivo); integração com Redis validada na VM |
| S1-11 `apps/worker` (Nest application context + BullMQ, DLQ, graceful shutdown, Dockerfile) | ✔ feito | 11 testes unitários (roteamento para DLQ, processor, config); integração com Redis (outbox, DLQ, shutdown) validada na VM |
| S1-12 Organizações + `TenantGuard` | ✔ feito | criar (só com e-mail verificado; slug único com sufixo automático), listar, detalhar, renomear; não-membro → 404 |
| S1-13 Membros e convites | ✔ feito | listar (paginado), mudar papel, remover (soft), convidar (7 dias, e-mail pela fila), listar/revogar convites, aceitar (só o e-mail convidado, verificado) |
| S1-14 RBAC + `@Can` | ✔ feito | matriz em código com 16 testes; rota de organização sem `@Can` falha fechada; invariantes de owner (admin não mexe em owner; nunca zero owners) |
| S1-15 `packages/audit` | ✔ feito | eventos de identidade e de organização (criação, alteração, papel, remoção, convite criado/revogado/aceito); `GET /orgs/:orgId/audit-logs` para owner/admin |
| S1-16 Suíte de isolamento | ✔ feito | `apps/api/src/tenant-isolation.int.test.ts`: HTTP + PostgreSQL reais, 5 papéis da org A × 9 endpoints da org B (sempre 404), RBAC, convites. 13 testes. **Validado na VM** (rodada `b9015b1`). |
| S1-18 `apps/marketing` (site público inicial) | ✔ feito | 20 testes (sitemap, ausência de preços, renderização); build standalone local; imagem e rota do Traefik validadas na VM |
| S1-17 `apps/app` | ✔ feito | entrar, criar conta, confirmar e-mail, organizações, membros (papel, remoção), convites (enviar, revogar, aceitar); 12 testes do cliente HTTP (CSRF, refresh único, sem open redirect); app e API na mesma origem pelo Traefik; fluxo ponta a ponta no `vm-test.sh` (curl) **validado na VM**: migrations no `advisor_dev`, cadastro → e-mail pelo worker → login → organização → membros, escrita sem CSRF recusada. **Pendente:** e2e de navegador (Playwright) |
| S1-20 Documentação | ✔ feito | README (setup local, VM, app, site), ARCHITECTURE/DATABASE_MODEL/API_CONTRACTS atualizados com o implementado, `docs/SECURITY.md` inicial |

## 6. Status da Sprint 2

| Tarefa | Status | Validação |
|---|---|---|
| E01-21 Reset de senha | ✔ validado na VM | migration `0002`; `POST /auth/password/forgot` (neutro, 1 e-mail/min por conta) e `/reset` (uso único, 1 h, encerra todas as sessões, desbloqueia); template `password_reset`; telas `/esqueci-senha` e `/redefinir-senha`; 5 testes HTTP, 6 de integração, 1 de template, 1 do cliente; fluxo no `vm-test.sh`.  |
| Redesign visual (site e app, tema provisório) | ✔ feito | tema escuro em `tokens.css` (provisório, P-10); site conferido no túnel |
| Estrutura do app: barra lateral, troca de organização, onboarding guiado, páginas Visão geral / Membros / Atividade / Configurações | ✔ validado na VM (7d1b687) | Servidores e Diagnósticos aparecem como "em breve" (sem dados fictícios) |
| Direção visual A + C (D-13) | ✔ validado na VM (7d1b687) | paleta âmbar (desde T-136 só na marca e nas ações; gráficos em azul), fontes locais, tour do produto e bento na home; app com os mesmos tokens |
| E01-22 Gestão de sessões | ✔ validado na VM | `GET /me/sessions`, `DELETE /me/sessions/:id`, `POST /me/sessions/revoke-others`; tela `/conta/sessoes` com link no cabeçalho; 6 testes HTTP, 5 de integração, 1 do cliente; fluxo no `vm-test.sh`.  |
| E01-23 Encerramento de organização | ✔ validado na VM (7d1b687) | migration `0003` (colunas de encerramento, função de expurgo, políticas de DELETE restritas); `POST /orgs/:id/close`, `GET /closed-orgs`, `POST /closed-orgs/:id/reopen`; expurgo no worker a cada hora; zona de encerramento na organização e lista de encerradas no painel; 5 testes HTTP, 2 de integração (inclui expurgo real e a cobertura de políticas). |
| E01-24 Observabilidade base | ✔ validado na VM (7d1b687) | `packages/monitoring` (registro Prometheus próprio, sem dependência nova); api: contagem e latência por rota normalizada e status; worker: backlog das filas e da DLQ, jobs processados/falhos, duração, envios à DLQ; memória e event loop dos dois processos; envio por push ao VictoriaMetrics interno (T-26), sem endpoint de métricas; 16 testes do pacote, 4 HTTP na api, 5 no worker + 1 de integração com Redis; passo novo no `vm-test.sh` que consulta o VM pela rede interna e recusa UUID no rótulo `route`. |
| E01-25 Imagens de produção + compose de staging | ✔ imagens validadas na VM (7d1b687); subida do staging pendente | 4 Dockerfiles com Node em versão exata (26.15.1), pnpm do `packageManager`, rótulos OCI (versão, commit, data do commit), usuário `node`; `scripts/build-images.sh` (contexto = `git archive`, tag = commit); `compose.staging.yml` só com imagens (read-only, `cap_drop: ALL`, no-new-privileges, init, limites de memória, rotação de logs, versões de terceiros obrigatórias); projeto, rede, Traefik (`:8180`) e banco (`advisor_staging`) próprios; Traefik do dev e do staging restritos ao próprio projeto (T-27); 23 testes estáticos em `scripts/images.test.mjs`; passos novos no `vm-test.sh`. Falta o responsável preencher o `.env.staging`. |
| E01-26 MFA (TOTP) | ⛔ escopo a aprovar | — |

## 7. Status dos diagnósticos (E10-01, E11)

Regras, achados persistidos, worker, API e página validados na VM em a539751 (`diagnostics_flow`, `evaluator.int.test.ts` e `tenant-isolation.int.test.ts`). Limiares da D-18 aplicados (T-83).

| Tarefa | Status | Validação |
|---|---|---|
| E10-01 Catálogo de métricas normalizadas | ✔ código pronto | `packages/contracts/src/metrics/` (T-50): 15 métricas, tipo, unidade, labels permitidos e engines; `validateMetricSample` para a ingestão; 12 testes no pacote `contracts` |
| E11-01 Rule engine + DB-010 | ✔ código pronto | `packages/diagnostics` (T-51..T-53, [DIAGNOSTICS.md](DIAGNOSTICS.md)): avaliação pura por janela, regras e conjunto versionados, parâmetros provisórios sobreponíveis, findings com evidências; DB-010 por coletor (silêncio e falha explícita); 23 testes (engine + fixtures positivo, negativo, borda e dados ausentes). Limiares provisórios → P-29 |
| E11-02 DB-001 Banco indisponível | ✔ código pronto | regra v1 (T-54); `DEFAULT_RULE_SET` v2; 8 testes com fixtures positivo, negativo, borda e dados ausentes. Limiares provisórios → P-29 |
| E11-03 DB-002 Sessões bloqueadas | ✔ código pronto | regra v1 (T-55); `DEFAULT_RULE_SET` v3; 8 testes com fixtures positivo, negativo, borda e dados ausentes. Limiares provisórios → P-29 |
| E11-04 DB-003 Deadlocks recorrentes | ✔ código pronto | regra v1 (T-84); `DEFAULT_RULE_SET` v7; 8 testes com fixtures positivo, negativo, borda (recorrência, 5/min, reset do contador) e dados ausentes. Janela, recorrência e severidades provisórias |
| E11-05 DB-004 Saturação de conexões | ✔ código pronto | regra v1 (T-56); `DEFAULT_RULE_SET` v4; 8 testes com fixtures positivo, negativo, borda e dados ausentes. Limiares provisórios → P-29 |
| E11-06 DB-005 Crescimento acelerado | ✔ código pronto | regra v1 (T-85); `DEFAULT_RULE_SET` v8; 6 testes com fixtures positivo, negativo, borda (10% e 1 GiB, cobertura de 3 h) e dados ausentes, mais o teste da leitura por janela no worker. Todos os limiares provisórios |
| E11-07 DB-006 Waits elevados | ✔ código pronto | regra v2 (T-86); `DEFAULT_RULE_SET` v10; 9 testes com fixtures positivo, negativo, borda (2 por 5 min, reset do contador e reinício do agente), PostgreSQL (estimado por amostragem, T-98), Oracle (T-107) e dados ausentes; v4 com Oracle, `DEFAULT_RULE_SET` v15. Limiares provisórios |
| E11-08 DB-007 Regressão SQL | ✔ código pronto | regra v1 (T-89); `DEFAULT_RULE_SET` v13; 5 testes com fixtures positivo (com causa por leituras lógicas; PostgreSQL), negativo (estável, pico de uma coleta, piora pequena em ms), borda (2× e 50 ms, 10 execuções) e dados ausentes (linha de base curta, fora do top 20); v3 com Oracle (SQL_ID), `DEFAULT_RULE_SET` v15. Limiares provisórios |
| E11-09 DB-008 Possível problema de índice | ✔ código pronto | regra v1 (T-88); `DEFAULT_RULE_SET` v12; 7 testes com fixtures positivo (varreduras no PostgreSQL, índice sugerido no SQL Server, índices sem uso), negativo, borda (60 varreduras, 10 mil linhas, 50%; 100 usos e 50% de ganho), reset e dados ausentes. Limiares provisórios. Uso de índices existentes no SQL Server aguarda a permissão de metadados |
| E11-10 DB-009 Estatísticas potencialmente desatualizadas | ✔ código pronto (PostgreSQL) | regra v1 (T-87); `DEFAULT_RULE_SET` v11; 6 testes com fixtures positivo, negativo, borda (30 min, ANALYZE resolve), SQL Server `not_applicable` e dados ausentes. Limiares provisórios. SQL Server aguarda a permissão de metadados |
| E10-02 `MetricsQueryService` | ✔ validado na VM (a539751) | `packages/telemetry/src/query.service.ts` (T-57): leitura crua pelo `/api/v1/export`, banco conferido sob RLS antes da consulta, rótulos de tenant sempre no seletor, séries de outro escopo descartadas; 5 testes (inclui isolamento entre organizações). O teste no VM real é o passo de diagnósticos do `vm-test.sh` |
| E11-11 Achados persistidos, deduplicação e ciclo de vida | ✔ validado na VM (a539751) | migration `0005_findings.sql` (RLS `FORCE`, evidências append-only, expurgo, `instances_due_for_evaluation`); `planLifecycle` puro + gravação em `packages/diagnostics/src/store.ts`; `FindingsService` (lista, detalhe, contagem, status manual auditado); 7 testes do ciclo de vida (T-58, T-59) |
| Avaliação contínua no worker (fila `diagnostics.evaluate`) | ✔ validado na VM (a539751) | agendador + consumidor em `apps/worker/src/processors/diagnostics.*` (T-80), `VICTORIAMETRICS_URL` no worker dos dois compose; 3 testes do agendador; 9 testes de integração (telemetria → achado → OPEN → resolução, isolamento entre organizações, RLS direta em findings/finding_evidences, auditoria, evidências imutáveis, agenda, expurgo no encerramento) em `packages/diagnostics/src/evaluator.int.test.ts` |
| Endpoints de achados na API (RBAC) | ✔ validado na VM (a539751) | `apps/api/src/findings/findings.controller.ts`: lista, contagem, detalhe com evidências, mudança de status auditada; 4 rotas novas na suíte de isolamento (404 entre organizações para todos os papéis) e 2 casos de RBAC/fluxo (billing 403, viewer não muda status, `RESOLVED` manual 400 `VALIDATION_FAILED`, transição inválida 409) |
| Página Diagnósticos no app | ✔ validado na VM (a539751) | `apps/app/src/app/orgs/[orgId]/diagnosticos/`: lista (abertos, resolvidos, todos; resumo por severidade; atualiza a cada 30 s), detalhe com evidências, parâmetros (marca de provisório) e ações Reconhecer/Silenciar/Reabrir conforme o papel; estado vazio diz se falta servidor, agente conectado ou se nada foi detectado. Visão geral: card "Achados abertos" com o número real e passo 4 com link. Menu sem nenhum "em breve" |
| Passo do vm-test.sh: telemetria → achado | ✔ validado na VM (a539751) | `diagnostics_flow`: 17 amostras de `db_up = 0` pelo gateway assinado → worker → `DB-001` CRITICAL na API (lista, contagem, detalhe com E1 e parâmetros) → reconhecer (200) e resolver manual (400 `VALIDATION_FAILED`). Revogação do agente virou o passo seguinte (`agent_revoke`), reaproveitando o mesmo agente. Resolução automática fica nos testes de integração (exige 15 min sem falha) |
| E10-03 Dashboard por banco (API) | ✔ validado na VM (07c2764) | `GET /orgs/:orgId/instances`, `/instances/:id` e `/instances/:id/dashboard?range=15m\|1h\|6h\|24h` (`apps/api/src/instances/`), dados só pelo `MetricsQueryService` (T-97); agregação em `packages/telemetry/src/dashboard.ts` com 11 testes (intervalos, gauge, contador com reinício, sem dado → nulo, SQL Server com limite 0, isolamento, 503); 3 rotas novas na suíte de isolamento e um bloco do dashboard (4 papéis com 200, banco de outra organização 404, nenhum seletor enviado, intervalo inválido 400) |
| E10-06 Widgets padronizados e página do banco | código pronto, Aguardando VM | `apps/app/src/components/widgets/` (número com tendência, série temporal, top N, mapa de calor de waits, lista de achados) com Apache ECharts 6 (D-19) e `apps/app/src/app/orgs/[orgId]/servidores/bancos/[instanceId]/`; lista "Bancos monitorados" em Servidores; estado vazio honesto sem telemetria; 12 testes em `apps/app/src/dashboard.test.tsx`; motivo de cada métrica ausente e nomes legíveis de coletores e waits (T-115), testes em `apps/app/src/coverage.test.tsx` |
| Passo do vm-test.sh: dashboard com telemetria real | ✔ validado na VM (07c2764) | `dashboard_flow`: sessões, conexões e `db_connections_usable_max`, waits (contador) e `db_collector_up` pelo gateway assinado → API do dashboard (7 sessões, uso 40%, Lock 6000 ms, coletor com falha); banco de outra organização → 404, sem sessão → 401, intervalo inválido → 400 |
| E08-01/02/04/05 Onboarding | código pronto, Aguardando VM | `packages/onboarding` (estado derivado, status ao vivo; 12 testes), migration `0009` (primeira e última coleta válida gravadas pela ingestão; 2 testes novos), `GET /orgs/:orgId/onboarding`, tela `/orgs/[orgId]/primeiros-passos` (checklist, cadastro do banco, GRANT e comandos por versão da D-17, status ao vivo) e passo 3 da Visão geral; versões e GRANTs conferidos contra `agent/scripts/grants` (4 testes em `contracts`) |
| E10-04 Painel global | código pronto, Aguardando VM | `GlobalDashboardService` em `packages/telemetry` (3 testes), `FindingsService.countsByInstance`, `GET /orgs/:orgId/dashboard?range=15m\|1h\|6h\|24h`, tela `/orgs/[orgId]/painel`; 2 rotas novas na suíte de isolamento e 2 casos (painel e onboarding só da própria organização) |
| Passo do vm-test.sh: onboarding e painel global | Aguardando VM | `onboarding_global_flow`: onboarding concluído pela coleta do `dashboard_flow`, `PERMISSION_DENIED` e `PERMISSION_NOT_GRANTED` vindos do heartbeat, organização nova retomando em "cadastrar o servidor" e depois "instalar o agente" (pré-cadastro não conclui), painel global com banco no ar, 7 sessões, 40% de conexões e achado aberto; outra organização vazia; sem sessão → 401 |

## 8. Status da Sprint 3

| Tarefa | Status | Validação |
|---|---|---|
| E09-01 Schemas do agente | ✔ validado na VM (07c2764) | zod em `packages/contracts/src/agent/` → JSON Schema 2020-12 gerado em `packages/contracts/schemas/agent/` (T-30); fixtures válidas e inválidas em `packages/contracts/fixtures/agent/` e vetores da assinatura HMAC em `fixtures/agent/hmac/v1-vectors.json`, para o agente Go validar os mesmos arquivos; 26 testes (schema commitado = gerado, sem lookahead, fixtures, vetores) |
| E09-02 Enrollment e credencial | ✔ validado na VM (07c2764) | migration `0004` (agents, agent_enrollment_tokens, agent_credentials); token `aet_` de uso único (1 h, só hash), credencial individual cifrada (T-32), revogação imediata, reuso auditado; `packages/agents` (testes unitários) e `apps/api/src/agent-gateway.int.test.ts` |
| E09-03 HMAC + anti-replay | ✔ validado na VM (07c2764) | ADV1-HMAC-SHA256 (T-31) com vetores compartilhados; ±300 s; nonce `SET NX EX 600` no Redis; corpo cru e gzip com teto (T-35); testes HTTP (`apps/api/src/agents/agents.http.test.ts`) e integração (replay, corpo adulterado, agentId trocado) |
| E09-04 Heartbeat e status | ✔ validado na VM (07c2764) | `POST /agent/v1/heartbeat`; status derivado (aguardando instalação, online, sem sinal, revogado) e último heartbeat (buffer, coletores) na API do app |
| E09-05 Config remota | ✔ validado na VM (07c2764) | `GET /agent/v1/config` com bancos do agente, intervalos limitados pelo entitlement, `ETag`/`304`; cadastro mínimo de banco `POST /orgs/:orgId/agents/:agentId/instances` (sem credencial; fluxo completo na Sprint 5); o agente usa o `collectionIntervalSeconds` de cada banco, limitado pela config e pelo contrato, com o `-interval` do `db add` como padrão (T-95) |
| E09-06 Ingestão → VictoriaMetrics | ✔ validado na VM (07c2764) | `packages/telemetry`: catálogo E10-01, banco do próprio agente, janela de tempo, limites por lote/minuto/cardinalidade, rótulos injetados, recibo idempotente + dedup do VM (T-36); `vm-test.sh` ganhou o passo enrollment → heartbeat → config → telemetria → série no VM → revogação |
| Entitlements "piloto" | ✔ validado na VM (07c2764) | `packages/entitlements` com política de configuração (T-33), usada por agentes, bancos e ingestão; sem tabelas comerciais |
| E09-18 Pré-cadastro e comandos de instalação | código pronto, Aguardando VM | tela `/orgs/[orgId]/servidores` (cadastrar, comando Linux/Windows exibido uma vez, validade, gerar novo, revogar, status atualizado a cada 15 s); aviso explícito de que o instalador ainda não existe (T-37) |
| Isolamento (Sprint 3) | ✔ validado na VM (07c2764) | `tenant-isolation.int.test.ts` cobre as rotas de agentes (sempre 404 para outra organização) e o expurgo das tabelas novas; `agent-gateway.int.test.ts` cobre RLS no contexto do agente, FK composta, rótulo de organização forjado e banco de outra organização |

## 9. Status da Sprint 4 (agente Go)

| Tarefa | Status | Validação |
|---|---|---|
| E09-07 Esqueleto do agente | ✔ validado na VM (07c2764) | `agent/` (Go 1.27.5, T-40): config JSON + `ADVISOR_AGENT_*` com validação em pt-BR; log JSON com mascaramento (tipo `Secret`, nomes sensíveis, URL sem usuário/query); scheduler com jitter, sem sobreposição e parada ordenada; SIGINT/SIGTERM com prazo (`shutdownTimeout`). Testes de config, log, scheduler, app (entrega e parada com envio travado) e CLI |
| E09-08 Buffer persistente | ✔ validado na VM (07c2764) | SQLite Go puro (`modernc.org/sqlite`, T-41): WAL, `synchronous=FULL`, 0600; teto descarta o mais antigo; idade máxima (mín. 24 h); descartes contados por motivo; idempotente por `batchId`. Teste simula 24 h sem rede (5 760 lotes a cada 15 s) com restart no meio e no fim, sem perda e na ordem |
| E09-09 Transporte | ✔ validado na VM (07c2764) | retry com backoff exponencial e jitter, `Retry-After`, circuit breaker, classificação das respostas, gzip, `Idempotency-Key`, sem seguir redirecionamento (T-42); formato isolado em `payload.Envelope` e assinatura em `transport.Signer`; lote de telemetria conferido contra as fixtures do E09-01 (T-45). Testes com servidor HTTP real: queda e volta da plataforma, 401, 422, tipo sem rota. **Falta:** nada (assinatura HMAC entrou com a ligação ao gateway, abaixo) |
| E09-24 Guarda de licenciamento | ✔ validado na VM (07c2764) | `agent/internal/licensing` + `agent/scripts/licensing/denylist.txt` (T-43); varre também os scripts SQL Server da Sprint 5. **Pendente:** revisão da lista pelo responsável |
| Agente ↔ Agent Gateway | ✔ validado na VM (07c2764) | `advisor-agent enroll` (token de uso único → `identity.json` 0600), assinatura ADV1-HMAC-SHA256 conferida contra os vetores do contrato, heartbeat no intervalo da plataforma, config remota com `If-None-Match`, leitura de `telemetry-accepted` (`duplicate`, `droppedSamples`) e dos códigos de 401 (T-46, T-47). Ponta a ponta no vm-test (`agent_go_e2e`): binário real → API → VictoriaMetrics → SIGTERM. o teste grava o lote no buffer direto; o coletor real (SQL Server) está na Sprint 5, abaixo |
| E09-19 Instalador Linux | ✔ validado na VM (07c2764) | `agent/installer/install.sh` + `build-release.sh` (T-48): verificação de assinatura e checksum pelo contrato do ADR-0006 (falha fechado), usuário de sistema, enroll, unit systemd endurecida, reinstalação e desinstalação. vm-test `agent_installer_linux` em Rocky Linux 10 (árvore em modo dev; contêiner sem systemd: unit conferida como arquivo e agente rodado como o usuário do serviço). **Pendente:** chave de release real (P-26), hospedagem dos pacotes (P-31) e teste com systemd real numa VM limpa |
| E09-20 Instalador Windows | versão de teste pronta para publicar (D-24, T-139), **sem certificado**; instalação completa verde no CI em Windows Server 2022 e 2025; **validar num servidor real** | `agent/installer/install.ps1` (T-49): verificação pelo ADR-0006 (falha fechado), serviço `AdvisorAgent` com conta virtual, ACL restrita em `%ProgramData%\AdvisorAgent`, enroll, reinício em falha, `-Uninstall [-Purge]`; binário com modo serviço (`internal/service`). Testes: parser do PowerShell e verificações estáticas no `pnpm verify`, incorporação real da verificação pelo `sign-release.sh` (CI Linux) e build windows/amd64 no vm-test. **Pendente:** rodar num Windows Server limpo (não há VM Windows), certificado Authenticode (P-25) e hospedagem (P-31) |

## 10. Status da Sprint 5 (coletor SQL Server)

Versões: **2017–2025** (D-17). Testado contra 2017 e 2025.

| Tarefa | Status | Validação |
|---|---|---|
| E09-10 Adapter SQL Server com scripts próprios | ✔ validado na VM (07c2764) | `agent/scripts/sqlserver/*.sql` (sessões e requests, waits, locks e bloqueios, tamanho e crescimento, Query Store só se o cliente ligou, deadlocks via `system_health`), cabeçalho com versão mínima; `agent/internal/collectors/sqlserver` normaliza para o catálogo E10-01 (T-64) com driver `go-mssqldb` (T-60). Testes com resultados gravados (2019 ok, 2025 sem permissões, 2016 recusado, instância fora, login recusado), teste de somente leitura dos scripts e conferência do catálogo Go contra o TypeScript |
| E09-14 Capabilities e permissões (SQL Server) | ✔ validado na VM (07c2764) | versão, edição, Query Store por banco, acesso por banco, sysadmin e permissões efetivas (`fn_my_permissions`) com o GRANT exato que falta |
| E09-22 `advisor-agent db add` | ✔ validado na VM (07c2764) | `db add/test/list/remove/grants`; senha sem eco ou `-password-stdin`; DPAPI + ACL no Windows (testado no Windows), AES-256-GCM com chave local 0600 no Linux (T-63, T-93); só grava se conexão, permissões e coleta de teste passarem; senha nunca na saída nem no log |
| E09-23 Scripts do usuário de monitoramento | ✔ validado na VM (07c2764) | `agent/scripts/grants/sqlserver/sqlserver-{2017,2019,2022,2025}.sql` (T-65); teste garante que concedem exatamente o que o coletor exige |
| Integração na VM | ✔ validado na VM (07c2764) | passo "coletor SQL Server" do `vm-test.sh`: contêineres oficiais 2017 e 2025 (Developer), login criado pelo script de GRANT, `db add` (sucesso e login sem GRANT com exit 3), `go test -tags integration` com coleta real, Query Store com carga e escrita recusada |

O heartbeat leva o estado de cada coletor (`starting`/`ok`/`error`/`disabled`, último sucesso e último erro, até 200 entradas). **Pendente nesta sprint:** dashboard por instância. Autenticação integrada do Windows no `db add` (`-auth windows`, T-96): código pronto, aguardando teste no Windows Server do responsável.

## 11. Status do coletor PostgreSQL (E09-13, D-14)

Versões: **15–19** (D-17). Testado contra o PostgreSQL 17 da VM e o contêiner `postgres:15`.

| Tarefa | Status | Validação |
|---|---|---|
| E09-13 Adapter PostgreSQL com scripts próprios | ✔ validado na VM (a539751) | `agent/scripts/postgresql/*.sql` (`pg_stat_activity`, bloqueios, `pg_stat_database`, tamanho, `pg_stat_statements` só se o cliente instalou) e `agent/internal/collectors/postgresql` com driver pgx (T-68), normalizado para o catálogo E10-01 (T-69). Texto das queries nunca lido; `RedactSQL` nas mensagens de erro. Testes com resultados gravados (17 ok com deltas de cache e de `pg_stat_statements`, 15 sem `pg_monitor`, 14 recusado, extensão não carregada, instância fora, senha errada) e teste de somente leitura dos scripts |
| E09-14 Capabilities e permissões (PostgreSQL) | ✔ validado na VM (a539751) | versão, primário ou réplica, superusuário, `pg_monitor`, `pg_stat_statements` (schema e versão), bancos com `CONNECT`; `GRANT pg_monitor TO "login";` exato quando falta |
| E09-22 `db add -engine postgresql` | ✔ validado na VM (a539751) | `-database`, `-sslmode`; mesmas garantias do SQL Server (só grava se tudo passar, senha fora da saída e do log) |
| E09-23 Scripts do usuário de monitoramento (PostgreSQL) | ✔ validado na VM (a539751) | `agent/scripts/grants/postgresql/postgresql-{15,16,17,18}.sql` (psql); teste garante que concedem só `pg_monitor` e `CONNECT`, sem privilégio alto, com somente leitura e a trava do superusuário |
| Integração na VM | ✔ validado na VM (a539751) | passo "coletor PostgreSQL" do `vm-test.sh`: papel `advisor_monitor` criado pelo script de GRANT no PostgreSQL da VM (via `sudo -u postgres`; senha gerada em `ADVISOR_MONITOR_PASSWORD` no `.env`), `db add` e uma coleta de cada ciclo no `advisor_dev` (só leitura, sem carga); no contêiner `postgres:15`: GRANT por script, papel sem GRANT (exit 3), carga do "cliente" e média do `pg_stat_statements` |

**Pendente:** dashboard por instância; diagnósticos específicos de PostgreSQL.

