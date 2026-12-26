# Gateway de pagamento: comparação para decisão (P-02, E05-01)

Pesquisa de 2026-12-26. **Recomendação: Asaas.** Alternativa: Stripe. A escolha é do responsável; nada
foi contratado nem integrado.

Os valores vêm das páginas oficiais, salvo quando indicado, e mudam: conferir na proposta antes de
assinar. As contas usam mensalidades de exemplo, que **não são preços do produto** (P-03).

## 1. Resumo

| | Asaas | Stripe | Efí | Mercado Pago |
|---|---|---|---|---|
| **Custo no Pix e boleto** | melhor: valor fixo | percentual no Pix | percentual no Pix | percentual no Pix |
| **Custo no cartão** | melhor entre os confirmados | mais caro | intermediário | não confirmado |
| **Segurança da integração** | boa, com um cuidado (§3) | melhor | boa, mais trabalhosa | boa |
| **Facilidade de integrar** | boa | melhor | mais difícil | intermediária |
| **Nota fiscal de serviço** | pela mesma API | não encontrada | não encontrada | não verificada |
| **Pix Automático** | sim, em assinatura | sim, em assinatura | sim | não nas Assinaturas |

O **Pagar.me** (agora Stone) ficou fora: não publica tarifas, e a assinatura dele não lista Pix entre os
meios. O **Iugu** também não publica tarifas e não foi avaliado a fundo.

## 2. Valores

Tarifas normais, sem mensalidade nos três primeiros:

| | Asaas | Stripe | Efí | Mercado Pago (não oficial) |
|---|---|---|---|---|
| Pix | R$ 1,99 | 1,19% | 1,19% | 0,99% |
| Pix Automático | não confirmado | não confirmado | R$ 3,50 | — |
| Boleto pago | R$ 1,99 | R$ 3,45 | R$ 3,45 | R$ 3,49 a R$ 3,99 |
| Cartão à vista | 2,99% + R$ 0,49 | 3,99% + R$ 0,39 | 3,49% | 2,95% a 3,99% em 30 dias |
| Recebimento do cartão | 32 dias | 30 dias (a confirmar na conta) | cerca de 30 dias | conforme a taxa |
| NFS-e | R$ 0,49 por nota | — | — | — |
| Contestação de cartão | não confirmado | R$ 55, e mais R$ 55 para responder | não confirmado | não confirmado |

- **Asaas:** conta nova paga menos por 3 meses (Pix e boleto R$ 0,99; cartão 1,99% + R$ 0,49). Os avisos
  por e-mail e SMS custam R$ 0,99 por cobrança paga. A plataforma já envia os próprios e-mails.
- **Stripe:** usar o módulo de assinaturas (Billing) acrescenta 0,7%. Nossa assinatura já é controlada
  pela plataforma, então ele não deve ser necessário para cartão. Confirmar.
- **Mercado Pago:** a página oficial de tarifas recusou a leitura automática. Os números vêm de blogs,
  que divergem entre si.

**Quanto fica com o gateway em cada cobrança:**

| Cobrança de exemplo | Meio | Asaas | Stripe | Efí |
|---|---|---|---|---|
| R$ 100 | Pix | R$ 1,99 | R$ 1,19 | R$ 1,19 |
| R$ 100 | Cartão | R$ 3,48 | R$ 4,38 | R$ 3,49 |
| R$ 500 | Pix | R$ 1,99 | R$ 5,95 | R$ 5,95 |
| R$ 500 | Cartão | R$ 15,44 | R$ 20,34 | R$ 17,45 |
| R$ 1.000 | Pix | R$ 1,99 | R$ 11,90 | R$ 11,90 |
| R$ 1.000 | Cartão | R$ 30,39 | R$ 40,29 | R$ 34,90 |

O Pix do Asaas passa a ser mais barato que 1,19% em cobranças acima de R$ 167. Em qualquer gateway, o
cartão custa bem mais que o Pix: vale oferecer Pix primeiro, principalmente no plano anual.

## 3. Segurança

| | Asaas | Stripe | Efí | Mercado Pago |
|---|---|---|---|---|
| Aviso de pagamento (webhook) | token fixo no cabeçalho, sem assinatura do conteúdo | assinatura sobre o conteúdo | certificado dos dois lados (mTLS), sem assinatura do conteúdo | assinatura, mas o aviso traz só o id |
| Cartão digitado na página do gateway | sim | sim | link de pagamento; Pix Automático sem página pronta | sim |
| PCI DSS | nível 1 | nível 1 | declara certificação | declara certificação |
| Banco Central | instituição de pagamento autorizada | instituição de pagamento; autorização não confirmada | declara autorização | não verificado |
| Proteção da chave | lista de IPs e validade | não verificado | certificado | não verificado |

**O cuidado com o Asaas:** o aviso dele não traz assinatura do conteúdo. A integração deve:

1. comparar o token em tempo constante e aceitar só os IPs oficiais;
2. **consultar a cobrança na API do Asaas antes de ativar qualquer coisa**, conferindo valor e situação;
3. restringir a chave de API ao IP do servidor.

Com a consulta, um aviso falso não libera acesso. Em qualquer opção, usar a página de pagamento do
gateway: número de cartão nunca passa pela nossa plataforma.

## 4. Integração com o que já existe

A base está pronta com a simulação ([BILLING.md](../BILLING.md)). O gateway entra como outro adapter de
`PaymentProvider`.

| | O que muda na plataforma |
|---|---|
| **Stripe** | menor esforço: webhook assinado e chave de idempotência já no formato que usamos |
| **Asaas** | esforço médio: consultar a cobrança antes de aplicar o aviso; procurar a cobrança pela nossa referência antes de repetir um pedido, porque a API não tem chave de idempotência; confirmar no ambiente de testes que o aviso do checkout permite achar o nosso pedido |
| **Mercado Pago** | esforço médio: a consulta é obrigatória, porque o aviso traz só o id; Pix e boleto saem das Assinaturas depois de 15/03/2027 |
| **Efí** | esforço maior: certificado no proxy de entrada e APIs separadas para Pix e para cartão |

Comum a todos, em duas etapas:

1. **Pagar cada fatura** pela página do gateway (Pix ou cartão). É o que a base já prevê.
2. **Débito automático** (cartão salvo e Pix Automático), que exige ampliar a interface.

Asaas, Stripe e Efí têm ambiente de testes. Na Efí, foi confirmado só para o Pix.

## 5. Por que o Asaas

- Clientes B2B costumam pagar por Pix e boleto, e nesses meios o custo é fixo e baixo.
- A nota de serviço sai pela mesma API, inclusive de forma automática em assinaturas. Com outro gateway,
  é preciso contratar e integrar um emissor à parte (P-16).
- O ponto fraco, o aviso sem assinatura do conteúdo, tem solução conhecida e barata.

**Escolher a Stripe** se a prioridade for a integração mais simples e robusta ou a venda para fora do
Brasil, aceitando pagar mais e resolver a nota fiscal à parte.

## 6. Antes de contratar

1. Pedir ao Asaas a proposta com as tarifas definitivas, inclusive de Pix Automático e de contestação.
2. Confirmar com o contador se a NFS-e do município da empresa é atendida (P-16).
3. Decidir se o boleto entra: o PRODUCT §15.2 aprovou só Pix e cartão.
4. O responsável abre a conta de testes e guarda a chave fora do repositório.

## 7. Fontes

- Asaas: [preços](https://www.asaas.com/precos-e-taxas),
  [webhooks](https://docs.asaas.com/docs/sobre-os-webhooks),
  [reenvio](https://docs.asaas.com/docs/penalização-de-filas.md),
  [checkout](https://docs.asaas.com/docs/checkout-asaas),
  [idempotência](https://docs.asaas.com/docs/cobrança-duplicada-após-retry-sem-idempotência.md),
  [NFS-e em assinaturas](https://docs.asaas.com/docs/emitir-notas-fiscais-automaticamente-para-assinaturas.md),
  [lista de IPs](https://docs.asaas.com/docs/whitelist-de-ips.md),
  [PCI DSS](https://docs.asaas.com/docs/pci-dss-1.md)
- Stripe: [preços](https://stripe.com/br/pricing),
  [contestação](https://stripe.com/br/payments/pricing), [repasses](https://docs.stripe.com/payouts),
  [webhooks](https://docs.stripe.com/webhooks),
  [idempotência](https://docs.stripe.com/api/idempotent_requests),
  [Pix](https://docs.stripe.com/payments/pix),
  [Pix Automático](https://docs.stripe.com/payments/pix/pix-automatico.md),
  [segurança](https://docs.stripe.com/security)
- Efí: [tarifas](https://sejaefi.com.br/tarifas),
  [webhooks](https://dev.efipay.com.br/docs/api-pix/webhooks),
  [Pix Automático](https://dev.efipay.com.br/docs/api-pix/pix-automatico),
  [recorrência](https://sejaefi.com.br/efi-pay/plataforma-de-pagamento-recorrente)
- Mercado Pago:
  [webhooks](https://www.mercadopago.com.br/developers/pt/docs/your-integrations/notifications/webhooks),
  [meios em Assinaturas](https://www.mercadopago.com.br/developers/pt/docs/subscriptions/how-tos/payment-methods-by-country);
  tarifas por blogs: [AbacatePay](https://www.abacatepay.com/blog/taxas-do-mercado-pago),
  [Nação Digital](https://nacao.digital/blog/taxas-mercado-pago/)
- Pagar.me: [preços](https://pagar.me/precos),
  [assinaturas](https://docs.pagar.me/docs/assinaturas-1)
