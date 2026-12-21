# DECISIONS — Decisões pendentes, propostas técnicas e ADRs

**Status:** v0.1 — 2026-12-20

---

## 1. Decisões de negócio pendentes (não serão inventadas)

Do §28 do documento mestre, com o impacto técnico de cada uma e como a arquitetura fica preparada.

| # | Decisão | Bloqueia | Como o sistema fica preparado |
|---|---|---|---|
| P-01 | Domínio definitivo | deploy público, cookies, e-mail | domínios por variável de ambiente; dev usa `*.localhost` |
| P-02 | Gateway de pagamento | E05-06+, E07 em produção | `PaymentProvider` + adapter fake; estudo E05-01 |
| P-03 | Preços dos planos | E02-09, E07 | `plan_prices` em dados |
| P-04 | Limites por plano | E06 em produção | `plan_limits` em dados |
| P-05 | Periodicidade e condições comerciais | E04-07, E07 | `interval` em `plan_prices` |
| P-06 | Tolerância de inadimplência | E04-05 | parâmetro configurável |
| P-07 | Provedor LLM | E12 em produção | porta `LlmProvider` + adapter fake |
| P-08 | Provedor de e-mail transacional | verificação de e-mail em produção, convites, alertas | porta de e-mail + adapter de dev (Sprint 1) |
| P-09 | Canais de notificação | E22/notificações | porta por canal |
| P-10 | Identidade visual | E02 final | tokens de tema em `packages/ui` |
| P-11 | Versões mínimas das engines | E08-02, E09-10..13 | capabilities por versão |
| P-12 | Suporte a Oracle RAC | E09-13 | capability `rac` marcada como `unknown` |
| P-13 | Retenção por plano | E06-06, E10-05 | `retention_days` em `plan_limits` |

### 1.1 Pendências adicionais identificadas nesta análise

| # | Decisão | Por que importa |
|---|---|---|
| P-14 | Hospedagem / provedor de nuvem / região | custo, LGPD, latência, backups |
| P-15 | LGPD: residência de dados, DPA com provedor LLM, base legal, encarregado | envio de dados redigidos a terceiros |
| P-16 | Emissão fiscal (NF-e/NFS-e) e dados fiscais obrigatórios | Customer, Invoice |
| P-17 | Repositório git remoto e CI (GitHub/GitLab/Azure DevOps…) | S1-19 |
| P-18 | Ferramenta de documentação (`docs.dominio`) | E13 |
| P-19 | Ferramenta de analytics do site | E02-11, consentimento |
| P-20 | MFA no MVP? SSO corporativo no Enterprise? | E01-26, modelo de auth |
| P-21 | Papéis exatos do RBAC | DATABASE_MODEL §2.1 |
| P-22 | Regra do Health Score para dimensões sem dados (I-12) | E11-13 |
| P-23 | Backoffice interno (quem administra planos, suporte, impersonação auditada?) | E03-07 |
| P-24 | Com o billing adiado: cadastro público aberto, por convite ou lista de acesso antecipado? Há limite de uso na fase piloto? | E02 (CTA), E06 mínimo |

---

## 2. Propostas técnicas — aprovadas em 2026-12-20

O stack aprovado (§6) não define estas ferramentas. Nenhuma substitui tecnologia aprovada; todas são complementares.

| # | Tema | Proposta | Justificativa | Alternativa |
|---|---|---|---|---|
| T-01 | Gerenciador do monorepo | **pnpm workspaces + Turborepo** | instalação rápida e estrita (evita dependências fantasmas), cache de build/test | npm workspaces + Nx |
| T-02 | Acesso ao PostgreSQL / migrations | **Drizzle ORM + node-postgres**, migrations SQL versionadas | SQL explícito, transação por request trivial para `SET LOCAL app.org_id` (RLS), tipos fortes; Prisma dificulta RLS por transação | Prisma; Kysely |
| T-03 | Validação e contratos | **zod** (TS) + JSON Schema para o agente; OpenAPI gerado | um schema serve API, app e testes; JSON Schema gera Go | class-validator (padrão Nest, mas não compartilhável com o frontend) |
| T-04 | Testes | **Vitest** (unit/integração), **supertest** (e2e API), **Playwright** (e2e web), Go `testing` | rápido, ESM nativo; integração contra PG/Redis reais via Docker | Jest |
| T-05 | Hash de senha | **argon2id** | recomendação OWASP atual | bcrypt |
| T-06 | Logs | **pino** (`nestjs-pino`) | JSON estruturado, redaction nativa | winston |
| T-07 | IDs | **UUIDv7** gerado na aplicação | ordenável (bom para índices), público | UUIDv4 |
| T-08 | Driver Oracle (agente) | spike `go-ora` (Go puro) vs `godror` (cgo + Instant Client) | binário estático e instalação simples se `go-ora` atender | `godror` |
| T-09 | Buffer do agente | SQLite via `modernc.org/sqlite` (Go puro) | sem cgo, compatível com §7.6 | spool em arquivos |
| T-10 | Agregação de métricas de longo prazo | `vmalert` (recording rules) → segunda instância VictoriaMetrics | contorna ausência de downsampling no VM OSS (I-07) | job próprio no worker |
| T-11 | E-mail em desenvolvimento | adapter que grava em arquivo/log | não introduz ferramenta nova | Mailpit (contêiner local) |

---

## 3. ADRs aprovados

### ADR-0001 — Domínio em `packages/*`, HTTP em `apps/api`, filas em `apps/worker`
**Status:** aprovado em 2026-12-20. **Contexto:** API e worker compartilham regras (billing, diagnostics). **Decisão:** cada domínio é um módulo NestJS sem controllers em `packages/<domínio>`; `apps/api` adiciona controllers/guards; `apps/worker` adiciona processors BullMQ. Fronteiras verificadas por lint. **Consequência:** uma única implementação por regra; continua sendo monólito modular (dois processos, um código).

### ADR-0002 — Isolamento multi-tenant em três camadas
**Status:** aprovado em 2026-12-20. **Decisão:** `TenantGuard` (membership) → repositórios exigem `TenantContext` → RLS PostgreSQL com `SET LOCAL app.org_id` e papel sem `BYPASSRLS`. VictoriaMetrics só acessível pelo `MetricsQueryService` com injeção de `organization_id`. Redis com prefixo por org. **Consequência:** cada request com acesso a dados de tenant abre uma transação; custo aceitável.

### ADR-0003 — Organização ativa no caminho da URL
**Status:** aprovado em 2026-12-20. **Decisão:** `/api/v1/orgs/:orgId/...`. O `orgId` é intenção; autoridade vem da membership verificada no servidor. Não-membro recebe 404. **Alternativas descartadas:** header `X-Organization-Id` (invisível em logs/caches, fácil de esquecer); org no token (troca de org exige reemissão de token). **Consequência:** muda a forma das rotas do §19 (tabela de mapeamento em API_CONTRACTS §1.3).

### ADR-0004 — Namespaces separados para usuário e agente
**Status:** aprovado em 2026-12-20. **Decisão:** `/api/v1` (usuário: cookie de sessão + CSRF) e `/agent/v1` (agente: credencial individual + HMAC + anti-replay; depois mTLS). O claim de enrollment passa a ser `POST /agent/v1/enroll`. **Consequência:** guards, rate limits e versionamento independentes; agente antigo continua funcionando quando a API de usuário evolui.

### ADR-0005 — Sessão por cookies HttpOnly com refresh rotativo
**Status:** aprovado em 2026-12-20. **Decisão:** access JWT curto (10 min) + refresh opaco rotativo (30 dias) com detecção de reuso por família; cookies `HttpOnly; Secure; SameSite=Lax`; CSRF double submit; CORS restrito. Tokens nunca acessíveis ao JavaScript. **Alternativa descartada:** tokens em `localStorage` (exposição a XSS). **Consequência:** app e API precisam estar sob o mesmo domínio registrável (já previsto no §5).

Aprovados em 2026-12-20; cada ADR tem seu arquivo em `docs/adr/`.

---

## 4. Decisões tomadas pelo responsável do produto

| # | Data | Decisão | Efeito |
|---|---|---|---|
| D-01 | 2026-12-20 | Adiar a parte comercial (catálogo, trial, billing, gateway, checkout) e focar no site público e no app. | Épicos 03, 04, 05 e 07 saem da sequência inicial; Entitlements fica como porta com política "piloto". Diverge da Fase B do §26 do documento mestre por decisão do responsável. Ver ROADMAP §3.1. |
| D-02 | 2026-12-20 | **Nenhuma view ou recurso pago** nas engines. Os scripts de coleta são escritos pela equipe (conhecimento próprio de Oracle e SQL Server). | Oracle: proibido AWR, ASH, `DBA_HIST_*`, `V$ACTIVE_SESSION_HISTORY`, SQL Monitor, `DBMS_SQLTUNE` e demais objetos dos Diagnostics/Tuning Packs; o histórico de sessões é feito por amostragem própria de `V$SESSION`. SQL Server: apenas DMVs, Query Store e Extended Events disponíveis em todas as edições suportadas. Verificação automática em CI (ROADMAP §3.2). |
| D-03 | 2026-12-20 | **Instalação do agente em 2–3 cliques**, no estilo Wazuh: o usuário cadastra o agente no app e recebe um comando de instalação pronto para Linux e Windows. | Novo fluxo descrito em [ONBOARDING.md](ONBOARDING.md); tarefas E09-18 a E09-23. |
| D-09 | 2026-12-20 | **Ambiente de testes remoto:** o código é escrito nesta máquina Windows (sem Docker) e testado numa VM Rocky Linux 10 com Docker e PostgreSQL instalados direto na VM. O caminho do código é via git. | Nesta máquina rodam só build, lint, typecheck e testes unitários. Testes de integração, de isolamento e o `compose` rodam na VM. O `compose` precisa de um perfil que use o PostgreSQL da VM em vez de um contêiner (`DATABASE_URL`). Execução na VM: o responsável roda um script único (`scripts/vm-test.sh`, criado na Sprint 1) e repassa a saída; sem acesso SSH automatizado. Cuidados: SELinux (volumes com `:Z`), firewalld e `pg_hba.conf` liberando a rede dos contêineres. |
| D-10 | 2026-12-20 | **Exposição via Cloudflare Tunnel.** Nenhuma porta da VM é publicada na internet: o `cloudflared` conecta de dentro para fora e entrega o tráfego ao Traefik. O agente fala com a plataforma por **HTTPS na porta 443**, de saída, sem porta própria (diferente do Zabbix). | Ambiente da VM: Rocky Linux 10, SELinux desabilitado, PostgreSQL 17.12, Docker 29.10. Consequências em ARCHITECTURE §7. |
| D-11 | 2026-12-20 | **Ambiente de testes público** em `advisor.btechsecurity.com.br` (site) e `advisor-app.btechsecurity.com.br` (app + `/api`), domínio do responsável, publicado pela Cloudflare Tunnel. | Hostnames de primeiro nível porque o certificado gratuito da Cloudflare não cobre `app.advisor.…`. É ambiente de **teste**, não o domínio do produto (P-01 segue em aberto). Cloudflare Access recomendado; **por ora fica aberto** (decisão do responsável, 2026-12-20), a rever antes de divulgar o endereço. Túnel gerenciado localmente pelo `cloudflared` da VM (sem painel Zero Trust; DNS criado pelo `cloudflared tunnel route dns`) e `X-Robots-Tag: noindex, nofollow` em tudo que passa pelo túnel, enquanto a marca não for definida ([TUNNEL.md](TUNNEL.md)). |
| D-12 | 2026-12-20 | **Encerramento de organização:** bloqueia na hora e **apaga os dados após 30 dias**. | Decisão do responsável. Só owner encerra, digitando o nome. Nos 30 dias a organização some para todos os membros, os convites pendentes são cancelados e só um owner pode reabrir. Vencido o prazo, o worker apaga organização, memberships, convites e a auditoria dela; fica só um evento global `organization.purged` com o id e as contagens, sem nome. O prazo é único por enquanto (retenção por plano segue em aberto, D-01). |
| D-13 | 2026-12-20 | **Direção visual A + C:** console técnico escuro (preto neutro, destaque único âmbar/laranja, fontes Inter Tight e JetBrains Mono) com o produto em primeiro plano (tour em 4 etapas na home: coletar, analisar, explicar, agir). | Escolha do responsável entre 3 direções, depois de comparar concorrentes e ferramentas modernas para devs. Tira a "cara de IA" (gradientes roxo-azul, cards iguais com ícone). Fontes vêm de pacotes npm `@fontsource-variable` (licença OFL), servidas pelo próprio app, sem CDN. O tour é sempre marcado como exemplo ilustrativo e respeita "reduzir movimento". Nome e logotipo seguem pendentes (P-10). |

### 4.1 Decisões derivadas da pesquisa de mercado e de D-02/D-03 — aprovadas em 2026-12-20

| # | Proposta | Motivo |
|---|---|---|
| D-04 | Ordem das engines: **SQL Server → Oracle → PostgreSQL**. As três continuam no MVP antes do lançamento; o piloto pode começar só com SQL Server. | A pesquisa mostra que o espaço livre está em SQL Server e Oracle (ERPs nacionais); a equipe domina as duas. |
| D-05 | Posicionamento "fim da caixa-preta" (entenda seu banco e saiba quando chamar um especialista), sem discurso contra DBAs/consultorias. | Pesquisa de mercado, seção sobre a tese de autonomia. |
| D-06 | **Laudo técnico exportável** entra junto com as primeiras regras (Sprint 6), não no fim. | Entrega de maior valor percebido segundo a pesquisa. |
| D-07 | Nova regra **DB-011 — Conformidade com a homologação do ERP** (versão/edição da engine fora do que TOTVS/Senior/Sankhya homologam). | Diferencial local apontado na pesquisa. Exige manter uma tabela de homologação por ERP. |
| D-08 | Credencial do banco: padrão é cadastrar **localmente** no agente; opção de digitar no app com **criptografia ponta a ponta** para o agente. | Ver ONBOARDING §3 (trade-off de segurança). |

### 4.2 Novas pendências

| # | Decisão | Por que importa |
|---|---|---|
| P-25 | Certificado de assinatura de código para Windows (Authenticode) | Sem ele o Windows SmartScreen alerta na instalação, o que quebra a experiência de poucos cliques. Tem custo anual. |
| P-26 | Ferramenta de assinatura dos binários e scripts Linux (ex.: cosign ou minisign) | Integridade do instalador (§13.3 do documento mestre). |
| P-27 | Versões mínimas suportadas de SQL Server e Oracle no piloto | Define quais scripts escrever primeiro. |
| P-28 | Registry das imagens (GHCR, outro) e se o staging ganha hostname público no túnel | Hoje as imagens de staging ficam só no Docker da VM (T-27) e o túnel publica o dev. |
| P-29 | Limiares, janelas e severidades das regras DB-001..DB-010 (hoje provisórios, listados em DIAGNOSTICS.md §3) | Sem eles os findings usam valores escolhidos pela equipe técnica; cada finding registra se o valor era provisório. |

### 4.3 Decisões técnicas tomadas durante a implementação

| # | Data | Decisão | Motivo |
|---|---|---|---|
| T-12 | 2026-12-20 | **TypeScript fixado em 6.0.x** (não 7.x). | O TypeScript 7 (versão nativa) é o `latest` no npm, mas o typescript-eslint 8.76 só aceita `<6.1`, e o NestJS depende de `emitDecoratorMetadata`. Reavaliar quando o ecossistema suportar a 7. |
| T-13 | 2026-12-20 | Pacotes internos compilados para `dist/` em CommonJS (`module: NodeNext`), com build ordenado pelo Turborepo. | O NestJS funciona de forma mais estável em CommonJS; o Next.js consome os pacotes compilados sem configuração extra. |
| T-14 | 2026-12-20 | Fronteiras entre pacotes verificadas por script próprio (`scripts/check-boundaries.mjs`) sobre as dependências declaradas no `package.json`, mais `no-restricted-imports` no ESLint. | O pnpm já impede importar o que não está declarado; basta validar a lista de dependências contra a matriz de ARCHITECTURE §3.1, sem ferramenta nova. |
| T-15 | 2026-12-20 | **Migrations em SQL puro com runner próprio** (`packages/database/src/migrate.ts`): arquivos `NNNN_nome.sql` imutáveis, checksum SHA-256, uma transação por migration e `pg_advisory_lock` contra execução simultânea. O Drizzle é usado só para consultas tipadas. | RLS, políticas, funções e grants ficam explícitos e revisáveis; o gerador do drizzle-kit não cobre bem políticas RLS. |
| T-16 | 2026-12-20 | **Tabelas no schema `advisor`**; `public` fica só para extensões (citext). | Os testes recriam o schema inteiro (`DROP SCHEMA advisor CASCADE`) sem precisar de superusuário para recriar extensões. |
| T-17 | 2026-12-20 | **NestJS 12 (ESM-only) consumido a partir da api e do worker em CommonJS** via `require(esm)` nativo do Node 26; injeção sempre por token explícito (`@Inject(TOKEN)`). | Mantém T-13 (tudo em CJS) sem converter os pacotes; tokens explícitos não dependem de `emitDecoratorMetadata`, que o transformador do Vitest não emite. |
| T-18 | 2026-12-20 | **`@node-rs/argon2`** (argon2id, 19 MiB, t=2, p=1 — mínimo OWASP) e **`jose`** para o JWT HS256 de acesso. | Binários pré-compilados (sem node-gyp na imagem Docker); `jose` sem dependências. |
| T-19 | 2026-12-20 | **Rotas protegidas por padrão**: `AuthGuard` global; rota pública só com `@Public()`. CSRF global com `@SkipCsrf()` apenas em cadastro, login e verificação de e-mail. | Esquecer um decorator falha fechado (401/403), nunca aberto. |
| T-20 | 2026-12-20 | **Filas BullMQ 6** com prefixo de chaves `adv` (`queueOptions()` em `@advisor/notifications`), retry padrão de e-mail = 5 tentativas exponenciais (2s base) e DLQ `<fila>.dlq` gravada pelo próprio processor antes de o job ser marcado como falho (jobId do original, idempotente). Script nativo opcional `msgpackr-extract` negado em `allowBuilds`. | Um único lugar define conexão e prefixo para api e worker; gravar na DLQ dentro do processor não perde o job se o processo cair entre a falha e o evento `failed`. |
| T-21 | 2026-12-20 | **Convites**: validade de 7 dias; aceite só pela conta cujo e-mail (verificado) é o convidado; reconvidar quem foi removido reativa a membership. No aceite, o contexto RLS começa pelo hash do token e só passa para a organização depois de validar o convite. | Impede que um link vazado dê acesso a outra pessoa; mantém o RLS ativo mesmo antes de o usuário ser membro. |
| T-22 | 2026-12-20 | **Testes de integração em série** (`turbo --concurrency=1`). | As suítes de PostgreSQL recriam o mesmo schema `advisor` no banco `advisor_test`; em paralelo, uma apagaria os dados da outra. |
| T-23 | 2026-12-20 | **App e API na mesma origem** (`app.<domínio>` e `app.<domínio>/api/*`, roteados pelo Traefik; rewrite do Next só em `next dev`). | Cookies de sessão first-party (SameSite funciona sem exceções), sem CORS no navegador, nenhuma URL de API embutida no build. |
| T-24 | 2026-12-20 | **Telemetria de ferramentas desligada** (Turborepo, Next.js: `TURBO_TELEMETRY_DISABLED`, `NEXT_TELEMETRY_DISABLED`, `DO_NOT_TRACK`) em todos os scripts e imagens. | Domínios da Vercel bloqueados na rede corporativa (alertas do Defender); nenhum dado de uso sai das máquinas de desenvolvimento. |
| T-25 | 2026-12-20 | **`COOKIE_SECURE=auto` e entrada exclusiva do túnel no Traefik** (`:8081`, que marca `X-Forwarded-Proto: https`); a entrada local (`:80`) apaga `CF-Connecting-IP`. | A mesma pilha atende o túnel (HTTPS, cookies `Secure`) e os testes locais em HTTP; o IP real do cliente só é aceito quando vem da Cloudflare. |
| T-26 | 2026-12-20 | **Métricas da plataforma por push ao VictoriaMetrics** (E01-24): api e worker enviam a cada 15 s (`METRICS_PUSH_INTERVAL_MS`) o texto no formato Prometheus para `POST /api/v1/import/prometheus` do VM interno, com `job` e `instance` como `extra_label`; último envio no shutdown. Registro de métricas próprio em `packages/monitoring` (contador, gauge, histograma), **sem dependência nova** (`prom-client` não entra). Sem `METRICS_PUSH_URL`, o envio fica desligado. | Pull (scrape do VM) exigiria um listener HTTP de métricas na api e outro no worker, que hoje não tem HTTP (ARCHITECTURE §3), além de arquivo de scrape no VM. Com push não existe endpoint nenhum, então não há o que publicar por engano no Traefik ou no túnel. O preço: sem a série `up` automática; processo parado se vê pela série que deixa de receber amostras (`advisor_process_start_time_seconds`). O registro próprio tem ~250 linhas testadas, bloqueia rótulos de identificador (orgId, userId, requestId…) e limita séries por métrica. |
| T-27 | 2026-12-20 | **Imagens de produção e staging** (E01-25): imagens geradas por `scripts/build-images.sh` a partir do `git archive` do commit, com tag = commit (12 caracteres) e rótulos OCI com o commit e a data **do commit**; Node em versão exata nos Dockerfiles (digest opcional via `NODE_IMAGE_*`); pnpm na versão do `packageManager`; `--frozen-lockfile`. Staging em `compose.staging.yml`, sem `build:`, com imagens de terceiros de versão obrigatória e contêineres read-only, `cap_drop: ALL` (o Redis recupera só CHOWN/SETUID/SETGID para o entrypoint; o Traefik, NET_BIND_SERVICE), `no-new-privileges`, `init`, limites de memória e rotação de logs. Roda na mesma VM que o dev, isolado por projeto (`advisor-staging`), redes, volumes, banco (`advisor_staging`) e Traefik em `127.0.0.1:8180/8181`; os dois Traefiks filtram contêineres pelo rótulo do projeto. As imagens ficam só no Docker da VM: **sem registry** por enquanto. | "Reprodutível" aqui quer dizer: as mesmas entradas para o mesmo commit (nada fora do git entra no contexto) e rastreabilidade do contêiner até o commit; não prometemos imagem idêntica bit a bit. Escolher um registry (GHCR ou outro) e um host de staging fora da VM são decisões do responsável (P-14, P-28); a publicação do staging pelo túnel também (hoje ele aponta para o dev). |
| T-30 | 2026-12-20 | **Contrato do agente: zod é a fonte e o JSON Schema é gerado** (E09-01). Schemas em `packages/contracts/src/agent/`; `pnpm --filter @advisor/contracts generate:agent-schemas` grava `packages/contracts/schemas/agent/*.schema.json` (JSON Schema 2020-12, `z.toJSONSchema` do próprio zod) e um teste falha se o arquivo commitado divergir do gerado. Só construções expressáveis em JSON Schema; patterns sem lookahead (RE2 do Go); regras que não cabem no schema (total de amostras, dono da instância, métrica × engine × rótulos do catálogo E10-01) são do servidor. Tipo, unidade, engines, tamanho de valor de rótulo e rótulos reservados vêm do catálogo (`packages/contracts/src/metrics/`); o contrato do agente reserva ainda `agent_id`, `job` e `instance`. Fixtures válidas/inválidas e vetores HMAC em `packages/contracts/fixtures/agent/`, validados pelo TS e pelo Go. | Ajusta I-10 ("JSON Schema → TS"): escrever JSON Schema à mão e gerar zod exigiria uma ferramenta nova; com o zod 4 a conversão é nativa, sem dependência (ajv não entra). O Go continua gerando structs do JSON Schema. O lado TS valida as fixtures com o zod, que é a origem do JSON Schema; o lado Go valida as mesmas fixtures contra o JSON Schema. |
| T-31 | 2026-12-20 | **Assinatura das chamadas do agente: ADV1-HMAC-SHA256** (E09-03). `Authorization: Agent <agentId>.<assinatura>`, `X-Agent-Timestamp` (segundos Unix) e `X-Agent-Nonce` (16–64 base64url). Texto canônico = algoritmo, método, alvo da requisição (caminho + query como enviados), timestamp, nonce e SHA-256 hex dos bytes do corpo como trafegam (comprimidos, se gzip), separados por `\n`. Chave = os 32 bytes do segredo individual; assinatura em base64url sem padding. Janela de ±300 s e nonce de uso único no Redis por 600 s. Especificação em `packages/contracts/src/agent/signature.ts`, vetores em `fixtures/agent/hmac/`. | Funciona de ponta a ponta mesmo com o TLS terminado na Cloudflare (ARCHITECTURE §7): a borda não forja nem reaproveita requisições. Assinar os bytes do corpo (e não o JSON reinterpretado) evita ambiguidade de serialização entre Go e Node. |
| T-50 | 2026-12-20 | **Catálogo de métricas normalizadas** (E10-01) em `packages/contracts/src/metrics/` (`METRIC_CATALOG`, versão `METRIC_CATALOG_VERSION = 1`): nome, tipo (`gauge`/`counter`), unidade (`bool`, `count`, `sessions`, `connections`, `bytes`, `ratio`, `ms`), labels permitidos e engines; `validateMetricSample(amostra, engine)` devolve a lista de problemas (métrica desconhecida, tipo, unidade, faixa do valor, label reservado, label fora da whitelist, valor de label vazio/longo/com caractere de controle). Labels que o agente pode enviar: só `database` e `wait_class`; os reservados (`organization_id`, `instance_id`, `engine`, `environment`, `collector`) vêm do backend. Duas métricas além dos exemplos do §8.4: **`db_connections_max`** (sem ela a DB-004 não tem denominador) e **`db_collector_up`** (base da DB-010). `db_connections_total` segue o nome do documento mestre, mas é **gauge**. Todas as métricas valem para as três engines na versão 1. | Uma fonte só para o agente, a ingestão (Agent Gateway) e as regras; mudar o significado de uma métrica obriga a subir a versão. Labels por métrica e a semântica de `db_query_duration_ms` (média no intervalo) são **provisórios** até o agente Go implementar os coletores. |
| T-51 | 2026-12-20 | **Rule engine puro** (E11-01) em `packages/diagnostics`: `evaluate(entrada, ruleSet, opções)` sem relógio, rede ou banco. Entrada própria (`evaluationInputSchema`): instância (engine, versão, capabilities), `windowEnd` em epoch ms UTC, séries `{ metric, labels, samples[{t, v}] }` com métrica do catálogo (T-50) e coletores esperados com intervalo. Cada regra corta as séries na própria janela (`windowMs`). Regras versionadas (`RuleRegistry`, maior versão vence) dentro de um `RuleSet` também versionado. Dado ausente nunca conta como violação: buraco entre amostras quebra o trecho contínuo e métrica sem amostra dá `insufficient_data`. Todo finding exige evidência (ref `E1..En`, no máximo 120 pontos por evidência). `dedupKey = regra:instância:assunto`. Cada regra declara a dimensão do Health Score que afeta. | Determinístico e testável com fixtures, sem VictoriaMetrics; o worker poderá montar a entrada pelo `MetricsQueryService` (E10-02) sem mudar as regras. Detalhes em [DIAGNOSTICS.md](DIAGNOSTICS.md). |
| T-52 | 2026-12-20 | **Parâmetros de regra com marca de provisório**: limiar, janela e duração são `ParamSpec { value, unit, provisional, description }`, sobreponíveis por chamada (`options.params[regra]`; chave desconhecida, negativo ou janela zero são erro). O finding registra o valor usado e se ainda era o padrão provisório. Severidades de cada regra também marcadas como provisórias (`severityProvisional`). | O documento mestre não define limiares, janelas nem severidade por regra; nada disso pode virar definitivo sem o responsável (P-29). |
| T-53 | 2026-12-20 | **DB-010 por coletor, com dois sinais**: silêncio (coletor esperado sem nenhuma amostra há mais de `intervalo × missedIntervals`, HIGH) e falha explícita (`db_collector_up = 0` em `minConsecutiveFailures` coletas seguidas, MEDIUM). O silêncio olha qualquer métrica com o label `collector`. | Separa "o agente não manda nada" de "o agente manda, mas o coletor falha"; os dois têm causas e recomendações diferentes. |
| T-54 | 2026-12-20 | **DB-001 por duração contínua de `db_up = 0`** (padrão provisório: 60 s, buraco máximo 2 min, janela 15 min, CRITICAL). Vale o trecho mais longo da janela; com várias séries no mesmo instante vale a pior. A DB-001 não abre finding por falta de dados. | Uma única coleta falha (timeout pontual) não é indisponibilidade; ausência de dados já é a DB-010, e misturar as duas daria dois findings para a mesma causa. |
| T-55 | 2026-12-20 | **DB-002 pela soma de sessões bloqueadas da instância, com duração mínima** (padrão provisório: ≥ 1 sessão por 2 min, HIGH a partir de pico de 10, buraco máximo 3 min). A evidência traz a distribuição por banco no instante do pico. | Bloqueio curto é normal em carga transacional; só bloqueio persistente é diagnóstico. O agregado por instância evita um finding por banco para a mesma cadeia de bloqueio. Sem dados de sessão (SQL, session id) na evidência: só contagens, como manda §20. |
| T-56 | 2026-12-20 | **DB-004 pelo uso relativo ao limite configurado** (`db_connections_total ÷ db_connections_max`; padrão provisório: ≥ 90% por 5 min, CRITICAL a partir de pico de 98%, buraco máximo 3 min). O limite vale a partir do instante em que foi informado. | Número absoluto de conexões não diz nada sem o limite da instância; usar o limite vigente em cada amostra evita falso positivo quando o DBA aumenta o limite durante a janela. |

