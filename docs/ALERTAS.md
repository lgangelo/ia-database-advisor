# Alertas de problema: como ligar

O Advisor avisa quando um problema abre, fica mais grave ou se resolve (decisões D-23 e T-127). Cada canal só aparece na tela depois de configurado no servidor. As linhas abaixo vão em `infrastructure/docker/.env`, **no servidor**; token e senha nunca vão para o repositório, para chat ou para uma sessão de IA.

## Telegram (grátis)

1. No Telegram, abra uma conversa com **@BotFather** e envie `/newbot`.
2. Escolha o nome que as pessoas verão e um nome de usuário terminado em `bot`.
3. O BotFather responde com o token. No servidor, como root e na pasta do projeto, rode:

   ```
   bash scripts/vm/enable-telegram.sh
   ```

   Ele pede o token sem mostrar na tela, confere com o Telegram, grava no `.env` e reinicia a api e o worker. Para desligar, use `--off`.
4. No app, entre em **Alertas → Conectar Telegram**, abra o link, toque em **Iniciar** e use **Enviar teste**.

Use um bot por ambiente: o Telegram não deixa dois sistemas lerem o mesmo bot. Se o token vazar, envie `/revoke` ao BotFather e troque o valor. O servidor só precisa de saída HTTPS para `api.telegram.org`.

## E-mail

Serve qualquer provedor com SMTP e TLS:

```
SMTP_HOST=smtp.seu-provedor.com
SMTP_PORT=587
SMTP_USER=usuario
SMTP_PASSWORD=senha
EMAIL_FROM='Advisor <alertas@seu-dominio.com>'
```

O domínio do remetente precisa de SPF e DKIM configurados no provedor, senão as mensagens caem no spam. **Ao ligar o SMTP, convites, confirmação de conta e troca de senha também passam a ser enviados de verdade.**

## Quando não chega

A tela **Alertas** mostra o estado de cada destino e o motivo da última falha. No servidor: `docker compose -f infrastructure/docker/compose.dev.yml --env-file infrastructure/docker/.env logs --tail 100 worker`.
