# AI Database Advisor

Plataforma SaaS B2B de inteligência e diagnóstico de bancos de dados (SQL Server, PostgreSQL, Oracle).

**Estado atual:** Sprint 1 em andamento — base do monorepo (S1-01 a S1-05). Ainda não há API, app nem agente.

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
```

A cada rodada:

```bash
bash scripts/vm-test.sh
```

O script imprime um resumo `PASS/FAIL` curto, pronto para colar no chat.

## Estrutura

```text
apps/            # marketing (site público, Next.js — S1-18); app, api, worker a partir da S1-08
packages/        # core, config (prontos); demais domínios nas próximas tarefas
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
