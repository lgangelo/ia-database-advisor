# ONBOARDING — Instalação do agente em 2–3 cliques

**Status:** aprovado (v0.1 — 2026-12-20). Decisões de origem: D-03 e D-08 em [DECISIONS.md](DECISIONS.md).

Referência de experiência: Wazuh. O usuário cadastra o agente no app, escolhe o sistema operacional e recebe um comando pronto para colar no servidor.

---

## 1. Experiência do usuário

```text
App ─ Agentes ─ [ Novo agente ]
  1. Nome do agente + sistema (Linux | Windows)                   ← clique 1
  2. O app mostra o comando pronto, com botão [Copiar]            ← clique 2
  3. Usuário cola no servidor (terminal ou PowerShell admin)       ← clique 3
  4. A tela muda sozinha: "Agente conectado ✔ — versão, host, SO"
```

### 1.1 Comandos gerados (exemplo; domínio ainda pendente)

> **Sprint 3:** o app já cadastra o servidor e gera estes comandos (com `--url`/`-Url` da API) com token
> real de uso único. O instalador (`install.sh`/`install.ps1`) chega na Sprint 4; até lá a tela avisa
> que o comando ainda não instala nada (`AGENT_INSTALLER_AVAILABLE=false`, T-37).
> Hospedagem (D-15): os scripts saem do domínio da plataforma (`/agent/install.sh`), os binários do
> GitHub Releases; a opção só é ligada depois da primeira release assinada (`docs/RELEASE_AGENT.md`).
> A disponibilidade é por sistema (`installer.platforms`, T-109): uma release só Linux
> (`AGENT_INSTALLER_TARGETS=linux`) libera o comando Linux, e a aba Windows avisa que o instalador
> para Windows ainda não foi publicado (falta o certificado Authenticode, P-25). Com
> `AGENT_INSTALLER_TARGETS=windows-teste`, a aba Windows funciona e avisa que é versão de teste (D-24).

**Linux** (systemd; x86_64 e arm64):

```bash
curl -fsSL https://<app>/agent/install.sh | sudo bash -s -- --token <ENROLLMENT_TOKEN>
```

**Windows** (PowerShell como administrador; Windows Server 2016+):

```powershell
& ([scriptblock]::Create((irm https://<app>/agent/install.ps1))) -Token <ENROLLMENT_TOKEN>
```

**Alternativa para ambientes restritos** (sem `curl | bash`, comum em empresas com política de segurança): o app oferece o download do pacote (`.deb`, `.rpm`, `.msi`) com o hash publicado, e o comando vira:

```bash
sudo advisor-agent install --token <ENROLLMENT_TOKEN>
```

### 1.2 O que o instalador faz

1. Detecta SO e arquitetura; recusa versões não suportadas com mensagem clara.
2. Baixa o binário da versão estável por HTTPS e **verifica checksum e assinatura** antes de executar (P-25, P-26; ver [ADR-0006](adr/0006-assinatura-de-codigo-do-agente.md)). Sem assinatura válida, nada é instalado.
3. Linux: cria o usuário de sistema `advisor-agent` (sem shell, sem root), instala em `/opt/advisor-agent`, config em `/etc/advisor-agent` (0640, sem segredo), credencial em `/var/lib/advisor-agent/identity.json` (0600), serviço systemd com reinício automático.
   Windows: instala em `Program Files`, dados em `ProgramData` com ACL restrita, serviço Windows com conta virtual `NT SERVICE\AdvisorAgent` e reinício automático.
4. Executa o enrollment (`POST /agent/v1/enroll`) com o token; recebe a credencial individual do agente e grava localmente protegida.
5. Envia o primeiro heartbeat; o app mostra "conectado".
6. Imprime um resumo final: versão, local dos logs, como desinstalar.

O instalador **não** pede credencial de banco nem abre porta de entrada. Toda comunicação é de saída, por HTTPS para `api.<dominio>`.

### 1.3 Segurança do comando

| Ponto | Regra |
|---|---|
| Token no comando | Uso único, expira em 15 min (configurável até 1 h), vinculado à organização e ao agente pré-cadastrado. Depois de usado ou expirado, não serve para nada; uma segunda tentativa com o mesmo token revoga a credencial emitida no primeiro uso. Enquanto o instalador roda, o token fica visível na lista de processos da máquina e pode ir para o histórico do shell (por isso o prazo curto); para automação, `--token-stdin`. |
| Vazamento do comando | Token visível só uma vez na tela; "Gerar novo comando" revoga o anterior. Enrollment de um token já usado gera alerta de segurança na organização. |
| Integridade | Script e binário assinados; o script verifica a assinatura do binário antes de instalar. |
| Proxy corporativo | Suporte a `HTTPS_PROXY` e a CA corporativa adicional (`--ca-file`). |
| Desinstalação | `advisor-agent uninstall` (ou pelo painel do Windows) remove serviço, binário e credencial; o app marca o agente como removido. |

---

## 2. Adicionar um banco de dados

```text
App ─ Agente X ─ [ Adicionar banco ]
  1. Engine (SQL Server | Oracle | PostgreSQL), host, porta, serviço/instância, ambiente
  2. O app gera o SCRIPT DO USUÁRIO DE MONITORAMENTO para a engine/versão,
     com permissões mínimas e somente leitura, para o DBA/administrador revisar e executar
  3. Informar a credencial (ver §3)
  4. O agente testa a conexão e as permissões e devolve:
     ✔ conectado · versão/edição detectada · capabilities · ⚠ permissões faltando (com o GRANT exato)
```

Os scripts de criação do usuário são mantidos pela equipe em `agent/scripts/grants/<engine>/<versão>.sql`, versionados e testados contra contêineres das engines.

**No app (Servidores → Bancos monitorados → Adicionar banco)**, sempre disponível para qualquer agente não revogado, não só no primeiro passo do onboarding. A engine não vem marcada: é escolha obrigatória, porque engine errada faz a ingestão recusar as métricas. Depois do cadastro, e a qualquer momento para um banco ainda sem coleta ("Ver passos de permissão"), a tela mostra os GRANTs da versão e os comandos para o sistema do servidor do agente. O instalador grava o agente fora do PATH, então os comandos usam o caminho completo:

| | Linux (root) | Windows (PowerShell como administrador) |
|---|---|---|
| Agente | `sudo /opt/advisor-agent/bin/advisor-agent` | `& "$env:ProgramFiles\AdvisorAgent\advisor-agent.exe"` |
| Depois do `db add` | `sudo systemctl restart advisor-agent` | `Restart-Service AdvisorAgent` |

O `db add` mostrado traz o `-instance-ref <id do banco>` (o único UUID do comando).

Para SQL Server com o agente no Windows, dá para usar **autenticação integrada** (T-96), sem senha cadastrada: `advisor-agent db add ... -auth windows` (sem `-user`). O serviço conecta como a conta virtual `NT SERVICE\AdvisorAgent` quando o SQL Server está na mesma máquina, ou como a conta da máquina (`DOMÍNIO\MÁQUINA$`, exige domínio) quando está em outra. Como o `db add` roda com a conta de quem o chama, o teste dele usa essa conta; o comando mostra o `CREATE LOGIN [...] FROM WINDOWS;` e o `sqlcmd` do script de permissões para o login do serviço. Fora do Windows, `-auth windows` é recusado com mensagem clara. **Pendente:** teste real no Windows Server do responsável (conta virtual com SQL Server local e conta da máquina com SQL Server remoto em domínio); gMSA fica para depois.

#### O que sai do servidor do banco

Métricas: contagens, tempos e tamanhos, com nomes de bancos e, em alguns casos, de tabelas, índices e discos (`D:\`; de um caminho de rede vai só o tamanho, porque ele traz o nome de outra máquina). Quando há sessão bloqueada (PostgreSQL e SQL Server), também **quem causa o bloqueio** (T-123): número da sessão, **usuário do banco**, **nome do programa** informado na conexão, há quanto tempo a transação está aberta, se está parada e quantas sessões esperam por ela. A plataforma guarda só a última situação de cada banco. Nunca saem os dados das tabelas, a máquina ou o IP de quem se conecta. O texto das consultas só sai se for ligado neste servidor.

##### Texto das consultas (opcional, desligado por padrão, D-25)

Mostra, na tela do banco, o comando das consultas mais pesadas, sem os valores digitados. Precisa do agente 0.5.0 ou mais novo e não pede permissão nova no banco. O app mostra o comando pronto ao dono e ao administrador; ele roda no servidor do agente:

```bash
sudo /opt/advisor-agent/bin/advisor-agent db query-text on -instance-ref <id do banco>
```

No Windows, no PowerShell como administrador: `& "$env:ProgramFiles\AdvisorAgent\advisor-agent.exe" db query-text on -instance-ref <id do banco>`. O comando explica o que passa a sair e pede confirmação; não precisa reiniciar o serviço. Os textos aparecem depois do segundo ciclo lento, em geral de 5 a 10 minutos.

- **Sai:** o comando, com nomes de tabelas, colunas e apelidos, uma vez por consulta. **Não sai:** valores (viram `?`), comentários e qualquer comando que o agente não consiga limpar com certeza (a tela diz que o texto não foi enviado).
- **Desligar:** `db query-text off` no servidor, ou o botão na tela do banco (dono e administrador). Os dois apagam os textos guardados. Para ligar de novo, só com o comando.
- **Conferir:** `db query-text status -instance-ref <id do banco>`.

### 2.1 SQL Server — usuário de monitoramento e `db add` (E09-22, E09-23)

Versões suportadas: **2017, 2019, 2022 e 2025** (DECISIONS D-17). Edições: Express, Standard, Enterprise e Developer. SQL Server 2016 e anteriores são recusados com mensagem clara.

Permissões por versão (no nível do servidor, mais a leitura de uma tabela do `msdb`; nenhuma dá acesso aos dados dos seus bancos, nenhuma é sysadmin):

| Versão | Permissões | Script |
|---|---|---|
| 2017 (14.x) | `VIEW SERVER STATE`, `CONNECT ANY DATABASE`, `VIEW ANY DATABASE`, `SELECT` em `msdb.dbo.backupset` | `agent/scripts/grants/sqlserver/sqlserver-2017.sql` |
| 2019 (15.x) | `VIEW SERVER STATE`, `CONNECT ANY DATABASE`, `VIEW ANY DATABASE`, `SELECT` em `msdb.dbo.backupset` | `agent/scripts/grants/sqlserver/sqlserver-2019.sql` |
| 2022 (16.x) | `VIEW SERVER PERFORMANCE STATE`, `CONNECT ANY DATABASE`, `VIEW ANY DATABASE`, `SELECT` em `msdb.dbo.backupset` | `agent/scripts/grants/sqlserver/sqlserver-2022.sql` |
| 2025 (17.x) | `VIEW SERVER PERFORMANCE STATE`, `CONNECT ANY DATABASE`, `VIEW ANY DATABASE`, `SELECT` em `msdb.dbo.backupset` | `agent/scripts/grants/sqlserver/sqlserver-2025.sql` |

Por quê: `VIEW SERVER STATE` / `VIEW SERVER PERFORMANCE STATE` leem as DMVs de sessões, waits, locks, arquivos, volumes, contadores, memória e CPU do SQL Server e a sessão `system_health` (no 2022+ a permissão mais estreita, sem o estado de segurança); `CONNECT ANY DATABASE` deixa o agente entrar em cada banco para ler o Query Store sem criar usuário banco a banco; `VIEW ANY DATABASE` lista os bancos (já é do `public` por padrão); `SELECT` em `msdb.dbo.backupset` lê as datas dos backups (T-131). Esta última é opcional: sem ela só a verificação de backup fica desligada. **Quem instalou antes** roda de novo o script da versão (`advisor-agent db grants`): ele não recria o login nem troca a senha. O Query Store só é lido onde o cliente já o ligou: o agente nunca o habilita. A coleta de desempenho, log, volumes e estado dos bancos (T-149 e T-150) usa as mesmas permissões: quem já instalou só atualiza o agente. **Limite:** com elas, um banco colocado OFFLINE some da lista em vez de aparecer como OFFLINE (P-60).

Passo a passo no servidor do agente:

1. Mostrar o script da versão (ou pegar no repositório): `advisor-agent db grants -version 2022`.
2. Um sysadmin executa:
   `sqlcmd -S <servidor> -E -b -i sqlserver-2022.sql -v ADVISOR_LOGIN="advisor_monitor" ADVISOR_PASSWORD="<senha forte>"`
3. Cadastrar o banco (a senha é pedida sem eco; em automação, `-password-stdin`):
   `advisor-agent db add -instance-ref <id do banco no app> -name ERP -host sql01 -user advisor_monitor`
   Opções: `-auth windows` (autenticação integrada, só no Windows, sem `-user` nem senha; ver §2), `-port`, `-instance` (instância nomeada), `-encrypt true|strict|false` (padrão `true`), `-trust-server-certificate` (só para teste), `-interval` (15 s a 1 h, padrão 60 s; vale até a config remota mandar outro, T-95).
4. O `db add` conecta, mostra versão, edição e bancos com Query Store, confere as permissões e roda uma coleta de teste. Se faltar permissão, mostra o comando exato (ex.: `GRANT CONNECT ANY DATABASE TO [advisor_monitor];`) e **não grava nada** (código de saída 3). Só grava quando tudo passa.
5. Reiniciar o serviço do agente. Outros comandos: `db test`, `db list` (sem senha), `db remove`.

### 2.2 PostgreSQL — usuário de monitoramento e `db add` (E09-13, E09-22, E09-23)

Versões suportadas: **15, 16, 17, 18 e 19** (DECISIONS D-17). PostgreSQL 14 e anteriores são recusados com mensagem clara.

Permissões por versão (as mesmas em todas; nenhuma dá acesso a dados de tabela, nenhuma é superusuário):

| Versão | Permissões | Quem pode rodar o script | Script |
|---|---|---|---|
| 15 | `pg_monitor`, `CONNECT` no banco da conexão | superusuário (ou `CREATEROLE` com `pg_monitor`) | `agent/scripts/grants/postgresql/postgresql-15.sql` |
| 16 | `pg_monitor`, `CONNECT` no banco da conexão | superusuário (ou `CREATEROLE` com `ADMIN OPTION` em `pg_monitor`) | `agent/scripts/grants/postgresql/postgresql-16.sql` |
| 17 | `pg_monitor`, `CONNECT` no banco da conexão | idem 16 | `agent/scripts/grants/postgresql/postgresql-17.sql` |
| 18 | `pg_monitor`, `CONNECT` no banco da conexão | idem 16 | `agent/scripts/grants/postgresql/postgresql-18.sql` |
| 19 | `pg_monitor`, `CONNECT` no banco da conexão | idem 16 | `agent/scripts/grants/postgresql/postgresql-19.sql` |

Por quê: `pg_monitor` reúne `pg_read_all_stats` (ver o estado das sessões de todos os usuários em `pg_stat_activity`, o tamanho de bancos sem `CONNECT` e as estatísticas do `pg_stat_statements`), `pg_read_all_settings` e `pg_stat_scan_tables`. O script também deixa o papel com `default_transaction_read_only`, `statement_timeout = 15s`, `lock_timeout = 1s` e `CONNECTION LIMIT 5`, e recusa mexer num papel existente que seja superusuário. O `pg_stat_statements` só é lido se o cliente já o instalou (e carregou em `shared_preload_libraries`): o agente nunca instala extensão. O texto das queries nunca é lido.

#### Um comando só: `db setup` (T-122, T-156)

**PostgreSQL** (Linux, no mesmo servidor do agente, a partir do agente 0.1.1). O app mostra só este comando:

`sudo /opt/advisor-agent/bin/advisor-agent db setup -engine postgresql -instance-ref <id do banco no app> -name "ERP"`

O que ele faz, depois de mostrar o plano e pedir confirmação (`-yes` pula):

1. Acha o PostgreSQL pelo socket (`/var/run/postgresql`, `/run/postgresql`, `/tmp`). Com mais de um, lista e pede `-port`.
2. Entra pelo socket como o usuário de sistema dono do servidor (autenticação peer) e roda com o `psql` o script de GRANT da versão. Cria o papel `advisor_agent` (`-user` muda o nome).
3. Gera uma senha aleatória de 256 bits. O PostgreSQL recebe só o verificador SCRAM.
4. Testa o login por senha em `127.0.0.1`, as permissões e uma coleta real, grava a credencial cifrada e reinicia o agente (`-no-restart` pula).

Se o papel já existe, o comando para sem mexer nele: escolha outro nome com `-user` ou, se ninguém mais usa o papel, `-reuse-role` (troca a senha). Se o login por senha for recusado (comum no Rocky Linux e no RHEL, que usam `ident`), ele mostra a linha que falta no `pg_hba.conf` e, a partir do agente 0.3.1, oferece acrescentá-la (T-155): pede outra confirmação, guarda uma cópia do arquivo ao lado e recarrega a configuração, sem reiniciar o PostgreSQL. Com `-yes`, só faz isso junto de `-allow-pg-hba`. Se a pessoa não aceitar ou algo falhar, o papel criado é apagado e o arquivo volta ao que era. Com Patroni, a linha entra na configuração dele, à mão. Numa réplica, recusa: o papel é criado no primário. Se o comando for interrompido no meio, o papel pode ficar criado; rode de novo com `-reuse-role`.

Se o PostgreSQL pede senha até no acesso local (`md5` ou `scram-sha-256` na linha `local` do `pg_hba.conf`), o comando pergunta a senha do `postgres` (ou de outro superusuário, com `-admin-user`), a partir do agente 0.4.0 (T-157). Ela só é usada na hora e não é gravada.

PostgreSQL em outro servidor, em contêiner ou na nuvem: use o passo a passo abaixo.

**SQL Server e Oracle** (Linux e Windows, no mesmo servidor do agente ou em outro, a partir do agente 0.4.0). No Windows, use o PowerShell aberto como administrador:

`sudo /opt/advisor-agent/bin/advisor-agent db setup -engine sqlserver -instance-ref <id do banco no app> -name "ERP"`

1. Pergunta o endereço do banco e, no Oracle, o service name (`-host`, `-port`, `-instance` e `-service` pulam a pergunta).
2. Entra uma vez como administrador. No Windows, o SQL Server usa a sua conta; se ela não for administradora do banco, acrescente `-admin-user sa`. No Linux, pede a senha do `sa`. No Oracle, pede a do `SYS`. Esse acesso não é gravado.
3. Mostra o plano e pede confirmação. Cria o login `advisor_agent` (no Oracle, `C##ADVISOR_AGENT`) com o script do `db grants` e uma senha aleatória.
4. Testa uma coleta real, grava a credencial e reinicia o agente. Se falhar, apaga o login criado.

SQL Server em outro servidor com certificado próprio: o comando avisa e só segue se você aceitar. SQL Server que só aceita contas do Windows: o agente entra com a conta do serviço dele, sem senha, se estiver na mesma máquina.

#### Passo a passo manual

1. Mostrar o script da versão: `advisor-agent db grants -engine postgresql -version 17`.
2. Um superusuário executa (o psql cuida das aspas; a senha pode ter qualquer caractere):
   `psql -v ON_ERROR_STOP=1 -v ADVISOR_LOGIN=advisor_monitor -v ADVISOR_PASSWORD='<senha forte>' -v ADVISOR_DATABASE=<banco> -f postgresql-17.sql`
   Com `log_statement = ddl` ou `all`, o comando com a senha vai para o log do servidor: use uma senha provisória e troque depois com `\password advisor_monitor`.
3. Liberar o endereço do agente no `pg_hba.conf` para esse papel, com `scram-sha-256`.
4. Cadastrar o banco (senha sem eco; em automação, `-password-stdin`):
   `advisor-agent db add -engine postgresql -instance-ref <id do banco no app> -name ERP -host pg01 -database <banco> -user advisor_monitor`
   Opções: `-port` (padrão 5432), `-database` (padrão `postgres`; todas as visões usadas cobrem a instância inteira a partir desse banco), `-sslmode disable|allow|prefer|require|verify-ca|verify-full` (padrão `prefer`, como o libpq), `-interval` (15 s a 1 h, padrão 60 s; vale até a config remota mandar outro, T-95).
5. O `db add` conecta, mostra versão, primário ou réplica e se há `pg_stat_statements`, confere `pg_monitor` e roda uma coleta de teste. Se faltar, mostra o comando exato (ex.: `GRANT pg_monitor TO "advisor_monitor";`) e **não grava nada** (código de saída 3).
6. Reiniciar o serviço do agente.

Códigos de saída do `db`: 0 ok · 1 conexão ou coleta falhou · 2 uso inválido · 3 falta permissão ou versão/edição não suportada.

### 2.3 Oracle — usuário de monitoramento e `db add` (E09-12, E09-22, E09-23)

Versões suportadas: **19c, 21c e 26ai** (DECISIONS D-17). A 23ai sem o Release Update 23.26 e as versões até a 18c são recusadas com mensagem clara. **Só instância única:** RAC (`cluster_database = TRUE`) é recusado até a política P-12. Nenhum recurso dos Diagnostics/Tuning Packs é usado (D-02): o histórico de sessões é amostragem própria de `V$SESSION`.

Permissões (as mesmas nas três versões; script em `agent/scripts/grants/oracle/oracle-19.sql`, `oracle-21.sql` e `oracle-23.sql` para a 26ai):
`CREATE SESSION` e `SELECT` em `V_$INSTANCE`, `V_$DATABASE`, `V_$PARAMETER`, `V_$CONTAINERS`, `V_$SESSION`, `V_$LOCK`, `V_$SYSTEM_EVENT`, `V_$SYSSTAT`, `V_$CON_SYSSTAT`, `V_$OSSTAT`, `V_$SQLSTATS`, `V_$DATAFILE`, `V_$TEMPFILE`, `CDB_TABLESPACE_USAGE_METRICS` e `CDB_TABLESPACES`. Opcionais, para backup, banco de reserva e rotinas (T-171): `V_$RMAN_BACKUP_JOB_DETAILS`, `V_$BACKUP_SET_DETAILS`, `V_$ARCHIVE_DEST`, `V_$ARCHIVE_DEST_STATUS`, `V_$ARCHIVED_LOG`, `V_$DATAGUARD_STATS`, `V_$DATAFILE_HEADER`, `CDB_SCHEDULER_JOBS` e `CDB_SCHEDULER_JOB_RUN_DETAILS`; sem elas o resto segue e a tela diz o que falta. Nada de DBA, `SELECT ANY DICTIONARY` ou `SELECT_CATALOG_ROLE`, nem acesso às tabelas da aplicação. Em CDB o usuário é **comum** (`C##…`), com os privilégios em todos os contêineres e `CONTAINER_DATA=ALL`, para que a conexão no `CDB$ROOT` colete root e PDBs. `V$SQLSTATS` tem as colunas de texto da consulta; o agente só as lê se o envio do texto for ligado neste servidor (D-25).

Passo a passo no servidor do agente:

1. Gravar o script da versão: `advisor-agent db grants -engine oracle -version 19 -out advisor-grants.sql` (ou `21`, `26`). O `-out` grava o arquivo byte a byte; no Windows, o `>` do PowerShell 5.1 gravaria UTF-16.
2. O DBA executa conectado como SYSDBA no `CDB$ROOT` (ou na instância, se não for CDB):
   `sqlplus / as sysdba @advisor-grants.sql C##ADVISOR_MONITOR` (no servidor do banco) ou `sqlplus "sys@//<servidor>:1521/<serviço do CDB> as sysdba" @advisor-grants.sql C##ADVISOR_MONITOR` (de outra máquina).
   A senha do usuário novo é pedida sem eco pelo próprio script (`ACCEPT … HIDE`), nunca na linha de comando; em automação, vai como primeira linha da entrada padrão. O script cria o usuário (ou troca a senha e reaplica os privilégios) e recusa mexer num usuário que tenha o papel DBA. A senha não pode ter aspas duplas.
3. Cadastrar o banco (senha sem eco; em automação, `-password-stdin`, que é o que a tela do app mostra, com a senha lida sem eco pelo shell):
   `advisor-agent db add -engine oracle -instance-ref <id do banco no app> -name ERP -host ora01 -service ORCLCDB -user C##ADVISOR_MONITOR`
   Opções: `-port` (padrão 1521), `-service` (obrigatório: o service name do CDB$ROOT para coletar todas as PDBs, ou o de uma PDB para só ela; o SID não é aceito), `-tls disable|require|verify-full` (padrão `disable`; `require` não confere o certificado), `-interval`.
4. O `db add` conecta, mostra versão, edição, CDB/PDB e os contêineres que serão coletados, confere cada permissão e roda uma coleta de teste. Se faltar, mostra os comandos exatos (ex.: `GRANT SELECT ON SYS.V_$LOCK TO "C##ADVISOR_MONITOR" CONTAINER=ALL;`) e **não grava nada** (código de saída 3). RAC ou versão fora da lista também saem com 3.
5. Reiniciar o serviço do agente.

---

### 2.4 Backup de PostgreSQL e Oracle (T-135; Linux)

Com o banco já cadastrado, um comando acha os backups do cron e mostra a linha nova de cada um: `sudo /opt/advisor-agent/bin/advisor-agent backup setup`. Depois é só trocar a linha com `crontab -e`. Detalhes em [agent/README.md](../agent/README.md).

## 3. Onde a credencial do banco é digitada (D-08 — aprovada)

O documento mestre exige que as credenciais de banco fiquem locais (§28). Há dois jeitos de cumprir isso:

| | Opção A — Local (padrão proposto) | Opção B — No app, com criptografia ponta a ponta |
|---|---|---|
| Como | O app mostra um segundo comando: `advisor-agent db add -instance-ref <id>`. O agente pede a senha no terminal do servidor. | O agente gera um par de chaves no enrollment e publica só a chave pública. O navegador cifra a senha com essa chave; a API apenas repassa o texto cifrado; só o agente consegue decifrar. |
| Cliques | +1 comando no servidor | Tudo no app |
| A plataforma vê a senha? | Nunca | Não em claro, mas o texto cifrado passa por ela |
| Risco | Baixo | Um código malicioso no frontend (XSS ou comprometimento da plataforma) poderia capturar a senha antes de cifrar |

Decisão (D-08): **A como padrão** e B como opção que cada organização pode habilitar. Autenticação integrada do Windows (sem senha) sempre que possível.

Armazenamento local da credencial (implementado, T-63): arquivo `databases.json` no diretório de dados do agente. Windows com DPAPI (escopo de máquina) e ACL só para SYSTEM, Administradores, quem rodou o `db add` e (leitura) a conta do serviço `NT SERVICE\AdvisorAgent`; Linux com a senha cifrada (AES-256-GCM) por uma chave local em arquivo separado, `credentials.key`, os dois `0600` do usuário do serviço (T-93): o `databases.json` sozinho (backup, anexo de chamado) não revela senha. No Linux isso protege contra outros usuários e contra a cópia isolada do arquivo, não contra o root do servidor nem contra o próprio usuário do serviço — limitação documentada para o cliente. Backup do diretório de dados precisa levar os dois arquivos; sem a chave, é preciso refazer o `db add`.

---

## 4. Critério de conclusão do onboarding

Seguindo o §18 do documento mestre: agente conectado **não** conclui o onboarding. O checklist só fecha com a **primeira coleta válida** de pelo menos um banco e o primeiro diagnóstico exibido.
