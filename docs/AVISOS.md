# Avisos de problema: como ligar

O Advisor avisa quando um problema abre, fica mais grave ou se resolve (decisões D-23 e T-127). Cada canal só aparece na tela depois de configurado no servidor. As linhas abaixo vão em `infrastructure/docker/.env`, **no servidor**; token e senha nunca vão para o repositório, para chat ou para uma sessão de IA.

## Telegram (grátis)

1. No Telegram, abra uma conversa com **@BotFather** e envie `/newbot`.
2. Escolha o nome que as pessoas verão e um nome de usuário terminado em `bot`.
3. O BotFather responde com o token. No servidor, abra o `.env` num editor e acrescente:

   ```
   TELEGRAM_BOT_USERNAME=nome_do_seu_bot
   TELEGRAM_BOT_TOKEN=token-recebido
   ```

4. Recrie os serviços: `docker compose -f infrastructure/docker/compose.dev.yml --env-file infrastructure/docker/.env up -d api worker`
5. No app, entre em **Avisos → Conectar Telegram**, abra o link, toque em **Iniciar** e use **Enviar teste**.

Use um bot por ambiente: o Telegram não deixa dois sistemas lerem o mesmo bot. Se o token vazar, envie `/revoke` ao BotFather e troque o valor. O servidor só precisa de saída HTTPS para `api.telegram.org`.

## Microsoft Teams

No servidor, uma vez só: gere uma chave com `openssl rand -base64 32`, acrescente ao `.env` e recrie `api` e `worker` com o mesmo comando do Telegram:

```
ALERT_WEBHOOK_KEY=chave-gerada
```

Ela cifra o endereço dos canais. Guarde uma cópia: sem ela, cada canal precisa ser cadastrado de novo. Para trocar, use `nova,antiga`.

Depois, quem administra a organização:

1. No Teams, abra o menu **(…)** do canal e escolha **Fluxos de trabalho** (Workflows).
2. Escolha o modelo que envia alertas de webhook para um canal ("Send webhook alerts to a channel") e salve. O acesso ao gatilho precisa ser "Qualquer pessoa" (Anyone).
3. Copie o endereço que aparece no fim.
4. No app, em **Avisos → Conectar Teams**, cole o endereço, salve e use **Enviar teste**.

Confira no Teams se o teste apareceu: a Microsoft confirma que recebeu o pedido, não que publicou. Se nada chegar, veja o histórico de execuções do fluxo. O endereço é uma senha: quem o tiver escreve no canal. O fluxo pertence a quem o criou; se a conta dessa pessoa for desligada, os avisos podem parar. O servidor precisa de saída HTTPS para `*.api.powerplatform.com` e `*.logic.azure.com`.

## E-mail

Serve qualquer provedor com SMTP e TLS:

```
SMTP_HOST=smtp.seu-provedor.com
SMTP_PORT=587
SMTP_USER=usuario
SMTP_PASSWORD=senha
EMAIL_FROM='Advisor <avisos@seu-dominio.com>'
```

O domínio do remetente precisa de SPF e DKIM configurados no provedor, senão as mensagens caem no spam. **Ao ligar o SMTP, convites, confirmação de conta e troca de senha também passam a ser enviados de verdade.**

### Limite diário

Provedores de e-mail bloqueiam a conta que envia demais. Para limitar os avisos, acrescente (os números dependem do seu provedor):

```
ALERTS_EMAIL_DAILY_LIMIT_ORG=
ALERTS_EMAIL_DAILY_LIMIT_RECIPIENT=
```

O primeiro vale por organização e o segundo por pessoa, dentro da organização. Vazio é sem limite. Depois recrie o serviço `worker`. O último e-mail do dia avisa que o limite chegou, e o que faltar vai num resumo logo depois da meia-noite de Brasília. Convites, confirmação de conta e troca de senha não contam.

## Janela de manutenção

Em **Avisos → Janelas de manutenção**, marque o período em que um banco ou um servidor inteiro vai estar em trabalho: uma vez ou toda semana, no fuso que você escolher. Os problemas continuam nas telas, com a marca "Em manutenção", mas ninguém recebe aviso. O que ainda estiver aberto no fim da janela é avisado em seguida. Não precisa mudar nada no servidor.

## Quando não chega

A tela **Avisos** mostra o estado de cada destino e o motivo da última falha. No servidor: `docker compose -f infrastructure/docker/compose.dev.yml --env-file infrastructure/docker/.env logs --tail 100 worker`.
