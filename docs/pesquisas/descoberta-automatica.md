# Descoberta automática

**Status:** a parte de backup no cron está pronta (T-135). Achar bancos e sugerir o cadastro é proposta, decisão P-38 em [DECISIONS.md](../DECISIONS.md).

Pedido do responsável (2026-12-26): ter regras de descoberta, para não precisar configurar leitura à mão.

## 1. O que já é descoberto sozinho

| Item | Como |
|---|---|
| Bases, tabelas de maior uso, consultas mais pesadas, tablespaces | Lidos a cada coleta no banco cadastrado; base nova entra sem configuração |
| Discos, pontos de montagem e interfaces de rede do servidor | Lidos do Linux a cada coleta |
| Regras de diagnóstico e limites | Já vêm ligados, com valores de mercado; nada para configurar |
| Backups no cron | `sudo advisor-agent backup setup` acha, sugere e tira o prazo do próprio horário do cron |

## 2. O que ainda é manual

Cadastrar cada servidor de banco no app e rodar no servidor o comando com o código dele.

## 3. Proposta (P-38): o agente acha os bancos e o app sugere

1. O serviço do agente, sem privilégio extra, procura sinais de banco **na própria máquina**: socket do PostgreSQL em `/run/postgresql`, linhas do `/etc/oratab` e portas locais em escuta (1433, 1521, 5432).
2. Manda só: motor, porta e se já está cadastrado. Nada de usuário, caminho ou nome de base.
3. O app mostra "Encontramos um PostgreSQL na porta 5432 deste servidor" com o botão **Monitorar**, que já cria o cadastro e mostra o comando pronto.
4. "Ignorar" some com a sugestão naquela organização.

**Fora da proposta, de propósito:**
- Varrer a rede do cliente. Dispara alarme de segurança e exige autorização de quem cuida dela.
- Entrar no banco sem o comando no servidor. Criar usuário no banco continua sendo ato de quem é administrador dele.

**A decidir:** se a descoberta vem ligada por padrão (recomendado, por ser só na máquina do agente e mandar só motor e porta) ou só depois de um aceite.
