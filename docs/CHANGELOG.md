# Versões da plataforma

A numeração segue `MAIOR.MENOR.CORREÇÃO` (T-183) e fica em `package.json`:

- **CORREÇÃO** (0.1.1): conserta algo, sem novidade.
- **MENOR** (0.2.0): novidade para quem usa.
- **MAIOR** (1.0.0): primeira versão para clientes; depois dela, mudança que exige ação de quem usa.

O agente tem numeração própria (releases do agente). Para lançar: mude o número no `package.json`, acrescente
a versão no topo desta lista, espere o CI e crie a tag `v<número>` no commit.

## 0.1.0 (2026-12-26)

Primeira versão numerada.

- Monitoramento de SQL Server, PostgreSQL e Oracle, e do sistema dos servidores Linux, com agente local.
- Diagnósticos por regras, com explicação e o que fazer.
- Painel geral, painéis próprios, resumo do mês e gráficos por banco e por servidor.
- Alertas por e-mail, Telegram e Microsoft Teams, com janela de manutenção e limite de mensagens.
- Texto das consultas mais pesadas, opcional, desligado por padrão e sem os valores digitados.
- Backup, banco de reserva e rotinas do Oracle.
