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
| [docs/ONBOARDING.md](docs/ONBOARDING.md)         | Instalação do agente em 2–3 cliques                                 |
| [docs/ROADMAP.md](docs/ROADMAP.md)               | Definition of Done, Sprint 1, backlog e primeiros passos            |
| [docs/DECISIONS.md](docs/DECISIONS.md)           | Decisões, pendências e ADRs ([docs/adr](docs/adr))                  |
| [docs/SECURITY.md](docs/SECURITY.md)             | Autenticação, sessões, isolamento (RLS), RBAC, auditoria            |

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
bash scripts/vm-test.sh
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

## Estrutura

```text
apps/            # api, app (web autenticado), worker, marketing (site público)
packages/        # core, config, contracts, database, audit, auth, organizations, notifications
agent/           # agente Go (Sprint 4)
infrastructure/  # docker compose de desenvolvimento
scripts/         # fronteiras entre pacotes, vm-test.sh, setup do PostgreSQL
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

1. No painel da Cloudflare: **Zero Trust → Networks → Tunnels → Create a tunnel** (Cloudflared).
   Copie o token. Em **Public hostnames**, crie os dois hostnames acima apontando para
   `http://traefik:8081` (cloudflared em contêiner) ou `http://127.0.0.1:8081` (cloudflared já
   instalado na VM).
2. No `infrastructure/docker/.env` da VM, preencha o bloco "Publicação pelo Cloudflare Tunnel" do
   `.env.example` (hostnames, URLs, `COMPOSE_PROFILES=tunnel` e `CLOUDFLARE_TUNNEL_TOKEN`).
3. `bash scripts/vm-test.sh` — sobe tudo (inclusive o `cloudflared`) e testa os hostnames públicos.

A entrada `:8081` do Traefik é exclusiva do túnel: ali toda requisição é tratada como HTTPS e os
cookies saem com `Secure`. **Recomendado:** proteger os dois hostnames com **Cloudflare Access**
(Zero Trust → Access → Applications, política por e-mail) enquanto for ambiente de teste. Ainda não
há provedor de e-mail: os links de confirmação e de convite ficam no outbox do worker.
