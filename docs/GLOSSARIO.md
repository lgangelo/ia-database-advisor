# Glossário das telas

Um conceito, um nome, em todas as telas (T-164). A primeira leitura usa a palavra comum; o termo
técnico vem entre parênteses, no detalhe ou na própria medida, e nunca some para quem precisa dele.

## Regras

1. Título, botão, aviso e estado vazio usam a coluna "Na tela".
2. Se o termo técnico é o que a pessoa vai pesquisar ou falar com o DBA, ele aparece ao lado:
   "Esperas (waits)".
3. Código de regra, nome de métrica, nome de coletor e título técnico da regra continuam visíveis,
   em texto secundário.
4. O código e a API seguem com os nomes em inglês (`finding`, `severity`, `widget`, `engine`).

## Termos

| Na tela                   | Termo técnico             | O que é                                                                     | Não usar                      |
| ------------------------- | ------------------------- | --------------------------------------------------------------------------- | ----------------------------- |
| Problema                  | finding                   | Algo que uma regra encontrou num banco ou servidor, com evidências          | achado, ocorrência            |
| Gravidade                 | severity                  | Crítico, alto, médio, baixo ou informativo                                  | severidade, criticidade       |
| Diagnósticos              | findings                  | A tela que lista os problemas                                               |                               |
| Alerta                    | alert                     | Mensagem enviada quando um problema abre, piora ou se resolve               | aviso (como nome da tela)     |
| Evidência                 | evidence                  | A medida que comprova o problema                                            |                               |
| Verificação               | evaluation                | Cada vez que as regras conferem os dados                                    | avaliação                     |
| Situação                  | status, state             | Como algo está agora                                                        | status, estado                |
| Tipo de banco             | engine                    | PostgreSQL, SQL Server ou Oracle                                            | engine                        |
| Banco                     | instance                  | O banco cadastrado; "instância" só quando a diferença importa               |                               |
| Agente                    | agent                     | Programa instalado no servidor que lê os números do banco e envia           |                               |
| Último sinal              | heartbeat                 | Quando o agente deu notícia pela última vez                                 | heartbeat                     |
| Coletor                   | collector                 | Parte do agente que lê um assunto (esperas, backup, tamanho)                |                               |
| Coleta incompleta         | partial coverage          | Algum coletor falhou ou falta permissão                                     | cobertura parcial             |
| Métrica                   | metric, série             | Um número acompanhado ao longo do tempo                                     | série                         |
| Dado, último dado         | sample, telemetry         | O valor recebido e quando chegou                                            | amostra, telemetria           |
| Sessões ativas            | active sessions           | Operações em andamento no banco                                             |                               |
| Esperas (waits)           | waits                     | Tempo que as operações passam paradas esperando algo                        | waits sozinho                 |
| Bloqueios (locks)         | locks                     | Uma operação segura um dado e a outra espera                                | locks sozinho                 |
| Conflitos (deadlocks)     | deadlocks                 | Duas operações se travam e o banco cancela uma delas                        | deadlocks sozinho             |
| Leituras pela memória     | cache hit ratio           | Parte das leituras que não precisou ir ao disco                             | acerto de cache               |
| Memória em disco (swap)   | swap                      | Disco usado como memória quando ela falta                                   | swap sozinho                  |
| Espera por disco (iowait) | iowait                    | Tempo do processador parado esperando o disco                               | espera de E/S                 |
| Desempenho                | performance               | Dimensão dos problemas ligados a lentidão                                   | performance                   |
| Bloco                     | widget                    | Cada quadro de um painel                                                    | widget                        |
| Aparelhos conectados      | login sessions            | Navegadores com a sua conta aberta; "sessões" fica para as sessões do banco | sessões ativas (como título)  |
| Destino de alerta         | alert destination         | Pessoa, conversa do Telegram ou canal do Teams que recebe alertas           |                               |
| Janela de manutenção      | maintenance window        | Período combinado em que o problema aparece, mas ninguém recebe alerta      |                               |
| Endereço do canal (webhook) | webhook URL               | Endereço secreto que o Teams cria para receber mensagens                    |                               |
