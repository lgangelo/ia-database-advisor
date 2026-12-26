# BILLING — Vida do cliente, assinatura e cobrança

Como um cliente entra, paga, atrasa, sai e volta. Decisões técnicas: T-140 a T-146 em
[DECISIONS.md](DECISIONS.md). Tabelas: [DATABASE_MODEL.md](DATABASE_MODEL.md) §3. Rotas:
[API_CONTRACTS.md](API_CONTRACTS.md) §1.

> **Estado atual: nenhuma cobrança real é possível.** Não há gateway escolhido (P-02), preço (P-03)
> nem limite (P-04) aprovado, e o repositório não traz nenhum. O único provedor é a simulação, e toda
> tela, fatura e e-mail que vem dela diz que é simulação. Por padrão, tudo fica desligado e toda
> organização é piloto.

## 1. Estados

| Situação na tela | Estado no banco | Acesso |
|---|---|---|
| Piloto | sem linha em `subscriptions` | política piloto, como antes |
| Aguardando pagamento | `PENDING` | política piloto (desistir não tira nada) |
| Em teste | `TRIALING` | plano de teste |
| Ativa | `ACTIVE` | plano contratado |
| Em atraso | `PAST_DUE` | plano contratado (é a tolerância) |
| Suspensa | `SUSPENDED` | só consulta |
| Cancelada | `CANCELLED` | só consulta |
| Teste encerrado | `EXPIRED` | só consulta |

"Reativado" não é um estado: é a volta a `ACTIVE`, registrada no histórico.

**Só consulta:** o que já foi coletado continua visível. Param a coleta, os cadastros novos e a edição
de painéis (`ENTITLEMENT_READ_ONLY`), e o worker deixa de avaliar os bancos, para não abrir problema
falso de "banco parado". **Nada é apagado.**

## 2. Passagens

| Evento | De | Para | Quem causa |
|---|---|---|---|
| `trial_started` | piloto | `TRIALING` | usuário, ao criar a organização (com `BILLING_NEW_ORGS=trial`) |
| `contract_started` | piloto, `PENDING` | `PENDING` | owner ou financeiro |
| `payment_confirmed` | qualquer estado com assinatura | `ACTIVE` | provedor, por webhook autenticado |
| `payment_overdue` | `ACTIVE` | `PAST_DUE` | worker, no vencimento da fatura |
| `grace_ended` | `PAST_DUE` | `SUSPENDED` | worker, no fim da tolerância |
| `trial_ended` | `TRIALING` | `EXPIRED` | worker |
| `cancelled` | `TRIALING`, `ACTIVE`, `PAST_DUE`, `SUSPENDED` | `CANCELLED` | owner ou financeiro |
| `period_ended` | `ACTIVE` com cancelamento agendado | `CANCELLED` | worker |

A tabela vive em `packages/billing/src/states.ts`; o que não está nela é recusado com
`409 BILLING_STATE_INVALID`. Toda passagem grava, na mesma transação, a linha em
`subscription_history`, a auditoria, o novo acesso e, quando há, o aviso por e-mail. Agendar ou desfazer
cancelamento e troca de plano também fica no histórico, sem mudar o estado.

Regras que valem hoje:

- **Só o provedor ativa.** Voltar da página de pagamento não muda nada.
- **Tolerância** conta da data em que a plataforma marcou o atraso. Sem `graceDays` no plano, a
  assinatura nunca é suspensa sozinha (P-06).
- **Troca de plano** vale na próxima fatura, sem proporcional (P-51).
- **Cancelar** anula a fatura em aberto (P-52). Dá para cancelar no fim do período pago ou na hora.
- **Volta de uma suspensão** começa um ciclo novo no dia do pagamento (P-48).
- **Uma avaliação por organização:** a linha da assinatura é uma só, para sempre.
- **Pagamento estranho** (valor diferente, fatura anulada ou já paga, devolução, contestação) não mexe
  na assinatura: o evento fica como `review`, com registro na auditoria (P-50).

### Encerramento da organização (D-12)

Encerrar a organização é diferente de cancelar a assinatura: cancelar mantém os dados, encerrar apaga
tudo em 30 dias, inclusive faturas e histórico (ver P-49). Ao encerrar, a assinatura ativa é cancelada
no fim do período, a que está em atraso ou suspensa é cancelada na hora e o teste segue até a data.
Nada é cobrado nem avisado enquanto a organização está encerrada. Se o owner reabrir no prazo, a
situação é recalculada pelo calendário.

## 3. Quem faz o quê

- `packages/payments`: fala com o provedor. Só recebe, confere a assinatura e guarda o evento.
- `packages/billing`: catálogo, assinatura, faturas e avisos. É a fonte de verdade comercial.
- `packages/entitlements`: o que a organização pode usar agora. Lê a assinatura e nunca a altera.
- API: rotas e webhook. Worker: aplica os eventos, faz as passagens por tempo e envia os avisos.

O webhook só grava e responde. O worker lê `billing_events` como fila: tenta até 8 vezes, com espera
crescente, e depois deixa como `failed` para conferência. O mesmo evento recebido de novo não tem
segundo efeito.

## 4. Catálogo

Planos, preços, limites, dias de teste e de tolerância são **dados**. Uma versão publicada nunca muda:
mudar preço ou limite é publicar outra versão, e quem já contratou continua na dele. Só o papel de
migração escreve no catálogo.

```sh
DATABASE_MIGRATOR_URL=... node dist/cli/import-catalog.js catalogo.json   # em apps/api
```

Exemplo do formato. **Todos os números são fictícios e não representam proposta comercial:**

```json
{
  "plans": [
    {
      "code": "exemplo",
      "name": "Plano de exemplo",
      "description": "Só para mostrar o formato",
      "version": 1,
      "graceDays": 1,
      "invoiceLeadDays": 1,
      "features": {
        "agents.enroll": true,
        "telemetry.ingest": true,
        "host_metrics.collect": true
      },
      "limits": {
        "agents.max": 1,
        "instances.max": 1,
        "collection.min_interval_seconds": 60,
        "telemetry.max_samples_per_batch": 5000,
        "telemetry.max_series_per_instance": 1000,
        "telemetry.max_host_series_per_agent": 1000,
        "telemetry.max_batches_per_minute": 10,
        "panels.max": 1,
        "panels.max_widgets": 1,
        "alerts.max_destinations": 1
      },
      "prices": [{ "interval": "month", "amountCents": 100, "currency": "BRL" }]
    }
  ]
}
```

- Limite `null` = sem limite. Todas as chaves são obrigatórias.
- O plano de teste tem `trialDays`, não tem preço e não aparece à venda.
- Versão que já existe é ignorada, então importar o mesmo arquivo duas vezes não muda nada.

## 5. Configuração

| Variável | Padrão | Efeito |
|---|---|---|
| `BILLING_NEW_ORGS` | `pilot` | `trial`: organização nova começa no plano de teste do catálogo |
| `BILLING_PROVIDER` | `none` | `none`: sem contratação pelo app. `fake`: simulação |
| `BILLING_ALLOW_SIMULATED` | `false` | exigida para usar `fake` em produção, porque a simulação libera acesso sem pagamento |
| `BILLING_INTERVAL_MS` (worker) | `5000` | intervalo do agendador |

As organizações que já existem não ganham assinatura e seguem com a política piloto em qualquer
combinação acima.

## 6. Simulação

Com `BILLING_PROVIDER=fake`, a tela de Assinatura mostra "Simular aprovação" e "Simular recusa" no lugar
do pagamento. O resultado percorre o caminho completo: evento assinado, tabela, worker, assinatura e
acesso. Um provedor real entra como outro adapter de `PaymentProvider`, sem mudar `billing`.
