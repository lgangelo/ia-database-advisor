# AI DATABASE ADVISOR
## Documento Mestre de Produto, Arquitetura e Desenvolvimento

**Versão:** 1.0  
**Status:** Base oficial de desenvolvimento — decisões aprovadas até dezembro de 2026  
**Tipo:** SaaS B2B — Database Intelligence / AI Database Advisor

---

# 1. INSTRUÇÕES PARA A IA DE DESENVOLVIMENTO

Este documento representa a especificação consolidada do produto AI Database Advisor.

Ele deverá ser utilizado como fonte principal de contexto durante todo o desenvolvimento.

A IA deverá:

1. Respeitar as decisões arquiteturais e funcionais definidas neste documento.
2. Não substituir tecnologias ou propor mudanças estruturais sem apresentar justificativa técnica.
3. Não implementar funcionalidades que não façam parte do escopo aprovado sem solicitar validação.
4. Trabalhar com entregas pequenas, incrementais e testáveis.
5. Priorizar segurança, isolamento multi-tenant, confiabilidade e qualidade de diagnóstico.
6. Não criar código apenas para satisfazer uma interface visual: toda funcionalidade deverá ter implementação real no backend.
7. Manter contratos, documentação e testes atualizados.
8. Não duplicar regras de negócio em diferentes módulos.
9. Identificar dependências e riscos antes de implementar cada funcionalidade.
10. Informar claramente o que está implementado, o que está pendente e o que foi validado.

**Importante:** não reconstruir o projeto inteiro em uma única etapa. A implementação deverá seguir o backlog e os critérios de aceite definidos neste documento.

---

# 2. VISÃO DO PRODUTO

## 2.1 Nome

AI Database Advisor.

Nome provisório aprovado para o produto.

## 2.2 Conceito

O AI Database Advisor será uma plataforma SaaS de inteligência e diagnóstico de bancos de dados.

O produto deverá atuar como um DBA digital, monitorando continuamente os ambientes dos clientes, identificando problemas, investigando possíveis causas, avaliando impactos e apresentando recomendações técnicas contextualizadas.

Não deverá ser apenas uma ferramenta de monitoramento, gráficos e alertas.

O principal diferencial será transformar dados técnicos em diagnósticos compreensíveis e ações recomendadas.

## 2.3 Proposta de valor

A plataforma deverá responder perguntas como:

- Meu banco de dados está saudável?
- Existe algum problema de performance?
- Por que determinada consulta está lenta?
- Existem sessões bloqueadas?
- Há deadlocks recorrentes?
- O banco está próximo de atingir algum limite?
- O crescimento do banco está fora do padrão?
- Existe uma regressão de performance?
- O problema começou quando?
- Qual é a causa mais provável?
- Qual o impacto operacional?
- O que devo fazer para corrigir?
- O problema já aconteceu anteriormente?

O objetivo é reduzir o tempo necessário para identificar, entender e resolver problemas de bancos de dados.

## 2.4 Público-alvo

Empresas que utilizam bancos de dados corporativos e precisam de visibilidade operacional e inteligência sobre seus ambientes.

Públicos prioritários:

- Empresas com infraestrutura de TI própria.
- Equipes de infraestrutura.
- DBAs.
- Analistas de banco de dados.
- Coordenadores e gestores de TI.
- Empresas com ambientes híbridos.
- Consultorias de infraestrutura e banco de dados.
- Empresas que não possuem um DBA dedicado.

## 2.5 Posicionamento

**AI Database Advisor — Intelligent Database Monitoring and Diagnostics.**

O produto deverá ser percebido como uma solução profissional de inteligência para bancos de dados, não como um simples dashboard de monitoramento.

---

# 3. ESCOPO FUNCIONAL APROVADO

## 3.1 Engines suportadas no MVP

As três engines fazem parte do primeiro MVP:

- Microsoft SQL Server.
- PostgreSQL.
- Oracle Database.

A implementação poderá ter capacidades diferentes por engine e versão.

A interface deverá informar claramente quais funcionalidades estão disponíveis para cada banco.

Não apresentar uma métrica como zero quando ela não é suportada ou não foi coletada. Utilizar indicadores de capacidade, cobertura e disponibilidade dos coletores.

## 3.2 Funcionalidades principais

1. Monitoramento de disponibilidade.
2. Monitoramento de conexões e sessões.
3. Identificação de bloqueios.
4. Identificação de deadlocks.
5. Monitoramento de performance.
6. Monitoramento de waits.
7. Monitoramento de crescimento.
8. Monitoramento de capacidade.
9. Análise de consultas.
10. Análise de índices.
11. Análise de estatísticas.
12. Histórico de métricas.
13. Health Score.
14. Motor de diagnósticos.
15. Correlação de eventos.
16. Findings e recomendações.
17. AI Advisor.
18. Chat contextual.
19. Notificações.
20. Relatórios.

A disponibilidade de cada funcionalidade dependerá das capacidades e permissões da engine.

---

# 4. MODELO DE OPERAÇÃO

A solução será um SaaS multi-tenant.

Cada cliente possuirá uma organização, com usuários, agentes, instâncias de bancos de dados, configurações, históricos e assinaturas próprios.

O produto deverá permitir que diferentes clientes utilizem a mesma infraestrutura SaaS sem acesso aos dados uns dos outros.

## 4.1 Fluxo operacional

1. Cliente acessa o site.
2. Conhece a plataforma.
3. Escolhe iniciar uma avaliação ou contratar um plano.
4. Cria sua conta.
5. Cria sua organização.
6. Acessa a aplicação.
7. Instala o agente local.
8. Configura as conexões com os bancos.
9. O agente inicia a coleta.
10. A plataforma recebe as métricas.
11. O motor determinístico identifica problemas.
12. Os findings são armazenados.
13. A IA recebe contexto estruturado.
14. O cliente visualiza diagnósticos e recomendações.

---

# 5. ARQUITETURA DE DOMÍNIOS

A arquitetura comercial e técnica deverá utilizar subdomínios independentes.

| Domínio | Função |
|---|---|
| dominio.com.br | Site público e comercial |
| app.dominio.com.br | Plataforma SaaS |
| api.dominio.com.br | Backend e ingestão |
| docs.dominio.com.br | Documentação |

O domínio definitivo ainda não foi escolhido.

## 5.1 Site público

Aplicação Next.js independente.

Responsável por apresentação, aquisição, conversão, cadastro, planos e início da contratação.

Páginas previstas:

- Home.
- Plataforma.
- Recursos.
- Bancos suportados.
- SQL Server.
- PostgreSQL.
- Oracle.
- Segurança.
- Preços.
- Comparativo de planos.
- Sobre.
- FAQ.
- Blog.
- Login.
- Cadastro.
- Termos de uso.
- Política de privacidade.

Requisitos:

- Responsividade.
- SEO técnico.
- Sitemap.
- Robots.txt.
- Metadados.
- Performance.
- Analytics.
- Eventos de conversão.
- Conteúdo técnico original.
- Integração com o cadastro e checkout.

O site deverá vender o produto de forma self-service.

A demonstração pública deverá utilizar dados fictícios claramente identificados.

## 5.2 Aplicação SaaS

Aplicação Next.js autenticada.

Módulos:

- Dashboard.
- Organizações.
- Usuários e permissões.
- Agentes.
- Instâncias.
- Métricas.
- Health Score.
- Findings.
- Diagnósticos.
- AI Advisor.
- Relatórios.
- Notificações.
- Assinatura e faturamento.
- Configurações.
- Auditoria.

## 5.3 Backend

NestJS.

Responsável por:

- Identidade.
- Organizações.
- RBAC.
- Agentes.
- Instâncias.
- Ingestão.
- Métricas.
- Diagnósticos.
- Findings.
- Intelligence Engine.
- AI Advisor.
- Billing.
- Payments.
- Entitlements.
- Onboarding.
- Notificações.
- Auditoria.

## 5.4 Documentação

Deverá incluir:

- Instalação do agente.
- Pré-requisitos.
- Compatibilidade por engine.
- Permissões necessárias.
- Configuração das conexões.
- Troubleshooting.
- Atualização do agente.
- Segurança.
- FAQ técnico.

---

# 6. STACK TECNOLÓGICA APROVADA

| Componente | Tecnologia |
|---|---|
| Site comercial | Next.js |
| Aplicação SaaS | Next.js |
| Backend | NestJS |
| Worker | Node.js + BullMQ |
| Agente | Go |
| Banco transacional | PostgreSQL |
| Métricas temporais | VictoriaMetrics |
| Filas e cache | Redis |
| Infraestrutura | Docker |
| Reverse proxy | Traefik v3 |
| IA | API de LLM |
| Comunicação | HTTPS e mTLS |
| Documentação | Aplicação web de documentação |

## 6.1 Arquitetura

Monólito modular NestJS, com worker separado e agente Go independente.

Não implementar microserviços no MVP.

O agente será independente do backend e poderá funcionar mesmo quando a plataforma estiver temporariamente indisponível, armazenando dados localmente para transmissão posterior.

## 6.2 Monorepo

Estrutura proposta:

```text
ai-database-advisor/
├── apps/
│   ├── marketing/
│   ├── app/
│   ├── api/
│   └── worker/
│
├── agent/
│
├── packages/
│   ├── contracts/
│   ├── database/
│   ├── auth/
│   ├── organizations/
│   ├── billing/
│   ├── payments/
│   ├── entitlements/
│   ├── onboarding/
│   ├── diagnostics/
│   ├── intelligence/
│   ├── ai-advisor/
│   ├── notifications/
│   ├── ui/
│   └── config/
│
├── infrastructure/
│   ├── docker/
│   ├── traefik/
│   └── monitoring/
│
└── docs/
    ├── PRODUCT.md
    ├── ARCHITECTURE.md
    ├── DATABASE_MODEL.md
    ├── API_CONTRACTS.md
    ├── BILLING.md
    ├── SECURITY.md
    ├── ONBOARDING.md
    └── ROADMAP.md
```

Marketing e App poderão compartilhar componentes e contratos, mas deverão manter layouts, navegação, autenticação e bundles independentes.

---

# 7. AGENTE LOCAL GO

## 7.1 Objetivo

O agente deverá ser instalado no ambiente do cliente.

Será responsável por:

- Conectar aos bancos de dados.
- Executar consultas de monitoramento.
- Coletar informações.
- Normalizar métricas.
- Identificar capacidades disponíveis.
- Armazenar dados temporariamente.
- Transmitir telemetria para o SaaS.
- Informar seu próprio estado operacional.

## 7.2 Modelo de comunicação

O agente inicia a comunicação outbound com a plataforma.

Não deverá exigir abertura de portas inbound no ambiente do cliente.

Comunicação por HTTPS e evolução para mTLS com identidade individual por agente.

## 7.3 Estrutura

```text
agent/
├── cmd/
│   └── advisor-agent/
│       └── main.go
│
├── internal/
│   ├── app/
│   ├── config/
│   ├── identity/
│   ├── database/
│   ├── collectors/
│   │   ├── common/
│   │   ├── sqlserver/
│   │   ├── postgres/
│   │   └── oracle/
│   ├── normalizer/
│   ├── buffer/
│   ├── transport/
│   ├── security/
│   └── logging/
│
├── pkg/
│   └── contracts/
│
├── migrations/
├── configs/
├── Dockerfile
└── go.mod
```

## 7.4 Interfaces

Implementar abstrações para:

- DatabaseAdapter.
- Collector.
- Scheduler.
- Normalizer.
- Transport.
- Buffer.

Cada engine terá adapter próprio.

Não forçar todas as engines a utilizarem abstrações incompatíveis com suas particularidades.

## 7.5 Frequências iniciais

| Categoria | Intervalo |
|---|---:|
| Critical | 15 segundos |
| Standard | 60 segundos |
| Performance | 5 minutos |
| Deep Analysis | 30 minutos |

Os intervalos deverão ser configuráveis e limitados para evitar sobrecarga.

## 7.6 Resiliência

- Timeout por consulta.
- Context cancellation.
- Exponential backoff.
- Jitter.
- Circuit breaker.
- Buffer local persistente.
- Retry.
- Recuperação após restart.
- Limite de armazenamento.
- Descarte controlado de dados antigos.
- Atualização de configuração.

Utilizar SQLite ou spool local para buffer persistente, conforme implementação.

Não instalar Redis localmente como dependência do agente.

---

# 8. COLETORES POR ENGINE

## 8.1 SQL Server

Utilizar principalmente DMVs e recursos nativos.

Fontes previstas:

- sys.dm_exec_sessions.
- sys.dm_exec_requests.
- sys.dm_os_wait_stats.
- sys.dm_tran_locks.
- sys.database_files.
- sys.dm_db_index_usage_stats.
- sys.dm_exec_query_stats.
- Query Store, quando disponível.
- Eventos compatíveis para identificação de deadlocks.

Verificar permissões conforme a versão do SQL Server.

No SQL Server 2022, considerar VIEW SERVER PERFORMANCE STATE para as operações que exigirem essa permissão.

## 8.2 PostgreSQL

Fontes previstas:

- pg_stat_activity.
- pg_stat_database.
- pg_stat_user_tables.
- pg_stat_user_indexes.
- pg_locks.
- pg_stat_statements, quando instalado.
- Informações de tamanho.
- Informações de replicação.

Detectar recursos opcionais.

Redigir dados sensíveis de consultas e atividades.

## 8.3 Oracle

Fontes previstas:

- V$INSTANCE.
- V$DATABASE.
- V$SESSION.
- V$SQL.
- V$SYSTEM_EVENT.
- V$LOCK.
- V$LOCKED_OBJECT.
- V$SYSSTAT.
- Informações de tablespaces.

Considerar CDB/PDB e identificar capacidades disponíveis.

RAC poderá ter suporte parcial ou ser tratado como capacidade evolutiva, conforme validação técnica.

Não depender de AWR, ASH ou Diagnostics/Tuning Packs sem validar licenciamento Oracle.

## 8.4 Métricas normalizadas

Exemplos:

- db_up.
- db_connections_total.
- db_active_sessions.
- db_blocked_sessions.
- db_deadlocks_total.
- db_transactions_total.
- db_database_size_bytes.
- db_cache_hit_ratio.
- db_query_duration_ms.
- db_wait_duration_ms.
- db_cpu_usage_ratio.
- db_io_read_bytes_total.
- db_io_write_bytes_total.

Diferenciar counters e gauges.

Tratar resets, deltas, ausência de dados e intervalos de coleta.

---

# 9. MODELO DE DADOS

## 9.1 Entidades operacionais

- Organization.
- User.
- Membership.
- Agent.
- AgentCredential.
- DatabaseInstance.
- InstanceCapability.
- CollectionJob.
- CollectionStatus.
- Finding.
- FindingEvidence.
- Recommendation.
- Alert.
- AIConversation.
- AIMessage.
- AuditLog.
- Plan.
- UsageRecord.

## 9.2 Entidades comerciais

- Product.
- Plan.
- PlanVersion.
- PlanFeature.
- PlanLimit.
- Customer.
- Subscription.
- SubscriptionItem.
- Payment.
- PaymentAttempt.
- Invoice.
- Coupon.
- CheckoutSession.
- BillingEvent.
- SubscriptionHistory.
- ProviderCustomerMapping.
- UsageRecord.

## 9.3 Regras

- Organização como unidade de isolamento.
- organization_id nas entidades de negócio, ou derivação segura por relacionamento.
- UUID para identificadores públicos.
- UTC.
- created_at e updated_at.
- Auditoria para operações importantes.
- Integridade referencial.
- Não confiar no organization_id enviado livremente pelo frontend.
- Testes de isolamento entre tenants.
- RLS PostgreSQL poderá ser utilizada como defesa adicional.

O PostgreSQL armazenará dados de negócio, configurações, findings, estados e auditoria.

VictoriaMetrics armazenará séries temporais.

Não armazenar métricas individualmente no PostgreSQL como estratégia principal.

---

# 10. INTELLIGENCE ENGINE

## 10.1 Objetivo

Transformar métricas e evidências em diagnósticos estruturados.

Fluxo:

Normalized Metrics → Feature Extraction → Rule Engine → Correlation Engine → Finding Classification → Persistence → AI Explanation → Notification/Dashboard.

O motor determinístico deverá funcionar independentemente da IA.

## 10.2 Regras iniciais

| Código | Diagnóstico |
|---|---|
| DB-001 | Banco indisponível |
| DB-002 | Sessões bloqueadas |
| DB-003 | Deadlocks recorrentes |
| DB-004 | Saturação de conexões |
| DB-005 | Crescimento acelerado |
| DB-006 | Waits elevados |
| DB-007 | Regressão SQL |
| DB-008 | Possível problema de índice |
| DB-009 | Estatísticas potencialmente desatualizadas |
| DB-010 | Falha de coleta |

Cada regra deverá conter:

- ID e versão.
- Engine.
- Versão mínima.
- Capabilities necessárias.
- Métricas.
- Janela de análise.
- Thresholds.
- Severidade.
- Chave de deduplicação.
- Template de finding.
- Template de recomendação.

## 10.3 Severidade

- CRITICAL.
- HIGH.
- MEDIUM.
- LOW.
- INFO.

Combinar thresholds absolutos, baseline histórica e duração.

## 10.4 Lifecycle

- NEW.
- OPEN.
- ACKNOWLEDGED.
- RESOLVED.
- SUPPRESSED.

Findings recorrentes deverão ser atualizados e deduplicados.

A resolução automática somente ocorrerá com evidência objetiva.

## 10.5 Recomendações

Não sugerir índices apenas porque existem full scans.

Considerar:

- Seletividade.
- Cardinalidade.
- Workload.
- Frequência de execução.
- Custo de manutenção.
- Espaço.
- Planos de execução.
- Benefício estimado.

---

# 11. HEALTH SCORE

Health Score de 0 a 100.

Pesos iniciais versionados:

| Dimensão | Peso |
|---|---:|
| Disponibilidade | 25% |
| Performance | 25% |
| Concorrência | 20% |
| Capacidade | 15% |
| Saúde operacional | 15% |

Classificação:

| Score | Classificação |
|---|---|
| 90–100 | Excelente |
| 75–89 | Bom |
| 60–74 | Atenção |
| 40–59 | Crítico |
| 0–39 | Muito crítico |

Dimensões sem dados suficientes não deverão ser consideradas perfeitas.

A interface deverá apresentar cobertura e qualidade dos dados utilizados no cálculo.

---

# 12. AI ADVISOR

## 12.1 Objetivo

Explicar os problemas identificados e auxiliar o usuário na investigação.

A IA não será responsável pela coleta nem pela identificação primária de métricas.

Ela receberá contexto estruturado, autorizado e preparado pelo backend.

## 12.2 Fluxo

1. Motor determinístico identifica finding.
2. Backend busca evidências.
3. Backend prepara contexto.
4. Dados sensíveis são redigidos.
5. Contexto é enviado ao provedor LLM.
6. Resposta é validada.
7. Resultado é armazenado.
8. Interface apresenta diagnóstico.

## 12.3 Estrutura de resposta

A saída deverá seguir schema estruturado:

- summary.
- probable_causes.
- confidence.
- evidence.
- impact.
- recommended_actions.
- risk.
- requires_dba_approval.
- missing_information.

## 12.4 Segurança

- IA sem acesso direto ao banco.
- Sem credenciais.
- Sem execução de SQL.
- Redaction e minimização.
- SQL e conteúdo do banco tratados como dados não confiáveis.
- Proteção contra prompt injection.
- Controle de consumo por organização.
- Registro de provedor, modelo, versão de prompt e custos.
- Timeout e fallback.
- Monitoramento de disponibilidade do provedor.

A indisponibilidade da IA não deverá interromper o monitoramento.

Nenhuma correção automática será executada no MVP.

Toda recomendação de alteração deverá exigir aprovação humana.

---

# 13. SEGURANÇA

A segurança será requisito estrutural, não uma etapa final.

## 13.1 Agente

- Comunicação outbound.
- Sem portas inbound.
- Credenciais locais.
- Usuários read-only.
- Permissões mínimas.
- Certificado individual.
- Token de enrollment curto e de uso único.
- Rotação e revogação.
- Buffer local protegido.
- Logs sem credenciais.

## 13.2 Plataforma

- HTTPS.
- Isolamento multi-tenant.
- RBAC.
- Rate limiting.
- Idempotência.
- Proteção contra replay.
- Auditoria.
- Criptografia de dados sensíveis.
- Gestão segura de sessões.
- Proteção dos webhooks.
- Controle de acesso no backend.

## 13.3 Atualizações

O agente deverá possuir:

- Versionamento semântico.
- Binários assinados.
- Canal stable/beta.
- Controle administrativo.
- Rollback.
- Validação de integridade.

Não realizar atualizações silenciosas com privilégios elevados no MVP.

## 13.4 Restrições

Nunca executar automaticamente:

- CREATE INDEX.
- ALTER SYSTEM.
- KILL SESSION.
- ALTER DATABASE.
- Alterações estruturais.
- Comandos destrutivos.

---

# 14. SITE COMERCIAL E JORNADA DE VENDA

O site deverá ser integrado ao produto e preparado para venda self-service.

## 14.1 Jornada

1. Visitante acessa o domínio principal.
2. Conhece a proposta de valor.
3. Consulta recursos, segurança e bancos suportados.
4. Consulta planos.
5. Escolhe avaliação gratuita ou contratação.
6. Cria conta.
7. Cria organização.
8. Inicia trial ou checkout.
9. Billing confirma o estado comercial.
10. Entitlements libera os recursos.
11. Cliente acessa a plataforma.
12. Inicia onboarding.

## 14.2 Trial aprovado

**Duração: 7 dias.**

Características:

- Acesso aos recursos do Professional.
- Limites de utilização definidos.
- Sem cartão obrigatório como regra inicial.
- Uma avaliação por organização como política padrão.
- Registro de início e término.
- Avisos de expiração.
- Contratação antes do término.
- Sem conversão automática para cobrança.
- Controle de abuso.

## 14.3 Planos

Estrutura prevista:

- Starter.
- Professional.
- Enterprise.

Preços e limites ainda não foram aprovados.

A arquitetura deverá suportar versões de planos, promoções e contratos antigos sem alterar retroativamente condições já contratadas.

---

# 15. BILLING ENGINE

## 15.1 Responsabilidades

O Billing Engine controla o estado comercial dos clientes.

O gateway processa pagamentos, mas não será a fonte exclusiva de verdade sobre o contrato comercial.

## 15.2 Pagamentos aprovados

- PIX.
- Cartão de crédito.

A recorrência deverá utilizar as capacidades efetivamente oferecidas pelo gateway selecionado.

PIX avulso e PIX Automático deverão ser tratados como modalidades diferentes.

## 15.3 Abstração de gateway

Criar interface:

- createCustomer.
- createCheckout.
- getSubscription.
- cancelSubscription.
- refundPayment.
- verifyWebhook.

Provedores candidatos ainda não selecionados:

- Mercado Pago.
- Asaas.
- Stripe.

## 15.4 Estados de assinatura

- PENDING.
- TRIALING.
- ACTIVE.
- PAST_DUE.
- SUSPENDED.
- CANCELLED.
- EXPIRED.

Diferenciar cancelamento imediato e cancelamento ao fim do período.

## 15.5 Webhooks

Eventos esperados:

- Checkout criado.
- Pagamento pendente.
- Pagamento aprovado.
- Pagamento recusado.
- Pagamento expirado.
- Assinatura criada.
- Assinatura renovada.
- Cobrança vencida.
- Assinatura cancelada.
- Reembolso.
- Chargeback, quando disponível.

Processamento:

1. Receber evento.
2. Validar autenticidade.
3. Persistir evento.
4. Verificar idempotência.
5. Enviar para fila.
6. Processar.
7. Atualizar billing.
8. Recalcular entitlements.
9. Notificar.
10. Registrar auditoria.

O redirect de sucesso não ativa assinatura. A ativação depende da confirmação validada pelo backend.

## 15.6 Inadimplência

Política inicial:

- Falha de pagamento: PAST_DUE.
- Notificação ao cliente.
- Período de tolerância configurável.
- Novas tentativas conforme gateway.
- Após tolerância: SUSPENDED.
- Pagamento confirmado: recuperação.

O cancelamento não deverá apagar dados.

Acesso de leitura e exportação deverá ser considerado durante suspensão e encerramento, de acordo com a política comercial e de retenção.

---

# 16. ENTITLEMENT ENGINE

Serviço central para decidir o que cada organização pode utilizar.

Não espalhar verificações como `plan === "PRO"` no código.

## 16.1 Recursos

Exemplos:

- ai_advisor.
- advanced_diagnostics.
- historical_analysis.
- reports.
- multi_environment.
- notifications.
- advanced_correlations.
- agent_management.

## 16.2 Limites

- database_instances.
- agents.
- retention_days.
- ai_requests_monthly.
- users.
- environments.
- report_exports_monthly.

## 16.3 Regras

- Validação no backend.
- Controle por organização.
- Registro de consumo.
- Limites configuráveis.
- Atualização após eventos de billing.
- Diferenciação entre recurso bloqueado e franquia excedida.
- Mensagens claras na interface.
- Suporte a upgrade e downgrade.
- Preservação de contratos antigos.

---

# 17. CHECKOUT

O checkout deverá ser integrado ao cadastro e ao Billing Engine.

Fluxo:

1. Seleção de plano.
2. Cadastro ou autenticação.
3. Criação de organização.
4. Validação de elegibilidade.
5. Criação de CheckoutSession.
6. Seleção de PIX ou cartão.
7. Processamento pelo gateway.
8. Confirmação via webhook.
9. Ativação da assinatura.
10. Atualização dos entitlements.
11. Direcionamento ao onboarding.

Suportar:

- Plano.
- Periodicidade.
- Cupom.
- Dados cadastrais e fiscais necessários.
- Método de pagamento.
- Aceite de termos.
- Organização.
- Estados de sucesso, pendência e falha.

Não armazenar dados completos de cartão.

---

# 18. ONBOARDING

O onboarding deverá conduzir o cliente até a primeira coleta válida.

Etapas:

1. Confirmação de e-mail.
2. Criação ou confirmação da organização.
3. Configuração do ambiente.
4. Escolha da engine.
5. Criação do agente.
6. Geração de token temporário.
7. Download e instalação.
8. Registro do agente.
9. Configuração da conexão local.
10. Teste de conectividade.
11. Primeira coleta.
12. Primeiro diagnóstico.

## 18.1 Experiência

A interface deverá apresentar:

- Progresso.
- Próximas etapas.
- Instruções por engine.
- Status do agente.
- Status de conexão.
- Erros de permissões.
- Última coleta.
- Primeiras métricas.
- Primeiro diagnóstico.

Agente registrado não significa onboarding concluído.

A primeira coleta válida será o critério técnico de conclusão.

---

# 19. API

Prefixo: `/api/v1`.

## 19.1 Autenticação

- POST /auth/register
- POST /auth/login
- POST /auth/refresh
- POST /auth/logout

## 19.2 Organizações

- GET /organizations
- POST /organizations
- GET /organizations/:id
- GET /organizations/:id/members
- POST /organizations/:id/invitations

## 19.3 Instâncias

- GET /instances
- POST /instances
- GET /instances/:id
- PATCH /instances/:id
- DELETE /instances/:id
- GET /instances/:id/capabilities
- GET /instances/:id/health
- GET /instances/:id/collections

## 19.4 Agentes

- POST /agents/enrollments
- POST /agents/enrollments/claim
- GET /agent/v1/config
- POST /agent/v1/heartbeat
- POST /agent/v1/telemetry
- POST /agent/v1/collection-status
- POST /agent/v1/events
- POST /agent/v1/capabilities

## 19.5 Findings

- GET /findings
- GET /findings/:id
- PATCH /findings/:id/status
- POST /findings/:id/feedback

## 19.6 Métricas

- GET /instances/:id/metrics
- GET /instances/:id/health-history

## 19.7 AI

- POST /ai/conversations
- POST /ai/conversations/:id/messages
- GET /ai/conversations/:id

## 19.8 Billing

- GET /public/plans
- GET /billing/plans
- GET /billing/subscription
- GET /billing/entitlements
- GET /billing/usage
- POST /billing/checkout
- GET /billing/checkout/:id
- POST /billing/checkout/:id/cancel
- POST /billing/subscription/cancel
- POST /billing/subscription/reactivate
- POST /billing/subscription/change-plan
- GET /billing/payments
- GET /billing/invoices
- POST /webhooks/:provider

## 19.9 Onboarding

- GET /onboarding/status
- POST /onboarding/agent-enrollment
- GET /onboarding/checklist

Todas as rotas deverão respeitar autenticação, autorização e isolamento multi-tenant.

---

# 20. MÉTRICAS E TELEMETRIA

Contrato de telemetria deverá contemplar:

- schemaVersion.
- agentId.
- batchId.
- sentAt.
- instance.
- collector.
- collectedAt.
- metrics.

Cada métrica deverá possuir:

- name.
- value.
- unit.
- labels.

Regras:

- Idempotência por batchId.
- Validação de schema.
- Limite de tamanho.
- Rate limiting.
- Controle de cardinalidade.
- Identificação de versão do agente.

Não colocar SQL completo, texto de consultas, parâmetros, session IDs ou dados de negócio em labels de métricas.

Labels de baixa cardinalidade:

- organization_id.
- instance_id.
- engine.
- environment.
- collector.

---

# 21. DASHBOARD E EXPERIÊNCIA DO PRODUTO

Dashboard global:

- Total de bancos.
- Bancos saudáveis.
- Bancos com problemas.
- Agentes conectados.
- Findings críticos.
- Health Score consolidado.
- Tendência histórica.
- Últimos eventos.
- Recomendações prioritárias.

Dashboard por instância:

- Engine.
- Versão.
- Ambiente.
- Status do agente.
- Última coleta.
- Health Score.
- Cobertura.
- Sessões.
- Locks.
- Waits.
- Queries.
- Capacidade.
- Findings.
- Histórico.
- Recomendações.

A experiência deverá priorizar clareza, rapidez de interpretação e ação.

Não transformar a plataforma em um painel excessivamente técnico sem contexto.

---

# 22. NOTIFICAÇÕES E RELATÓRIOS

Funcionalidades previstas:

- Alertas de problemas críticos.
- Alertas de disponibilidade.
- Alertas de bloqueios.
- Alertas de crescimento.
- Alertas de coleta.
- Resumo de saúde.
- Relatórios periódicos.
- Histórico de notificações.

Canais e limites comerciais deverão ser configuráveis por plano.

---

# 23. OBSERVABILIDADE DA PRÓPRIA PLATAFORMA

Monitorar:

- API latency.
- Queue backlog.
- Ingestion errors.
- LLM latency.
- LLM cost.
- Agent status.
- Collection success.
- Collection lag.
- Webhook failures.
- Billing processing failures.
- Entitlement errors.
- Onboarding conversion.

A plataforma precisa ser monitorada com a mesma disciplina aplicada aos bancos de seus clientes.

---

# 24. RETENÇÃO

Política inicial sugerida, sujeita a configuração por plano:

| Dados | Retenção inicial |
|---|---|
| Métricas detalhadas | 30 dias |
| Métricas agregadas | 12 meses |
| Eventos de agentes | 30 dias |
| Auditoria | 12 meses |
| Conversas de IA | Configurável |

A retenção deverá ser implementada por política e plano, não por valores espalhados no código.

---

# 25. BACKLOG DE IMPLEMENTAÇÃO

A implementação deverá seguir os seguintes épicos.

## Épico 01 — Fundação SaaS

- [ ] Monorepo.
- [ ] Next.js Marketing.
- [ ] Next.js App.
- [ ] NestJS API.
- [ ] Worker.
- [ ] PostgreSQL.
- [ ] Redis.
- [ ] VictoriaMetrics.
- [ ] Docker.
- [ ] Traefik.
- [ ] Autenticação.
- [ ] Organizations.
- [ ] Membership.
- [ ] RBAC.
- [ ] Isolamento multi-tenant.
- [ ] Logs estruturados.
- [ ] OpenAPI.
- [ ] Testes.

Critério: plataforma básica funcional com isolamento entre organizações.

## Épico 02 — Site comercial

- [ ] Design system.
- [ ] Home.
- [ ] Plataforma.
- [ ] Recursos.
- [ ] Bancos suportados.
- [ ] Segurança.
- [ ] Preços.
- [ ] FAQ.
- [ ] Blog.
- [ ] Login.
- [ ] Cadastro.
- [ ] SEO.
- [ ] Analytics.
- [ ] Demo fictícia.

Critério: visitante consegue conhecer o produto e iniciar cadastro.

## Épico 03 — Catálogo e trial

- [ ] Product.
- [ ] Plan.
- [ ] PlanVersion.
- [ ] PlanFeature.
- [ ] PlanLimit.
- [ ] Trial de 7 dias.
- [ ] Elegibilidade.
- [ ] Expiração.
- [ ] Avisos.
- [ ] Contratação durante trial.
- [ ] Administração de planos.

Critério: trial controlado pelo backend.

## Épico 04 — Billing

- [ ] Customer.
- [ ] Subscription.
- [ ] SubscriptionItem.
- [ ] Payment.
- [ ] PaymentAttempt.
- [ ] Invoice.
- [ ] BillingEvent.
- [ ] SubscriptionHistory.
- [ ] Máquina de estados.
- [ ] Inadimplência.
- [ ] Tolerância.
- [ ] Cancelamento.
- [ ] Upgrade.
- [ ] Downgrade.
- [ ] Auditoria.

Critério: ciclo comercial íntegro e auditável.

## Épico 05 — Gateway e webhooks

- [ ] Avaliar provedores.
- [ ] Interface PaymentProvider.
- [ ] PIX.
- [ ] Cartão.
- [ ] Recorrência suportada.
- [ ] Validação de webhooks.
- [ ] Idempotência.
- [ ] Persistência de eventos.
- [ ] Filas.
- [ ] Retry.
- [ ] Dead-letter queue.
- [ ] Reembolso.
- [ ] Reconciliação.
- [ ] Sandbox.

Critério: pagamento confirmado ativa assinatura sem duplicidade.

## Épico 06 — Entitlements

- [ ] Catálogo de recursos.
- [ ] Catálogo de limites.
- [ ] Serviço central.
- [ ] Validação no backend.
- [ ] Limites de instâncias.
- [ ] Limites de agentes.
- [ ] Limites de IA.
- [ ] Retenção.
- [ ] Registro de uso.
- [ ] Atualização após billing.
- [ ] Testes concorrentes.

Critério: nenhuma funcionalidade comercial protegida depende apenas do frontend.

## Épico 07 — Checkout

- [ ] Seleção de plano.
- [ ] Cadastro.
- [ ] Organização.
- [ ] CheckoutSession.
- [ ] PIX.
- [ ] Cartão.
- [ ] Estados de pagamento.
- [ ] Confirmação via webhook.
- [ ] Retomada de checkout.
- [ ] Histórico.
- [ ] Gestão de assinatura.

Critério: contratação self-service funcional.

## Épico 08 — Onboarding

- [ ] Checklist.
- [ ] Seleção de engine.
- [ ] Enrollment.
- [ ] Token temporário.
- [ ] Download do agente.
- [ ] Instruções.
- [ ] Registro.
- [ ] Configuração local.
- [ ] Teste de conexão.
- [ ] Primeira coleta.
- [ ] Primeiro diagnóstico.
- [ ] Recuperação de fluxo interrompido.

Critério: cliente chega à primeira coleta sem intervenção manual.

## Épico 09 — Agent Gateway e agente Go

- [ ] Identidade.
- [ ] Enrollment.
- [ ] Revogação.
- [ ] Heartbeat.
- [ ] Configuração remota.
- [ ] Telemetria.
- [ ] Idempotência.
- [ ] Buffer local.
- [ ] Retry.
- [ ] SQL Server Adapter.
- [ ] PostgreSQL Adapter.
- [ ] Oracle Adapter.
- [ ] Capabilities.
- [ ] Diagnóstico de permissões.
- [ ] Testes de resiliência.

Critério: coleta segura nas três engines.

## Épico 10 — Métricas e Dashboard

- [ ] Catálogo.
- [ ] Ingestão.
- [ ] VictoriaMetrics.
- [ ] Consultas.
- [ ] Dashboard global.
- [ ] Dashboard por instância.
- [ ] Histórico.
- [ ] Saúde de conexão.
- [ ] Sessões.
- [ ] Bloqueios.
- [ ] Capacidade.
- [ ] Status dos coletores.
- [ ] Cobertura.

Critério: visibilidade operacional funcional.

## Épico 11 — Intelligence Engine

- [ ] Rule Engine.
- [ ] DB-001 a DB-010.
- [ ] Deduplicação.
- [ ] Severidade.
- [ ] Lifecycle.
- [ ] Correlação.
- [ ] Baseline.
- [ ] Health Score.
- [ ] Recomendações.
- [ ] Feedback.
- [ ] Histórico.

Critério: diagnósticos rastreáveis e baseados em evidências.

## Épico 12 — AI Advisor

- [ ] Abstração LLM.
- [ ] Contexto diagnóstico.
- [ ] Redaction.
- [ ] Schema de resposta.
- [ ] Validação.
- [ ] Explicação de findings.
- [ ] Chat contextual.
- [ ] Controle de consumo.
- [ ] Controle de custo.
- [ ] Timeout.
- [ ] Fallback.
- [ ] Segurança contra prompt injection.

Critério: IA explica diagnósticos com evidências e sem acesso direto ao banco.

## Épico 13 — Segurança, documentação e lançamento

- [ ] Documentação de instalação.
- [ ] Documentação de permissões.
- [ ] Documentação de segurança.
- [ ] Política de privacidade.
- [ ] Termos.
- [ ] Auditoria.
- [ ] Testes multi-tenant.
- [ ] Testes de carga.
- [ ] Testes de segurança.
- [ ] Observabilidade.
- [ ] Retenção.
- [ ] Piloto.
- [ ] Correções.
- [ ] Lançamento.

Critério: plataforma operável, segura e pronta para clientes.

---

# 26. ORDEM DE EXECUÇÃO

A implementação deverá seguir entregas verticais.

## Fase A — Fundação

- Monorepo.
- Infraestrutura.
- Autenticação.
- Organizações.
- Multi-tenancy.
- Estrutura comercial inicial.
- Site público inicial.

## Fase B — Comercial mínimo

- Catálogo.
- Trial.
- Billing.
- Gateway em sandbox.
- Webhooks.
- Entitlements.
- Checkout.

## Fase C — Primeira coleta

- Agent Gateway.
- Agente Go.
- Conectores das três engines.
- Telemetria.
- VictoriaMetrics.

## Fase D — Monitoramento

- Dashboard.
- Histórico.
- Saúde.
- Sessões.
- Locks.
- Capacidade.

## Fase E — Intelligence

- Regras.
- Findings.
- Health Score.
- Correlação.
- Recomendações.

## Fase F — AI Advisor

- Contexto.
- Integração LLM.
- Diagnósticos explicados.
- Chat.
- Controle de custos.

## Fase G — Produto completo

- Onboarding refinado.
- Relatórios.
- Notificações.
- Gestão de assinatura.
- Segurança.
- Piloto.
- Lançamento.

O site comercial poderá evoluir em paralelo à fundação. O checkout de produção somente deverá ser ativado depois de validar billing, webhooks, reconciliação e entitlements.

---

# 27. CRITÉRIOS GERAIS DE ACEITE

Toda funcionalidade deverá possuir:

- Implementação real.
- Contrato de API.
- Validação de autorização.
- Testes.
- Tratamento de erros.
- Logs.
- Documentação.
- Segurança.
- Isolamento multi-tenant.
- Critério de conclusão.

Não considerar uma tela concluída se ela utiliza dados mockados sem identificação.

Dados fictícios são permitidos somente em demonstrações claramente identificadas.

O sistema deverá suportar falhas de rede, indisponibilidade de LLM, falhas de processamento e reinicializações sem perda indevida de estado.

---

# 28. DECISÕES APROVADAS E PENDENTES

## Aprovadas

- Nome AI Database Advisor.
- Posicionamento como Database Intelligence / AI Database Advisor.
- Modelo SaaS B2B.
- SQL Server, PostgreSQL e Oracle no MVP.
- Agente local independente em Go.
- Comunicação outbound.
- Credenciais de banco locais.
- Permissões read-only por padrão.
- NestJS.
- Next.js.
- PostgreSQL.
- VictoriaMetrics.
- Redis + BullMQ.
- Docker.
- Traefik.
- Monólito modular.
- API LLM abstrata.
- Motor determinístico independente da IA.
- IA sem acesso direto ao banco.
- Sem execução automática de correções no MVP.
- Site comercial integrado ao produto.
- Domínios separados para marketing, app, API e documentação.
- Trial gratuito de 7 dias.
- Trial sem cartão obrigatório como política inicial.
- Pagamentos via PIX e cartão.
- Billing Engine próprio.
- Abstração de gateways.
- Webhooks com idempotência.
- Entitlement Engine centralizado.
- Onboarding self-service.
- Backlog dividido em épicos.

## Ainda não definidos

Os itens abaixo não deverão ser inventados pela IA de desenvolvimento:

1. Domínio definitivo.
2. Gateway de pagamento definitivo.
3. Preços dos planos.
4. Limites comerciais de cada plano.
5. Periodicidade e condições comerciais definitivas.
6. Política exata de tolerância para inadimplência.
7. Provedor LLM definitivo.
8. Provedor de e-mail transacional.
9. Canais de notificação.
10. Identidade visual definitiva.
11. Versões mínimas exatas das três engines.
12. Política definitiva de suporte a RAC Oracle.
13. Política definitiva de retenção por plano.

A arquitetura deverá permitir configurar essas decisões sem reconstruir o sistema.

---

# 29. DIRETRIZ FINAL DE DESENVOLVIMENTO

O AI Database Advisor deverá ser construído como um produto SaaS comercializável, seguro e escalável, não como um projeto experimental de monitoramento.

A prioridade é desenvolver uma solução funcional de ponta a ponta.

O primeiro objetivo técnico é construir a fundação que permita:

1. Criar uma organização.
2. Controlar seu acesso.
3. Instalar um agente.
4. Conectar um banco.
5. Coletar métricas.
6. Receber telemetria.
7. Apresentar informações no dashboard.
8. Identificar um problema.
9. Produzir um finding.
10. Explicar o problema.

Em paralelo, deverá existir a estrutura comercial capaz de cadastrar clientes, controlar trial, receber pagamentos e gerenciar assinaturas.

A qualidade dos diagnósticos, a confiabilidade da coleta e a segurança dos dados serão os principais diferenciais técnicos.

**Princípio central:**

O cliente não deve precisar ser especialista em monitoramento para entender a saúde de seus bancos. O AI Database Advisor deverá transformar complexidade técnica em informação clara, evidências e recomendações acionáveis.