# SECURITY — AI Database Advisor

**Status:** v0.1 — o que está **implementado** ao fim da Sprint 1 (2026-12-20). Itens futuros ficam
marcados como tal e não devem ser tratados como prontos.
**Relacionados:** [ARCHITECTURE.md](ARCHITECTURE.md) · [DATABASE_MODEL.md](DATABASE_MODEL.md) ·
[API_CONTRACTS.md](API_CONTRACTS.md) · [DECISIONS.md](DECISIONS.md)

Para relatar uma vulnerabilidade: o canal oficial ainda não foi definido (pendência de negócio).
Até lá, fale diretamente com o responsável pelo repositório; não abra issue pública.

---

## 1. Autenticação

| Item | Implementação | Onde |
|---|---|---|
| Senha | argon2id (19 MiB, 2 iterações, 1 thread — mínimo OWASP); mínimo de 12 caracteres (contrato) | `packages/auth/src/crypto.ts` |
| Usuário inexistente | o login gasta o mesmo tempo de uma verificação real (`burnPasswordCheck`) e devolve o mesmo erro `AUTH_INVALID_CREDENTIALS` | `auth.service.ts` |
| Bloqueio | por par (conta, IP de origem; IPv6 pelo /64): a partir da 5ª senha errada seguida, aquele IP espera 30 s, depois 1, 2, 4, 8 e 15 min a cada nova falha; outros IPs entram normalmente, então quem só sabe o e-mail não tranca a vítima. Teto global por conta: 50 falhas em 1 h geram alerta no log (`auth.login_account_ceiling`) e bloqueiam por 1 h só os IPs que nunca tiveram login bem-sucedido nessa conta. Resposta sempre a mesma (`AUTH_INVALID_CREDENTIALS`, com o tempo de uma verificação real). Os contadores sobem numa única instrução SQL (tentativas em paralelo contam todas); a redefinição de senha zera tudo | `packages/auth/src/policy.ts`, `auth.service.ts`, migration `0008` |
| Cadastro | resposta idêntica (`202`) para e-mail novo ou já existente: não enumera contas | `auth.controller.ts` |
| Verificação de e-mail | token aleatório de 256 bits, guardado só como SHA-256, uso único, 24 h. Reenvio com resposta neutra, no máximo 1 por minuto por conta, invalida os links anteriores | `auth.service.ts` |
| Links com token (verificação, redefinição, convite) | o token vai no fragmento (`#token=`), que o navegador não envia: não chega ao Traefik nem ao access log. O app lê de `location.hash` (ainda aceita `?token=` dos links antigos) e limpa a URL com `history.replaceState`. O token do convite fica no `localStorage` por até 24 h, ou até o aceite ou a recusa, porque o caminho passa por cadastro, confirmação em outra aba e login (T-154). Sozinho ele só mostra o convite: o aceite exige a sessão do e-mail convidado, já confirmado | `apps/app/src/lib/link-token.ts` |
| Criar organização, aceitar convite | exigem e-mail verificado | `packages/organizations` |
| Destino após o login (`?proximo=`) | resolvido como o navegador faz (remove TAB/CR/LF, trata `\` como `/`) e aceito só se continuar na mesma origem: sem open redirect | `apps/app/src/lib/api.ts` (`safeNext`) |
| Sessões ativas (E01-22) | o usuário lista os aparelhos (navegador, IP, datas) e encerra um ou todos os outros; vale na hora, porque cada requisição confere se a sessão foi revogada; só enxerga e encerra as próprias sessões; auditado (`auth.session_revoked`, `auth.sessions_revoked_others`) | `auth.service.ts`, `/conta/sessoes` |
| Redefinição de senha (E01-21) | pedido com resposta neutra (`202`); link de uso único válido por 1 h, só o SHA-256 no banco; no máximo 1 e-mail por conta por minuto e cada pedido invalida os links anteriores; ao trocar, **todas** as sessões são encerradas, a conta é desbloqueada e o e-mail é dado como confirmado | `auth.service.ts`, migration `0002` |

Pendente: MFA, SSO.

Pendências conhecidas (mudam o comportamento do produto; aguardam decisão do responsável):

- **Enumeração por tempo em cadastro e "esqueci a senha":** a resposta é a mesma (`202`), mas o tempo
  não. O argon2id do cadastro já roda nos dois caminhos, mas só o e-mail novo grava token e auditoria e
  enfileira o e-mail; o pedido de redefinição só gera token e e-mail quando a conta existe. Medindo o
  tempo, dá para saber se um e-mail tem conta. Correção possível: fazer o trabalho caro e o enfileiramento em segundo
  plano nos dois casos, ou igualar o tempo de resposta.
- **Login antes de confirmar o e-mail:** hoje a conta entra sem e-mail verificado (só criar
  organização e aceitar convite exigem verificação). Exigir a verificação no login muda o fluxo de
  cadastro.
- **CAPTCHA** no login e no cadastro: fora por ora, porque exige escolher um fornecedor externo.

Recomendação da segunda revisão (2026-12-24), para decisão do responsável:

| Tema | Recomendação |
|---|---|
| CAPTCHA | Ainda não. O bloqueio progressivo por conta e por IP (migration `0008`) e o rate limit cobrem o piloto. Ligar só se aparecer abuso de cadastro, e então um desafio sem rastreamento (ex.: Cloudflare Turnstile, já que a borda é Cloudflare), só depois de N falhas. |
| Login antes de confirmar o e-mail | Exigir a confirmação no login (`403 AUTH_EMAIL_NOT_VERIFIED` com reenvio na tela). A conta não verificada já não cria organização nem aceita convite, então hoje o ganho de entrar sem confirmar é quase nenhum, e a mudança fecha o uso de e-mails alheios. |
| MFA | TOTP opcional por usuário, obrigatório para owner e admin quando a organização quiser, antes do primeiro cliente pagante. Códigos de recuperação de uso único com hash. WebAuthn depois. |
| Enumeração por tempo | Enfileirar o e-mail e o trabalho caro nos dois caminhos (conta existe ou não), em vez de igualar tempo com espera. |

## 2. Sessões e cookies

- **Access token:** JWT HS256 (`jose`), 10 min, no cookie `__Host-adv_access` (`HttpOnly; Secure; SameSite=Lax; Path=/`).
  Cada request autenticado confere também a linha da sessão no banco: logout e revogação valem na hora,
  sem esperar o JWT expirar.
- **Refresh token:** opaco (256 bits), guardado só como SHA-256, 30 dias, no cookie `adv_refresh`
  (`HttpOnly; Secure; SameSite=Strict; Path=/api/v1/auth`). Toda renovação **rotaciona** o token;
  reapresentar um token já rotacionado revoga a família inteira (sinal de roubo). Exceção: nos
  primeiros 30 s depois da rotação é tratado como duas abas renovando juntas (`409`, sem revogar).
  O custo é que um token roubado e usado nesses 30 s não derruba a família, mas também não gera
  sessão nova. Falha de infraestrutura no refresh não apaga os cookies.
- **CSRF:** a comparação é feita em bytes; um cabeçalho com caracteres não ASCII é recusado (`403`).
- **Prefixo `__Host-`:** em HTTPS, os cookies de acesso e de CSRF se chamam `__Host-adv_access` e
  `__Host-adv_csrf`: o navegador só os aceita com `Secure`, `Path=/` e sem `Domain`, então um subdomínio
  irmão ou uma página em http não consegue plantá-los (cookie tossing contra o CSRF ou fixação de
  sessão). Em HTTPS a API só lê esses nomes. Em http (desenvolvimento, entrada local da VM) os nomes
  ficam sem prefixo, porque `__Host-` exige `Secure`. O refresh (`adv_refresh`, path restrito) não
  muda. Consequência da troca: sessões abertas antes dela precisam de novo login.
- **CSRF:** double submit. O cookie `__Host-adv_csrf` (`adv_csrf` em http; legível pelo JS) tem de ser repetido no header
  `X-CSRF-Token` em todo método mutável que traga cookie de sessão. Cadastro, login e verificação de
  e-mail dispensam (não há sessão a proteger).
- **Origem e formato (todas as rotas, inclusive login e cadastro):** em POST/PUT/PATCH/DELETE, a API
  recusa com `403` um `Origin` que não seja a própria origem nem esteja em `CORS_ORIGINS`, e um
  `Sec-Fetch-Site: cross-site` sem origem permitida. O corpo só é aceito em JSON (`415` para
  urlencoded, multipart, text/plain): o parser urlencoded padrão do Nest está desligado. Assim um
  formulário de outro site não consegue logar a vítima na conta do atacante (CSRF de login), mesmo nas
  rotas que dispensam o token CSRF. As rotas `/agent/*` ficam de fora: não vêm de navegador, leem o
  corpo cru (gzip) e são autenticadas por HMAC (`apps/api/src/http/request-origin.ts`). O mesmo vale
  para `/api/v1/webhooks/*`: servidor a servidor, com a assinatura do provedor conferida sobre o corpo
  exato recebido (T-143).
- **Rotas protegidas por padrão:** o `AuthGuard` é global; rota pública precisa de `@Public()` explícito.
- **Mesma origem (T-23):** app e API respondem no mesmo host (`app.<domínio>` e `app.<domínio>/api`),
  então os cookies são first-party e o navegador não precisa de CORS.
- `COOKIE_SECURE`: padrão `true`. No compose vale `auto` (T-25): `Secure` quando o proxy confiável
  informa HTTPS — o Traefik só faz isso na entrada exclusiva do túnel. `false` só em desenvolvimento:
  com `NODE_ENV=production` a API não sobe com `COOKIE_SECURE=false` nem com origem em `CORS_ORIGINS`
  fora de https (http só em `localhost`/`*.localhost`, a entrada local da VM).

## 3. Isolamento entre organizações (multi-tenant)

Defesa em profundidade, com três camadas independentes:

1. **Aplicação:** a organização vem na URL (`/api/v1/orgs/:orgId`). O `TenantGuard` confere a
   membership ativa a cada request: quem não é membro recebe **404** (não revela que a organização
   existe); membro sem permissão recebe **403**. Rota de organização sem `@Can(...)` falha fechada (erro).
2. **Banco (RLS):** tabelas de tenant com `ENABLE` + `FORCE ROW LEVEL SECURITY`. A API abre uma
   transação por operação e define o contexto com `set_config(..., true)`; sem contexto, nenhuma linha
   aparece. Detalhes por tabela em [DATABASE_MODEL.md §1.1](DATABASE_MODEL.md).
3. **Papéis de banco:** a API conecta como `advisor_app` — sem `BYPASSRLS`, sem `DELETE` em nenhuma
   tabela, só `SELECT`/`INSERT` em `audit_logs`. Migrations rodam com `advisor_migrator`, separado.
   A única exclusão de dados é o expurgo de organizações encerradas há 30 dias (D-12): função
   `SECURITY DEFINER` com `EXECUTE` concedido ao `advisor_app`, e políticas de `DELETE` que só
   alcançam linhas de organização encerrada e vencida.

Provas automatizadas (rodam na VM a cada entrega):

- `packages/database/src/rls.int.test.ts` — o RLS sozinho, sem a aplicação: sem contexto não vê nada,
  a org A não lê nem altera a B, o contexto não vaza entre transações, `advisor_app` não apaga nada.
- `apps/api/src/tenant-isolation.int.test.ts` — HTTP + PostgreSQL reais: os 5 papéis da org A contra
  9 endpoints da org B, sempre 404; regras de papel; convites só para o e-mail certo.

Dashboard por banco (E10-03): a API lê métricas só pelo `MetricsQueryService`, que confere o banco sob
RLS e põe os rótulos de tenant no seletor; o navegador nunca fala com o VictoriaMetrics (as rotas
`/api/v1/query*` e `/export` não existem na API). Os gráficos (Apache ECharts, servido pelo próprio app)
não pedem mudança na CSP: não injetam `<style>` nem usam `eval` nos módulos importados (T-97).

## 4. Autorização (RBAC)

Matriz em código, versionada e testada: `packages/organizations/src/permissions.ts`
(tabela em [DATABASE_MODEL.md §2.1](DATABASE_MODEL.md)). Invariantes:

- admin não promove a owner nem altera ou remove um owner;
- uma organização nunca fica sem owner ativo (verificado com `SELECT ... FOR UPDATE`, sem corrida);
- removido perde o acesso imediatamente (a membership é conferida a cada request).

Convites: 7 dias, token guardado só como hash, aceitos somente pelo e-mail convidado e já verificado.
No banco, quem só tem o token (sem o contexto da organização) consegue apenas registrar o aceite:
mudar organização, papel, e-mail, hash ou validade do convite é recusado por trigger (migration `0007`).

## 5. Proteções HTTP

- **Rate limit** (Redis, por IP; IPv6 conta pelo prefixo /64, que um único cliente costuma controlar): cadastro 5/min, login 10/min, verificação 10/min, refresh 30/min,
  pedido de redefinição de senha 5/min, redefinição 10/min,
  aceite de convite 10/min, criar organização 10/h, convites 30/h. Resposta `429` com `Retry-After`.
- **IP real:** `CF-Connecting-IP` só é aceito quando `TRUST_CF_CONNECTING_IP=true` e a requisição veio
  de um proxy confiável. No compose, a entrada local do Traefik apaga esse cabeçalho; só a Cloudflare o define.
- **Cabeçalhos:** `helmet` na API; no app, cabeçalhos de segurança no `next.config.ts`
  (`X-Frame-Options: DENY`, `nosniff`, `Referrer-Policy`, `Permissions-Policy`); páginas do app com `noindex`.
- **Erros:** `application/problem+json` com `code` estável e `requestId`; sem stack trace para o cliente.
- **Redirecionamento pós-login:** só para caminhos internos (sem open redirect).

## 6. Auditoria e logs

- `audit_logs` é append-only para a aplicação (sem `UPDATE`/`DELETE`). A exceção é o expurgo de uma
  organização encerrada há 30 dias, que apaga a auditoria dela e deixa só um evento global
  `organization.purged` (id e contagens). Eventos: cadastro, verificação,
  login (sucesso; falha com o motivo, inclusive conta bloqueada), logout, reuso de refresh; criação/alteração de organização,
  mudança de papel, remoção, convite criado/revogado/aceito.
- `recordAudit` **recusa** metadados cujo nome pareça segredo (`password`, `token`, `secret`, `hash`,
  `cookie`, `authorization`). Há teste que procura senhas e tokens no conteúdo gravado.
- Logs da API em JSON (pino) com `requestId`; o log de acesso não registra corpo, cookies nem cabeçalhos sensíveis.
  O log de erro 500 guarda só `type`, `message`, `code`, `constraint`, `table`, `schema`, `column` e
  `stack`: `detail`, `where` e parâmetros dos erros do pg (com valores de linhas) ficam de fora.
- Fila de e-mail: jobs com link de token (verificação, redefinição, convite) saem do Redis assim que
  concluem ou falham de vez (`removeOnComplete`/`removeOnFail: true`); a DLQ guarda só o id do job e o
  template, sem destinatário nem link.
- Pendente: quem pode ler eventos de identidade sem organização (`organization_id` NULL) — hoje ninguém
  pelo app; será decidido junto com a tela de auditoria.

## 7. Segredos e infraestrutura

- Segredos só por variável de ambiente (`JWT_SECRET` com mínimo de 32 caracteres, senhas do PostgreSQL
  e do Redis); `.env` fora do git. Nada de segredo em imagem Docker.
- PostgreSQL, Redis e VictoriaMetrics não publicam porta; API, app e worker também não. Só o Traefik
  escuta, e no desenvolvimento apenas em `127.0.0.1`. O `vm-test.sh` verifica isso a cada rodada.
- Em produção a entrada é pela Cloudflare Tunnel (D-10): nenhuma porta de entrada aberta na VM.
- Contêineres de runtime rodam como usuário sem privilégio (`node`).
- Staging (E01-25, T-27): imagens só do commit (tag e rótulo OCI), sem `build:`; contêineres com sistema
  de arquivos read-only, `cap_drop: ALL`, `no-new-privileges`, `init` e limites de memória; versões de
  terceiros fixadas no `.env.staging` (o compose recusa subir sem elas); segredos próprios, separados
  dos do dev. O Traefik de cada ambiente só enxerga os contêineres do próprio projeto.
- Telemetria de ferramentas (Turborepo, Next.js) desligada em scripts e imagens (T-24).
- Métricas da plataforma (E01-24) saem por push para o VictoriaMetrics interno: não existe endpoint de
  métricas nos apps, logo nada a publicar no Traefik ou no túnel. Rótulos sem `orgId`, `userId` ou ids
  de URL (o registro recusa esses nomes; o `vm-test.sh` procura UUID no rótulo `route`). O log de falha
  de envio não inclui a URL.

## 7.1 Alertas por e-mail, Telegram e Microsoft Teams (T-127, T-161)

- O Telegram, o Teams e o servidor de e-mail são terceiros: a mensagem leva só organização, banco, o texto comum da regra e um link que exige login. Texto técnico, consulta, usuário e evidência nunca saem (P-15).
- E-mail só para membro ativo com endereço confirmado, conferido de novo a cada envio: quem sai da organização para de receber.
- Conversa do Telegram: código aleatório de 256 bits, uso único, 15 minutos, só o hash no banco. **Quem estiver no grupo conectado lê os alertas**, mesmo sem conta no Advisor; remover alguém da organização não o tira do grupo.
- `TELEGRAM_BOT_TOKEN` e `SMTP_PASSWORD` ficam só no worker e nunca aparecem em log ou erro. O texto que as pessoas mandam ao bot não é guardado.
- Microsoft Teams (T-161): o endereço do webhook vale como senha do canal. Fica cifrado com AES-256-GCM (`ALERT_WEBHOOK_KEY`, na api e no worker, fora do banco), preso à organização e ao destino; não volta pela API, não entra em log, erro ou auditoria. Contra SSRF, só https na porta padrão e só `*.api.powerplatform.com` e `*.logic.azure.com`, conferidos no cadastro e a cada envio, sem seguir redirecionamento e sem ler a resposta. **Quem lê o canal lê os alertas**, mesmo sem conta no Advisor. Se o endereço vazar, apague o fluxo no Teams e troque o endereço no app.
- Limite diário de e-mails (T-159): conta só alertas, por organização e por pessoa, com reserva antes do envio. Alerta que não coube nunca é apagado: espera o resumo, e a tela mostra. Confirmação de conta, troca de senha e convite não passam por esse limite, para que muitos alertas não impeçam alguém de entrar.
- Janela de manutenção (T-158) cala alertas, então só owner e admin criam, mudam ou apagam, e cada mudança fica na auditoria com autor, alvo e horário. O problema nunca some das telas durante a janela.

## 8. Agentes (Sprint 3)

- **Enrollment**: token `aet_` de 256 bits, uso único, 15 min por padrão e no máximo 1 h
  (`AGENT_ENROLLMENT_TTL_SEC`), só o SHA-256 no banco; aparece uma vez na resposta
  (`Cache-Control: no-store`). Gerar novo comando revoga o anterior. Reuso de token já usado é recusado
  (`401`), registrado como `agent.enrollment_reused` na auditoria e **revoga a credencial emitida no
  primeiro uso** (quem usou primeiro pode ter sido o invasor; o dono gera um comando novo).
- **Comando de instalação só por https**: `APP_URL`, `AGENT_INSTALL_BASE_URL` e `AGENT_API_URL` (e o
  comando gerado) recusam `http://`, salvo `localhost` e `*.localhost`, que não saem da máquina: por
  http, um intermediário na rede trocaria o script que roda como root.
- **Credencial**: segredo individual de 256 bits, cifrado com AES-256-GCM (`AGENT_CREDENTIAL_KEY`, fora do
  banco; T-32), com organização e agente como dado associado (formato v2): uma credencial copiada para a
  linha de outro agente não decifra. Credenciais antigas (v1, sem dado associado) continuam lidas até a
  reinstalação do agente. O enroll de novo (reinstalação) desativa a credencial anterior. Revogar no app corta a
  credencial na chamada seguinte.
- **Cada chamada** é assinada (ADV1-HMAC-SHA256, T-31): método, caminho, timestamp, nonce e hash dos bytes
  do corpo. Janela de ±5 min, nonce de uso único no Redis (10 min), comparação em tempo constante. A
  organização e o agente vêm só da assinatura: rótulos `organization_id`, `agent_id`, `instance_id` etc.
  enviados pelo agente são recusados, e o banco precisa ser do próprio agente.
- **Nunca em log**: o segredo, o token de enrollment e a assinatura não vão para log nem para a auditoria
  (só o fingerprint da credencial). O logger já redige `authorization`, `token`, `secret` e
  `credential`; os testes de integração e o `vm-test.sh` procuram o segredo nos logs.
- **Isolamento**: RLS em todas as tabelas novas, inclusive no contexto do próprio agente (T-34); FKs
  compostas `(organization_id, agent_id)` impedem referência cruzada entre organizações; séries no
  VictoriaMetrics sempre com `organization_id` injetado pelo backend.
- **Limites** (política piloto, T-33): corpo ≤ 1 MiB (≤ 8 MiB descomprimido), lotes por minuto por agente,
  amostras por lote e séries por banco; limite por IP nas rotas do agente.
- A rota `/agent/` é servida pelo Traefik na mesma origem do app; não há cookie nem CSRF nesse namespace.
- **Métricas do servidor (E09-25, T-121)**: com o recurso `host_metrics.collect` liberado, a config
  remota liga a coleta e o agente passa a mandar números da máquina (CPU, memória, swap, carga, espaço,
  E/S de disco, tráfego de rede, tempo ligado). Dados novos guardados: **nomes de pontos de montagem**
  (`mount`, ex. `/var/lib/pgsql`), **nomes de disco** (`device`, ex. `sda`) e **nomes de interface**
  (`interface`, ex. `eth0`). Nenhum conteúdo de arquivo, processo, usuário ou endereço IP. Esses nomes
  podem revelar a organização interna do servidor: são do cliente, vivem só nas séries da organização
  (`organization_id` e `agent_id` injetados, sem `instance_id`) e só são lidos pela rota da página do
  servidor, depois de conferir o agente sob RLS. Teto de 20 séries por métrica num lote e
  `telemetry.max_host_series_per_agent` (1 000 em 24 h) contra cardinalidade abusiva.

## 11. Segunda revisão de segurança (2026-12-24)

Escopo: código que entrou depois da primeira revisão (gestão de bancos `cb7fc5f`, onboarding e
painel global com a migration `0009`, config remota com intervalo de coleta, instalador servido pela
API, rotas novas), limites e custo, dependências. Sem achado crítico ou alto.

| Gravidade | Achado | Situação |
|---|---|---|
| Média | **Custo do painel global.** `GET /orgs/:orgId/dashboard?range=24h` faz um `/api/v1/export` de 24 h de amostras cruas para cada banco da organização, sem cache; o único freio é 60 req/min por IP. Qualquer papel com leitura (inclusive `viewer`) consegue gerar carga proporcional ao número de bancos no VictoriaMetrics e na API. | **Mitigado:** cache em memória por (organização, banco, intervalo) de 15 a 60 s no `InstanceDashboardService`, com leitura única para pedidos simultâneos; a carga deixa de crescer com usuários, IPs ou abas. A primeira leitura de 24 h continua proporcional ao número de bancos (4 por vez). Em aberto: limite por usuário e consulta agregada no painel global. |
| Baixa | **Banco em agente revogado por corrida.** O cadastro conferia "agente ativo" fora da transação; uma revogação no meio deixava um banco novo pendurado no agente revogado. Sem impacto de acesso (o agente revogado não autentica), mas o banco aparecia nos painéis e no onboarding. | Corrigido: `InstancesService.create` confere o agente com `FOR SHARE` na mesma transação (a revogação espera ou vence antes); teste em `agent-gateway.int.test.ts`. |
| Baixa | **Intervalo de heartbeat sem limite no agente.** O agente Go aceita qualquer `heartbeatIntervalSeconds > 0` do servidor; o intervalo de coleta já é limitado a 15 s..1 h. | Repassado à sessão do Agente Go: limitar a 15..3600 s como o contrato. |
| Baixa | **Rate limit só por IP.** Usuários atrás do mesmo NAT dividem a cota e um usuário com vários IPs a multiplica. Aceitável no piloto. | Registrado; acompanha a correção do painel global (limite por usuário nas rotas caras). |
| Info | **Token de instalação vazado e reusado.** O segundo uso revoga a credencial do primeiro (decisão de projeto): quem tem o token vazado consegue derrubar a instalação legítima, que é reinstalada com um comando novo. A troca é consciente (a alternativa deixaria o invasor conectado). | Sem mudança. |

Conferido sem achado: todo controller de organização usa `TenantGuard` com `@Can` (falha fechado
sem o decorator); IDs são validados como UUID antes do banco; editar ou remover banco de outra
organização dá 404 pelo RLS; ingestão descarta banco removido só do próprio agente; a config remota
limita o intervalo ao mínimo da política e ao máximo do contrato, e o agente repete o limite;
instalador servido com nomes fixos (nada da requisição entra no caminho), diretório só leitura,
`install.ps1` em 404 numa release só Linux e URL do comando só https (http apenas em localhost);
tokens de uso único (verificação, redefinição, convite, enrollment) consumidos com `UPDATE ... WHERE
used_at IS NULL` ou `FOR UPDATE`; listas de achados e auditoria com limite máximo de 100.

**Dependências:** `pnpm audit` sem nenhuma vulnerabilidade conhecida (0 em todas as gravidades).
Licenças de produção: MIT, ISC, Apache-2.0, BSD-2/3, 0BSD e CC-BY-4.0, mais OFL-1.1 (fontes Inter
Tight e JetBrains Mono, permitida) e Apache-2.0 + LGPL-3.0 do binário do libvips em `sharp`
(biblioteca carregada dinamicamente pelo Next.js; LGPL permite, desde que não seja modificada).
MPL-2.0 só em ferramenta de build (`lightningcss`). Agente Go: pgx (MIT), go-mssqldb (BSD-3),
go-ora (MIT), modernc sqlite (BSD-3), x/sys (BSD-3). Nenhuma GPL/AGPL.

**Últimas coletas (T-120):** rotas novas com `org.read`, banco lido sob RLS antes de qualquer consulta ao VictoriaMetrics, rótulos do histórico restritos à lista do catálogo (nenhum rótulo reservado como `organization_id` passa) e custo limitado (uma leitura por chamada, janela curta para o último valor, 30 req/min por IP). Na suíte de isolamento e no OpenAPI. Nada de texto de SQL: só o `query_id`.

**OpenAPI (T-116):** `GET /api/v1/openapi.json` existe só com `OPENAPI_ENABLED=true` ou fora de
produção; em produção, sem a variável, a rota nem é registrada (404). O documento não traz segredo,
só a forma das rotas que o app já usa.

## 9. IA e bancos dos clientes (princípio, ainda não implementado)

A IA **nunca** acessa bancos de clientes. O agente local coleta, mascara literais de SQL e envia por
HTTPS de saída; o motor de regras gera os achados; a IA só explica achados já calculados. A
implementação chega com os épicos do agente e do diagnóstico (ver [ROADMAP.md](ROADMAP.md)).

## 9. Agente local (E09-07..09 e ligação ao gateway)

- **Sem porta de entrada**: só HTTPS de saída para `platformUrl`; HTTP é recusado fora de
  `localhost` e `*.localhost`. TLS 1.2 ou superior, raízes do sistema, proxy pelo `HTTPS_PROXY` do ambiente.
  Redirecionamentos não são seguidos (um request assinado nunca muda de destino).
- **Segredos fora da configuração**: a URL da plataforma não aceita usuário, senha nem query; o
  arquivo de configuração recusa campos desconhecidos. A credencial do agente fica só em
  `<dataDir>/identity.json` (0600, gravação atômica) e na memória como `Secret`; senhas de banco
  chegam com E09-22, em armazenamento próprio.
- **Token de uso único**: o `enroll` lê o token `aet_` de `ADVISOR_AGENT_ENROLLMENT_TOKEN` ou de
  `-token`; o enroll é a única chamada sem assinatura. Os instaladores passam o token ao `enroll` só por
  variável de ambiente, mas **no comando de uma linha gerado no app (D-03) o token está na linha de
  comando do instalador**: enquanto ele roda, fica visível na lista de processos (`/proc/*/cmdline`) para
  outros usuários da máquina, e pode ir para o log do `sudo`, o histórico do shell e o histórico do
  PowerShell. Mitigação: uso único, validade curta (15 min), recusa e revogação no reuso. Para automação,
  `install.sh --token-stdin` (token pela entrada padrão) ou a variável de ambiente.
- **Toda chamada assinada**: ADV1-HMAC-SHA256 (T-31) sobre método, caminho com query, timestamp,
  nonce aleatório de 16 bytes e hash do corpo exato enviado; o agente avisa quando o relógio diverge
  do da plataforma. `401` (revogado, relógio, replay) pausa os envios sem apagar dados.
- **Logs sem segredos**: valores do tipo `Secret` saem sempre como `[REDACTED]` (texto, JSON e
  log); atributos com nome sensível (password, token, secret, credential, authorization, dsn…) são
  mascarados mesmo como texto puro; URLs perdem usuário, senha e query.
- **Buffer e credencial protegidos**: diretório 0700 e arquivos 0600, aplicados também quando já
  existiam mais abertos; link simbólico e diretório compartilhado (sticky, como `/tmp`) são recusados.
- **Instalador Windows (E09-20)**: `%ProgramData%\AdvisorAgent` pode ter sido criada antes por um usuário
  comum (dono da pasta, ACEs próprias). O instalador toma a posse (Administradores), zera as ACLs, recusa
  links e arquivos criados por outra conta, confere com `Get-Acl` que só sobram SYSTEM, Administradores e
  `NT SERVICE\AdvisorAgent`, e só aceita um `agent.json` existente com o `dataDir` protegido.
- **Instalador Linux (E09-19)**: unit com `ProtectProc=invisible`, `SystemCallFilter=@system-service`,
  `RestrictNamespaces`, `ProtectClock`, `ProtectHostname` além do endurecimento anterior; download só
  segue redirecionamento para https; host das URLs conferido por inteiro (nada de `usuário@`, `?`, `#`);
  desinstalar sem `--purge` passa os dados mantidos para root antes de remover o usuário.
- **Modo de desenvolvimento travado**: build sem assinatura só com `ADVISOR_SIGNING_MODE=dev` **e**
  `ADVISOR_ALLOW_DEV_SIGNING=1`; o instalador desse build também exige a trava no ambiente e só instala
  de `file://`, `localhost` ou `*.localhost`; `build-release.sh layout` recusa o dist de desenvolvimento
  sem `--dev`. No Windows, a assinatura exige também o EKU de assinatura de código.
- **Hospedagem (D-15)**: binários e assinaturas no GitHub Releases de um repositório só de
  releases (2FA, tags protegidas, publicação só pelo responsável ou pelo CI com
  `scripts/release/publish-github.sh`, que recusa build sem assinatura e confere o fingerprint);
  `install.sh`/`install.ps1` servidos pela plataforma (`GET /agent/install.sh`), outro servidor.
  Os instaladores só seguem redirecionamentos para https. Passo a passo: `docs/RELEASE_AGENT.md`.
- **Versão mínima (P-31, requisito 3; T-119)**: o `RELEASE` (versão) entra no `SHA256SUMS`
  assinado, e o instalador, servido pela plataforma, traz embutida a versão com que foi gerado.
  O `install.sh` recusa um `RELEASE` mais antigo; o `install.ps1` recusa um `.exe` assinado que
  informe versão mais antiga. Uma versão antiga, ainda assinada, servida em `latest` não instala.
- **Sem recursos pagos das engines (D-02)**: guarda de licenciamento no `go test` (T-43).
- **Coletor SQL Server só lê** (E09-10): scripts próprios, cada um uma única consulta `SELECT`/`WITH`
  (teste que recusa INSERT/UPDATE/DELETE/DDL/EXEC/USE/SET…); login de monitoramento com o mínimo
  por versão, nunca sysadmin (T-65); o Query Store só é lido, nunca ligado. Métricas sem SQL, session
  id ou dado de negócio: só contagens, tempos e tamanhos com os rótulos `database` e `wait_class`.
- **Coletor PostgreSQL só lê** (E09-13, T-69): mesma regra dos scripts (teste também recusa funções
  que escrevem, leem arquivo do servidor ou zeram estatísticas); sessão com
  `default_transaction_read_only`, `statement_timeout` e `lock_timeout`; papel só com `pg_monitor`
  e `CONNECT`, nunca superusuário; extensão nunca instalada. As métricas não leem o
  texto das consultas (`pg_stat_statements(false)`, sem a coluna `query` do `pg_stat_activity`), e mensagens de
  erro do servidor passam por `RedactSQL` (literais e números viram `?`) antes de log ou heartbeat.
- **Texto das consultas** (D-25, T-176 a T-179): opcional, por banco, desligado por padrão. É o único
  caso em que o agente lê o texto de um comando.
  - **Quem liga:** só o comando `db query-text on`, no servidor do cliente. Ele grava ali um
    identificador aleatório; a plataforma reconhece ou revoga, e não há rota, configuração remota nem
    tela que ligue. Trocar o endereço do banco no cadastro invalida a autorização.
  - **Limpeza, no servidor:** `internal/sqltext` troca por `?` todo valor e tira comentários. Só passa o que
    se encaixa inteiro na gramática aceita; aspas sem fechar, comando cortado, bloco, DDL ou comando com
    senha não vão: segue só o identificador. Os nomes de tabelas, colunas e apelidos vão como estão.
  - **Conferência, na entrada:** regra escrita à parte (`queryTextProblem`); se ainda houver valor, o texto é
    descartado. O log leva contagem e motivo, nunca o texto.
  - **Guarda:** PostgreSQL com RLS forçado, no prazo de `VM_RETENTION` (30 dias), apagado ao desligar, com o
    banco e com a organização (D-12). Fora de métricas, rótulos, avisos, e-mails, laudo e prompts de IA.
  - **Risco que resta:** um dado usado como nome (tabela `cliente_maria`) é um nome para o agente e aparece.
    Nomes com 5 algarismos seguidos ou 8 no total são tratados como valor.
- **Quem causa o bloqueio** (T-123): só com bloqueio em curso, o agente envia número da sessão,
  usuário do banco, programa, tempo da transação aberta, se está ociosa e quantas sessões segura.
  Nunca o texto da consulta, a máquina ou o IP (campo a mais recusa o lote). O programa é texto
  escolhido por quem se conecta ao banco: até 128 caracteres, sem controle nem invisíveis (limpo no
  agente, conferido na plataforma), exibido só como texto e fora de logs, métricas, rótulos e prompts
  de IA. Uma foto por banco, sem histórico, com RLS; some com o banco e com a organização.
- **Senhas dos bancos** (E09-22, T-63): digitadas sem eco no servidor do agente, nunca por argumento
  nem para a plataforma; Windows com DPAPI + ACL restrita, Linux com AES-256-GCM e chave local `credentials.key` em arquivo separado, ambos 0600 (T-93); erros do driver
  passam por um filtro que remove a senha; `db list` não mostra senha.
- **`pg_hba.conf` pelo `db setup`** (T-155): só com confirmação própria (`-yes` não basta). A linha vale para um
  papel, no banco postgres, vinda de `127.0.0.1/32`, com SCRAM, e passa à frente das outras regras de rede só para
  ele. O arquivo é lido e gravado como o dono do servidor, nunca como root, para um link nesse diretório não levar
  o root a outro arquivo. Antes de gravar, confere pelo resumo SHA-256 que é o arquivo que o PostgreSQL usa;
  depois, o próprio PostgreSQL valida a linha antes da recarga.
- **`db setup` do SQL Server e do Oracle** (T-156): a senha do administrador é digitada sem eco (ou vem pela
  entrada padrão), fica só na memória do comando e nunca vai para arquivo, argumento, log ou plataforma.
  O SQL Server exige TLS; certificado que não dá para conferir em outra máquina só com aceite explícito.
  O Oracle em outra máquina exige TLS ou a criptografia nativa, que não confere a identidade do servidor.
  Essa exigência vale para o acesso de administrador. Login que já é administrador é recusado, e a senha de
  login existente só muda com `-reuse-role`.
- **`db setup` do PostgreSQL** (T-122): o privilégio vem de quem roda o comando com sudo; o serviço do
  agente continua sem privilégio, sem sudoers. Só o `psql` roda como o dono do servidor, com ambiente
  mínimo; socket do root é recusado. Nenhuma credencial administrativa é guardada, e só é pedida se o
  servidor exige senha até no socket (T-157): vai ao `psql` pelo ambiente, que só o root e esse usuário leem. A senha
  gerada (256 bits) não vai para tela, log, argumento ou histórico: o servidor recebe pela entrada
  padrão do `psql` só o verificador SCRAM, que é o que aparece no log com `log_statement = ddl` ou `all`.
  O verificador não serve para entrar, e adivinhar a senha a partir dele é inviável. Papel existente nunca tem a
  senha trocada sem `-reuse-role`. **Limite:** qualquer usuário local pode criar um socket falso em
  `/tmp`; o `psql` roda então como esse usuário, sem ganho de privilégio, e o plano mostra o diretório
  e o dono antes da confirmação (com `-yes`, não há essa conferência).
- **Autenticação integrada do Windows** (T-96): com `db add -auth windows` nenhuma senha é guardada;
  o serviço usa a conta virtual `NT SERVICE\AdvisorAgent` ou a conta da máquina, que recebem só as
  permissões do script de monitoramento (nunca sysadmin). Recusada fora do Windows.
- **Certificado TLS com serial negativo** (T-94): o binário do agente é compilado com
  `//go:debug x509negativeserial=1`, porque o certificado autoassinado que o SQL Server 2017 gera tem
  número de série negativo, que o Go recusa desde a 1.23. A opção só relaxa a checagem do formato do
  serial ao ler o certificado: a cadeia de confiança, o nome do servidor e a validade continuam
  verificados como antes (com `-encrypt strict` ou sem `-trust-server-certificate`, um certificado
  autoassinado continua recusado). Risco residual pequeno: um certificado mal formado nesse campo é
  aceito para análise, como era no Go até a 1.22. Vale só para o `advisor-agent` (outros pacotes e
  testes unitários seguem recusando). Se o Go remover a opção, `TestAcceptsNegativeSerialCertificate`
  quebra, e a saída passa a ser o cliente instalar um certificado próprio no SQL Server 2017.


## 10. Assinatura de código do agente e dos instaladores (P-25, P-26)

**Assinatura obrigatória** (decisão do responsável). Recomendação em
[ADR-0006](adr/0006-assinatura-de-codigo-do-agente.md), **aguardando escolha do responsável**:
Authenticode com certificado OV (chave em HSM de nuvem da CA) no Windows; OpenPGP (GnuPG) no Linux.
Ainda **não há certificado nem chave de release**: nenhum artefato publicado é assinado hoje.

- **Falha fechado**: o `install.sh` verifica o `SHA256SUMS.asc` com `gpgv`, keyring temporário e
  fingerprint da chave primária fixado no próprio script; o `install.ps1` exige
  `Get-AuthenticodeSignature` = `Valid`, carimbo de tempo e o *Subject* do editor fixado. Assinatura
  ausente, inválida, de outra chave, checksum divergente, arquivo fora da lista ou instalador sem
  chave configurada → nada é instalado.
- **Windows de teste** (D-24): publicado sem Authenticode, com faixa "VERSAO DE TESTE". O
  `install.ps1` só aceita o `.exe` cujo SHA-256 foi gravado nele no build, e ele próprio consta do
  `SHA256SUMS` assinado com OpenPGP. O sistema operacional não confere essa origem: não é para
  clientes.
- **Fonte única**: a verificação vive em `scripts/signing/verify-release.sh` e `verify-release.ps1`,
  é embutida nos instaladores pelo `sign-release.sh` e reaproveitada por ele para conferir o
  resultado do build (T-70).
- **Modo de desenvolvimento** só existe num build feito com `ADVISOR_SIGNING_MODE=dev` e
  `ADVISOR_ALLOW_DEV_SIGNING=1` (a mesma trava é exigida na instalação): faixa
  "MODO DE DESENVOLVIMENTO" no build e na instalação, `DEV-UNSIGNED.txt` no dist, checksum ainda
  obrigatório. Publicação de versão (`ADVISOR_RELEASE=1`) recusa esse modo; um instalador de
  produção não pode ser trocado para dev por variável de ambiente.
- **Segredos**: chave privada Authenticode só em HSM (exigência do CA/Browser Forum); chave
  primária OpenPGP (RSA 4096, só Certify): o arranjo **definitivo** é offline, em dois pendrives LUKS guardados em lugares
  diferentes, por enquanto com um único guardião, o responsável (D-16); no CI fica só a subchave de
  assinatura, com senha própria. Geração, backup, rotação e vazamento:
  [signing/chave-openpgp.md](signing/chave-openpgp.md). Nada disso fica no repositório, a não ser a
  chave **pública** e o fingerprint, depois de gerados.
- **Fingerprint da chave de release — PROVISÓRIA, só para teste**, em uso desde 2026-12-24:
  `38F367793516B15AAF863674AA7BEA30770DAE9E`. Chave pública:
  [signing/advisor-release-key.asc](signing/advisor-release-key.asc). Ela **não** foi gerada offline:
  nasceu num contêiner sem rede dentro da VPS, que é ligada à internet, e a mestra está cifrada no
  gerenciador de senhas do responsável (D-21). Será trocada por uma nova antes do primeiro cliente
  (P-34).
- **Workflow de release** (`release-agent.yml`, T-112): manual, só na `main`, segredos só no Environment
  `release` com aprovação obrigatória. Build e testes rodam sem segredos, e o job que assina confere os
  hashes do build. A subchave é apagada antes da publicação, e a chave mestra é recusada se vier junto.
- **Anti-falso-positivo**: empacotadores (UPX e afins) são recusados pelo `artifact-check.mjs`; build
  reprodutível conferido no `vm-test.sh`; envio de cada versão ao Microsoft Security Intelligence
  como desenvolvedor; nenhum binário é enviado a serviço externo pelo pipeline (consulta ao
  VirusTotal só por hash, manual).
