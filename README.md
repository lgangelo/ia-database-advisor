# AI Database Advisor

Plataforma SaaS B2B de inteligência e diagnóstico de bancos de dados (SQL Server, PostgreSQL, Oracle).

**Estado atual:** Sprint 1 concluída — cadastro, verificação de e-mail, login, organizações, membros,
convites, RBAC, auditoria e isolamento entre organizações (RLS), com API, app web, worker e site
público. Ainda não há agente, diagnóstico, IA nem billing (ver [docs/ROADMAP.md](docs/ROADMAP.md)).

## Documentação

| Documento                                        | Conteúdo                                                            |
| ------------------------------------------------ | ------------------------------------------------------------------- |
| [docs/PRODUCT.md](docs/PRODUCT.md)               | Documento mestre do produto (fonte oficial)                         |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)     | Inconsistências, riscos, estrutura do monorepo, módulos, Cloudflare |
| [docs/DATABASE_MODEL.md](docs/DATABASE_MODEL.md) | Modelo de dados inicial e estratégia de isolamento                  |
| [docs/API_CONTRACTS.md](docs/API_CONTRACTS.md)   | Contratos frontend/API/worker/agente/VM/LLM/webhooks                |
| [docs/BILLING.md](docs/BILLING.md)               | Vida do cliente, assinatura, catálogo e simulação de cobrança       |
| [docs/ONBOARDING.md](docs/ONBOARDING.md)         | Instalação do agente em 2–3 cliques                                 |
| [docs/ROADMAP.md](docs/ROADMAP.md)               | Definition of Done, Sprint 1, backlog e primeiros passos            |
| [docs/DECISIONS.md](docs/DECISIONS.md)           | Decisões, pendências e ADRs ([docs/adr](docs/adr))                  |
| [docs/SECURITY.md](docs/SECURITY.md)             | Autenticação, sessões, isolamento (RLS), RBAC, auditoria            |
| [docs/GLOSSARIO.md](docs/GLOSSARIO.md)           | Nomes usados nas telas e o termo técnico de cada um                 |

## Desenvolvimento local (Windows/macOS/Linux)

Requisitos: Node 26 e pnpm 12.

```bash
pnpm install
pnpm verify   # formatação, lint, fronteiras, typecheck, testes e build
```

## Testes na VM (Rocky Linux 10 com Docker e PostgreSQL — D-09)

Uma vez só, na VM:

```bash
git clone https://github.com/lgangelo/ia-database-advisor.git && cd ia-database-advisor
cp infrastructure/docker/.env.example infrastructure/docker/.env   # preencha as senhas
sudo -u postgres psql -v migrator_pw="'<senha>'" -v app_pw="'<senha>'" -f scripts/vm/setup-postgres.sql
bash scripts/vm/allow-docker-postgres.sh   # API e migrations (em contêiner) acessam o PostgreSQL da VM
```

As senhas do PostgreSQL e do Redis vão dentro de URLs: use só caracteres seguros (ex.: `openssl rand -hex 32`).
O `JWT_SECRET` de desenvolvimento é gerado pelo `vm-test.sh` na primeira rodada, se faltar.

Com o compose no ar, o app fica em `http://app.localhost:8080` (API na mesma origem, em `/api`) e o site
em `http://localhost:8080`, ambos pelo Traefik. Para abrir do seu computador, faça um túnel SSH
(`ssh -L 8080:127.0.0.1:8080 <vm>`); `*.localhost` resolve para a sua máquina em navegadores modernos.
Os e-mails de desenvolvimento (verificação, convites) ficam no volume do worker:
`docker compose -f infrastructure/docker/compose.dev.yml exec worker ls /var/lib/advisor/email-outbox`.

A cada rodada:

```bash
bash scripts/vm-test.sh          # validação completa
bash scripts/vm/update.sh        # só publica a main (os testes do commit rodam no CI)
```

O script imprime um resumo `PASS/FAIL` curto, pronto para colar no chat. Ele também sobe o `worker`
(imagem de `apps/worker/Dockerfile`) e roda os testes de integração em duas etapas: PostgreSQL
(contêiner com `--network host`) e Redis (contêiner conectado à rede interna `advisor-dev_backend`,
com `REDIS_URL=redis://:<senha>@redis:6379`). A `REDIS_PASSWORD` precisa ser segura para URL
(ex.: `openssl rand -hex 32`).

## Worker e e-mails em desenvolvimento

O `apps/worker` consome a fila `notifications.email` (BullMQ). Ainda não há provedor de e-mail
(DECISIONS P-08): cada e-mail é gravado como JSON na pasta `EMAIL_OUTBOX_DIR`. No compose:

```bash
docker compose -f infrastructure/docker/compose.dev.yml --env-file infrastructure/docker/.env \
  exec worker ls /var/lib/advisor/email-outbox
```

Jobs que esgotam as 5 tentativas (backoff exponencial) ou têm payload inválido vão para a fila
`notifications.email.dlq` com o motivo.

Testes de integração com um Redis local (fora da VM):

```bash
REDIS_URL=redis://:<senha>@localhost:6379 pnpm turbo run test:integration \
  --filter @advisor/notifications --filter @advisor/worker
```

Sem `REDIS_URL`, esses testes são ignorados (skipped).

## Imagens de produção e staging (E01-25)

As quatro imagens (`api`, `worker`, `app`, `marketing`) saem de um commit, com tag = commit:

```bash
bash scripts/build-images.sh --env-file infrastructure/docker/.env.staging   # imprime ADVISOR_VERSION
```

O staging (`infrastructure/docker/compose.staging.yml`) roda essas imagens na mesma VM, isolado do
dev (projeto `advisor-staging`, banco `advisor_staging`, Traefik em `127.0.0.1:8180`). Preparação
única: copie `infrastructure/docker/.env.staging.example` para `.env.staging`, preencha as versões
fixas das imagens de terceiros e os segredos próprios, e rode de novo `scripts/vm/setup-postgres.sql`
e `scripts/vm/allow-docker-postgres.sh` (criam e liberam o `advisor_staging`). Com o `.env.staging`
presente, o `vm-test.sh` gera as imagens, aplica as migrations e sobe o staging; sem ele, o passo
aparece como `SKIP`.

## Estrutura

```text
apps/            # api, app (web autenticado), worker, marketing (site público)
packages/        # core, config, contracts, database, audit, auth, organizations, notifications, monitoring
agent/           # agente Go (Sprint 4)
infrastructure/  # docker compose de desenvolvimento e de staging
scripts/         # fronteiras entre pacotes, vm-test.sh, build-images.sh, setup do PostgreSQL
docs/            # documentação técnica e decisões
```

## Site público (`apps/marketing`)

Next.js (App Router) com `output: 'standalone'`. Login e cadastro **não** ficam aqui: os links
"Entrar" e "Criar conta" apontam para o app (`NEXT_PUBLIC_APP_URL`, padrão `http://app.localhost`).

```bash
pnpm --filter @advisor/marketing dev     # http://localhost:3000
```

| Variável               | Padrão                 | Uso                                  |
| ---------------------- | ---------------------- | ------------------------------------ |
| `NEXT_PUBLIC_APP_URL`  | `http://app.localhost` | links Entrar/Criar conta e CTA       |
| `NEXT_PUBLIC_SITE_URL` | `http://localhost`     | URLs absolutas do sitemap e metadata |

O nome do produto é provisório e fica numa única constante (`apps/marketing/src/lib/site.ts`);
os tokens visuais ficam em `apps/marketing/src/app/tokens.css` (identidade visual pendente, P-10).

**Tema visual provisório.** Visual escuro ("dark-first") com destaque ciano, só com fontes do
sistema e CSS puro (sem fontes, imagens ou scripts externos). Cores, fontes, raios e movimento são
variáveis em `tokens.css` — o mesmo conjunto em `apps/app/src/app/tokens.css`; trocar a identidade
(P-10) é trocar esses dois arquivos. A ilustração do hero é marcada como "Exemplo ilustrativo".

No compose de desenvolvimento, o serviço `marketing` responde via Traefik em `localhost` e
`www.localhost`, sem porta publicada.

## App web (`apps/app`)

Next.js com `output: 'standalone'`, servido em `app.<domínio>`; a API responde no mesmo host em
`/api` (Traefik). Em desenvolvimento local, o `next dev` repassa `/api/*` para `API_INTERNAL_URL`
(padrão `http://localhost:3000`):

```bash
pnpm --filter @advisor/app dev     # http://localhost:3001 (precisa da API rodando)
```

Telas: entrar, criar conta, confirmar e-mail, organizações, membros (papel e remoção) e convites
(enviar, revogar, aceitar). A autorização é sempre da API; o app só esconde o que o papel não permite.

## Publicação para testes (Cloudflare Tunnel — D-10, D-11)

| Hostname                           | Serviço                  |
| ---------------------------------- | ------------------------ |
| `advisor.btechsecurity.com.br`     | site público             |
| `advisor-app.btechsecurity.com.br` | app, com a API em `/api` |

Túnel **gerenciado localmente** pelo `cloudflared` instalado na VM: sem painel Zero Trust, o próprio
`cloudflared` cria os registros DNS (CNAME) na zona. Ele entrega tudo na entrada exclusiva do túnel
no Traefik (`127.0.0.1:8081`), que trata as requisições como HTTPS (cookies `Secure`) e acrescenta
`X-Robots-Tag: noindex, nofollow` (nada indexado enquanto a marca não for definida). Passo a passo
em [docs/TUNNEL.md](docs/TUNNEL.md).

Ainda não há provedor de e-mail: os links de confirmação e de convite ficam no outbox do worker.
