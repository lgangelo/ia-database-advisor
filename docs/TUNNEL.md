# Publicar o ambiente de testes pela Cloudflare Tunnel

Ambiente de **teste** (D-11). Este roteiro usa um túnel **gerenciado localmente**: tudo é feito pela
linha de comando do `cloudflared` na VM, sem painel Zero Trust. O `cloudflared` cria os registros
DNS sozinho, e a VM não abre nenhuma porta de entrada.

```text
navegador ──HTTPS──> Cloudflare ══túnel══> cloudflared (VM) ──> 127.0.0.1:8081 (Traefik, entrada do túnel)
                                                                  ├─ advisor.btechsecurity.com.br      → site
                                                                  └─ advisor-app.btechsecurity.com.br  → app + /api
```

Pré-requisitos:

- a zona `btechsecurity.com.br` está na sua conta Cloudflare (DNS gerenciado pela Cloudflare);
- não existe registro DNS com os nomes `advisor` ou `advisor-app` (se existir, apague antes);
- o `bash scripts/vm-test.sh` passa na VM (a pilha está no ar).

Hostnames de **primeiro nível** (`advisor-app.…` e não `app.advisor.…`): o certificado gratuito da
Cloudflare só cobre `*.btechsecurity.com.br`.

Todos os comandos abaixo rodam **na VM, como root**.

---

## 1. Instalar o `cloudflared`

Pule este passo se `cloudflared --version` já responder (por exemplo, por causa do outro app).

```bash
curl -fsSL https://pkg.cloudflare.com/cloudflared-ascii.repo -o /etc/yum.repos.d/cloudflared.repo
dnf install -y cloudflared
cloudflared --version
```

## 2. Autorizar a VM na sua conta (uma vez)

```bash
cloudflared tunnel login
```

O comando mostra um link. Abra-o no navegador do seu computador, entre na Cloudflare e escolha a zona
**btechsecurity.com.br**. A VM recebe o arquivo `/root/.cloudflared/cert.pem`.

Se já existir um `cert.pem` (outro app), o comando avisa. Se ele for da mesma conta, pode reutilizar.

> **Antes do passo 3:** se `/etc/cloudflared/config.yml` já existe (outro app), o `cloudflared`
> usa o túnel dessa config, e não o nome passado no comando. Foi o que aconteceu na VM de testes: os
> CNAMEs foram para o túnel do outro app. Nesse caso, pule o passo 3, rode o passo 4 e siga o **5b**.

## 3. Criar o túnel

```bash
cloudflared tunnel create advisor-test
```

Anote o **ID** (UUID) impresso. O comando também cria `/root/.cloudflared/<ID>.json`, a credencial
do túnel. Trate esse arquivo como senha.

## 4. Criar os registros DNS

```bash
cloudflared tunnel route dns advisor-test advisor.btechsecurity.com.br
cloudflared tunnel route dns advisor-test advisor-app.btechsecurity.com.br
```

Cada comando cria um CNAME (proxied) apontando para `<ID>.cfargotunnel.com`. Eles aparecem em
**DNS → Records** no painel da zona.

## 5. Configurar e subir o túnel como serviço

> **Se o outro app da VM já usa o `cloudflared` como serviço**, não rode o `service install`.
> Pule para o 5b.

### 5a. VM sem `cloudflared` em uso

```bash
ID=<cole o ID do passo 3>
mkdir -p /etc/cloudflared
cp /root/.cloudflared/$ID.json /etc/cloudflared/
chmod 600 /etc/cloudflared/$ID.json
cat > /etc/cloudflared/config.yml <<EOF
tunnel: $ID
credentials-file: /etc/cloudflared/$ID.json
ingress:
  - hostname: advisor.btechsecurity.com.br
    service: http://127.0.0.1:8081
  - hostname: advisor-app.btechsecurity.com.br
    service: http://127.0.0.1:8081
  - service: http_status:404
EOF
cloudflared tunnel ingress validate
cloudflared service install
systemctl enable --now cloudflared
systemctl status cloudflared --no-pager
```

### 5b. VM que já tem um `cloudflared` rodando

O jeito mais simples é usar o **túnel que já existe** em vez do `advisor-test`:

1. Descubra o nome do túnel:
   ```bash
   grep -E '^tunnel:' /etc/cloudflared/config.yml
   cloudflared tunnel list
   ```
2. No passo 4, use esse nome no lugar de `advisor-test`. Neste caso, não crie o túnel do passo 3; se
   já criou, apague com `cloudflared tunnel delete advisor-test`.
3. Em `/etc/cloudflared/config.yml`, acrescente as duas regras **antes** da regra final
   (`- service: http_status:404`), sem mexer nas regras do outro app:
   ```yaml
     - hostname: advisor.btechsecurity.com.br
       service: http://127.0.0.1:8081
     - hostname: advisor-app.btechsecurity.com.br
       service: http://127.0.0.1:8081
   ```
4. Valide e reinicie:
   ```bash
   cloudflared tunnel ingress validate && systemctl restart cloudflared
   ```

Se o outro app usa um túnel criado pelo painel (com token), o `config.yml` não existe. Nesse caso
fique com o 5a: são dois túneis independentes, e eles convivem sem problema.

## 6. Ajustar o `.env` da pilha

Acrescente em `infrastructure/docker/.env`:

```bash
SITE_PUBLIC_HOST=advisor.btechsecurity.com.br
APP_PUBLIC_HOST=advisor-app.btechsecurity.com.br
APP_PUBLIC_URL=https://advisor-app.btechsecurity.com.br
MARKETING_SITE_URL=https://advisor.btechsecurity.com.br
MARKETING_APP_URL=https://advisor-app.btechsecurity.com.br
```

Não use `COMPOSE_PROFILES` nem `CLOUDFLARE_TUNNEL_TOKEN`: neste roteiro o túnel roda fora do Docker.

Depois, rode:

```bash
bash scripts/vm-test.sh
```

Esse comando reconstrói o site com as URLs públicas e roda a etapa *publicação pela Cloudflare*. Ela
acessa os dois endereços de fora e confere o `noindex`.

## 7. Testar no navegador

1. `https://advisor.btechsecurity.com.br`: o site. O botão **Criar conta** leva ao app.
2. `https://advisor-app.btechsecurity.com.br/cadastro`: crie uma conta.
3. O link de confirmação não chega por e-mail, porque ainda não há provedor. Pegue-o no outbox do worker:
   ```bash
   cd <repositório>
   docker compose -f infrastructure/docker/compose.dev.yml --env-file infrastructure/docker/.env \
     exec worker sh -c 'ls -t /var/lib/advisor/email-outbox/*.json | head -n1 | xargs cat' \
     | grep -o 'https://[^"]*verificar-email[^"]*'
   ```
4. Abra o link, entre, crie uma organização e convide alguém. O link do convite sai do mesmo outbox,
   com `convites/aceitar` no lugar de `verificar-email`.

Para conferir o `noindex`:

```bash
curl -sI https://advisor.btechsecurity.com.br | grep -i x-robots-tag
```

## Problemas comuns

| Sintoma | Causa provável |
| --- | --- |
| `route dns` falha com "record already exists" | já existe registro com esse nome na zona; apague-o e rode de novo |
| Erro 1033 / 530 no navegador | o `cloudflared` não está rodando: `systemctl status cloudflared`, `journalctl -u cloudflared -n 50` |
| Erro 502 | o túnel está no ar, mas o Traefik não responde em `127.0.0.1:8081`: `curl -sI -H 'Host: advisor.btechsecurity.com.br' http://127.0.0.1:8081/` |
| 404 do Traefik | `SITE_PUBLIC_HOST`/`APP_PUBLIC_HOST` ausentes no `.env`, ou a pilha não foi recriada depois de mudar o `.env` |
| Botão "Criar conta" do site leva para `app.localhost` | `MARKETING_APP_URL` ausente no `.env` (o site guarda a URL no build) |
| Login não mantém a sessão | o acesso foi feito por `http://`; use `https://` (os cookies saem com `Secure`) |

## Desligar

```bash
systemctl disable --now cloudflared
cloudflared tunnel delete advisor-test
```

O `tunnel delete` não apaga os registros DNS: remova os dois CNAMEs em **DNS → Records** no painel da zona.

No 5b, basta remover as duas regras do `config.yml` e reiniciar o serviço.
