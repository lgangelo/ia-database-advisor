# Consultas personalizadas e backup por script (proposta)

**Status:** a fonte B do backup (§2) está pronta (T-135, comandos em [agent/README.md](../../agent/README.md)); o resto é proposta. Decisões pendentes: P-35 e P-36 em [DECISIONS.md](../DECISIONS.md). Pesquisa de 2026-12-25; itens marcados **(a confirmar)** não foram achados em fonte oficial.

## 1. Consultas personalizadas (P-35)

### O que o mercado faz

| Produto | Onde mora o SQL | Proteção |
|---|---|---|
| Zabbix ODBC | No servidor, dentro do item ([documentação](https://www.zabbix.com/documentation/current/en/manual/config/items/itemtypes/odbc_checks)) | Tempo limite; recomenda usuário com privilégio mínimo |
| Zabbix agent 2 | Arquivo no servidor do cliente, [desligado por padrão](https://www.zabbix.com/documentation/current/en/manual/concepts/agent2/agent2_params_plugin/postgresql_plugin) | O servidor só manda o nome da consulta |
| Datadog | [Arquivo do agente](https://docs.datadoghq.com/database_monitoring/custom_metrics/), não a interface | Tempo limite |
| sql_exporter | [Arquivo de coletor](https://raw.githubusercontent.com/burningalchemist/sql_exporter/master/documentation/sql_exporter.yml) | 10 s, 3 conexões |

O Zabbix importa e exporta modelos em [YAML, XML e JSON](https://www.zabbix.com/documentation/current/en/manual/api/reference/configuration/export). Quase todos os outros guardam o SQL no servidor do cliente, e há motivo: SQL livre digitado na nuvem faria uma conta invadida consultar os bancos de todos os clientes.

### Proposta: cria na tela, aprova no servidor

1. A pessoa cria a consulta na tela ou importa um arquivo YAML. A tela valida e mostra o resumo.
2. O dono do servidor roda **um comando**, que mostra o SQL inteiro e pede confirmação (nome ilustrativo): `sudo advisor-agent query approve <código>`.
3. O agente guarda a impressão digital (SHA-256) do texto aprovado e **só executa o que bate com ela**. Mudou uma vírgula, pede aprovação de novo.
4. O resultado vira métrica, com gráfico, widget e, se quiser, limite para abrir um problema.

Assim quem invadir a plataforma não consegue executar SQL novo nos bancos, e quem usa continua criando pela tela. A função nasce desligada em cada servidor.

```yaml
# Formato proposto (v1)
version: 1
name: Fila do faturamento
queries:
  - key: notas_paradas
    title: Notas paradas na fila
    engine: sqlserver            # sqlserver | postgresql | oracle
    database: PROTHEUS
    every: 5m
    sql: |
      SELECT status AS situacao, COUNT(*) AS total
        FROM dbo.fila_nf GROUP BY status
    labels: [situacao]
    values:
      - { column: total, unit: count }
    alert:                       # opcional
      column: total
      above: 100
      for: 15m
      severity: HIGH
```

**Limites sugeridos no agente** (a validar): um só comando, transação somente leitura onde a engine permite, 5 s de tempo limite, intervalo mínimo de 60 s, uma conexão, 100 linhas e 200 séries por consulta. Passou do limite, a coleta inteira é descartada e a tela diz por quê. A barreira real é a permissão do usuário do banco: `advisor_monitor` não lê tabelas do cliente, e cada consulta precisa do `GRANT SELECT` que ela pede (o comando mostra qual falta).

**Dados:** o valor dos rótulos sai do servidor. A aprovação avisa isso e mostra as colunas. Texto livre longo é recusado.

**Zabbix:** segunda etapa, importar só um subconjunto do YAML (itens de banco com SQL, unidade e mapa de valores), listando na tela o que foi ignorado. XML não: é o mesmo conteúdo do YAML, e o Zabbix atual exporta os dois.

**Descartado:** SQL livre executado direto da nuvem; compatibilidade total com o Zabbix (expressões, pré-processamento e descoberta custam muito); embutir o sql_exporter (mais um processo, sem limite de séries documentado).

**Entregas:** (1) formato, validação e tela de importação; (2) aprovação e execução no agente, com limites; (3) gráfico, widget e limite que abre problema; (4) biblioteca de modelos prontos; (5) importação do Zabbix.

## 2. Backup feito por script na cron (P-36)

Ler o log é a ideia mais simples e a mais frágil. Se a cron parou, o log de ontem continua dizendo "sucesso". Um `pg_dump > arquivo` cria o arquivo antes de copiar qualquer dado, `pg_dump | gzip` esconde o erro sem `pipefail`, e o `expdp` [pode falhar sem gravar log](https://docs.oracle.com/database/121/SUTIL/GUID-34D0DEE7-3530-42DC-BE01-C2588CC73CE5.htm). Por isso a proposta tem três fontes, da mais para a menos confiável:

| Fonte | Para quem | O que lê |
|---|---|---|
| **A. Registro da ferramenta** | pgBackRest, Barman, RMAN | [`pgbackrest info` em JSON](https://pgbackrest.org/command.html), [Barman em JSON](https://docs.pgbarman.org/release/3.16.0/user_guide/commands.html), [`V$RMAN_BACKUP_JOB_DETAILS`](https://docs.oracle.com/en/database/oracle/oracle-database/19/refrn/V-RMAN_BACKUP_JOB_DETAILS.html) |
| **B. Uma palavra na frente do script** | `pg_dump`, `pg_basebackup`, `expdp`, qualquer script | `advisor-agent backup-run --name noturno -- /opt/scripts/backup.sh` grava início, fim, código de saída e tamanho, e devolve o mesmo código de saída |
| **C. Arquivo ou log** | Quem não pode mexer na cron | Data e tamanho do arquivo e um texto de sucesso no log, com o aviso "confiança menor" |

Nas três, a plataforma conhece o horário esperado e **avisa quando o sinal não chega**: é o único jeito de pegar cron parada ou servidor desligado.

**Segurança:** a fonte B não envia a linha de comando nem a saída (podem ter senha). Na C, o caminho é autorizado no servidor, não na tela, e só saem data, tamanho e "achou ou não achou" o texto, nunca o conteúdo do log. O agente nunca executa backup por conta própria. Sem permissão de leitura é "não sei", nunca "em dia".

**Na tela:** entra no mesmo bloco "Se falhar hoje, o que perdemos?" e na mesma regra DB-013. "Backup concluído" fica separado de "restauração testada", que não dá para inferir.

**A confirmar:** se `V$RMAN_BACKUP_JOB_DETAILS` dispensa pacote pago (não aparece entre as views licenciadas do Diagnostics Pack, mas não há frase da Oracle que a isente; ver D-02), o privilégio mínimo, e o comportamento dentro de um PDB.

**Ordem sugerida:** B primeiro (resolve PostgreSQL e Oracle de uma vez), depois C, depois A.
