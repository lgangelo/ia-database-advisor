# Publicação do agente (responsável pela release)

Hospedagem decidida em D-15:

- Binários, `SHA256SUMS`, `SHA256SUMS.asc` e a chave pública vão para o **GitHub Releases de um
  repositório público, só de releases**.
- `install.sh` e `install.ps1` são servidos pela **plataforma**, em `GET /agent/install.sh` e
  `/agent/install.ps1` da API (mais `/agent/install.sh.asc`, a assinatura do script).

Quem comprometer um dos dois servidores não controla o outro. Assinatura e checksum seguem o
ADR-0006.

Os passos abaixo são **ações externas**: só o responsável pela release, ou o CI configurado por
ele, executa. Nenhuma sessão de desenvolvimento cria o repositório nem publica versões.

## 1. Repositório de releases (uma vez)

1. Use uma conta ou organização do GitHub **com 2FA obrigatório** para todos os membros
   (Settings → Authentication security → Require two-factor authentication).
2. Crie um repositório **público** só para releases, por exemplo `<dono>/advisor-agent-releases`.
   Ele recebe apenas um README com:
   - o que o repositório contém;
   - um link para a página onde o fingerprint está publicado (ver 3).

   O código fica no repositório principal.
3. Proteções:
   - **Releases imutáveis** (Settings → General → Releases), se a opção estiver disponível na
     conta. Um release publicado não muda mais.
   - **Ruleset de tags** `v*`: só administradores e o CI podem criar tags; ninguém pode atualizar
     nem apagar.
   - **Ruleset da branch padrão**: exige pull request e bloqueia force push.
   - **Actions desativadas** no repositório de releases, que não roda código.
   - **Acesso de escrita** só para o responsável e para a conta do CI.
     - O token do CI deve ser um *fine-grained token* restrito a esse repositório, com
       **Contents: write** e nada mais.
     - Guarde o token como segredo do CI, nunca em arquivo.
4. Anote o nome `<dono>/<repo>`. É o `ADVISOR_RELEASE_REPO` dos passos 4 e 5.

## 2. Chaves de assinatura (uma vez)

Os requisitos estão no ADR-0006, P-26 e P-27:

- **Chave OpenPGP de release** (D-16; roteiro em [signing/chave-openpgp.md](signing/chave-openpgp.md)):
  assina o `SHA256SUMS`. A primária só certifica e fica fora do CI; o CI assina com a subchave.
  `ADVISOR_GPG_KEY_FPR` é o fingerprint da **primária**, o que se publica no passo 3.
- **Certificado Authenticode** para o `.exe` e o `install.ps1`, com a variável
  `ADVISOR_AUTHENTICODE_PUBLISHER`. Opcionalmente, fixe também `ADVISOR_AUTHENTICODE_THUMBPRINT` e
  `ADVISOR_AUTHENTICODE_ISSUER`.

## 3. Onde publicar o fingerprint (requisito 2 de P-31)

O fingerprint da chave OpenPGP (40 hex) e o editor Authenticode precisam estar publicados **fora
do servidor de download**. Quem baixa o `install.sh` ou o `SHA256SUMS.asc` confere com uma fonte
que o GitHub não controla. Publique em pelo menos dois destes lugares:

1. Página de segurança do **site institucional**, no domínio da empresa.
2. Página de ajuda do **app**, no domínio da plataforma, ao lado do comando de instalação.
3. `docs/SECURITY.md` do repositório principal, com a data em que a chave passou a valer.

Não basta o README do repositório de releases: ele está no mesmo servidor dos binários. Ao trocar
a chave, publique a nova nos mesmos lugares, com a data da troca, antes da primeira versão
assinada com ela.

## 4. Publicar uma versão

```bash
export VERSION=0.1.0 ADVISOR_RELEASE_REPO=<dono>/<repo>

# 1. Build: grava https://github.com/<dono>/<repo>/releases nos instaladores.
bash agent/installer/build-release.sh download-url   # confira as URLs antes
bash agent/installer/build-release.sh build dist

# 2. Assinatura (modo required, que é o padrão; ADVISOR_RELEASE=1 recusa o modo dev).
ADVISOR_RELEASE=1 ADVISOR_GPG_KEY_FPR=<fpr> ADVISOR_AUTHENTICODE_SIGN_CMD=… \
  ADVISOR_AUTHENTICODE_PUBLISHER=… bash scripts/signing/sign-release.sh dist

# 3. Ensaio: todas as conferências, sem enviar nada; mostra o comando do gh.
ADVISOR_RELEASE=1 ADVISOR_GPG_KEY_FPR=<fpr> ADVISOR_PUBLISH_DRY_RUN=1 \
  bash scripts/release/publish-github.sh dist

# 4. Publicação (gh autenticado com a conta de 2FA, ou o token do CI).
ADVISOR_RELEASE=1 ADVISOR_GPG_KEY_FPR=<fpr> bash scripts/release/publish-github.sh dist

# 5. Scripts para a plataforma.
bash agent/installer/build-release.sh layout dist saida
```

`publish-github.sh` recusa, sem enviar nada:

- execução sem `ADVISOR_RELEASE=1`;
- dist de desenvolvimento (`DEV-UNSIGNED.txt`);
- assinatura que não confere com o fingerprint informado;
- instaladores gravados para outro repositório;
- dist com subdiretórios;
- tag já publicada.

Uma versão com sufixo (`0.2.0-rc.1`) vira pré-release e não passa a ser a "latest".

Depois de publicar:

1. Copie `saida/install.sh`, `saida/install.ps1` e `saida/install.sh.asc` para o diretório do
   servidor da plataforma montado **só leitura** na API, por exemplo `/srv/agent-installer`.
   Configure `AGENT_INSTALLER_DIR=/srv/agent-installer`.
2. **Somente na primeira release assinada**, ligue `AGENT_INSTALLER_AVAILABLE=true` e reinicie a
   API. Sem os dois scripts no diretório, a API não sobe com essa opção.
3. Confira, de uma máquina fora da rede da plataforma:

   ```bash
   curl -fsSL https://<app>/agent/install.sh -o install.sh
   curl -fsSL https://<app>/agent/install.sh.asc -o install.sh.asc
   gpg --verify install.sh.asc install.sh   # fingerprint igual ao publicado no passo 3
   curl -fsSLI https://github.com/<dono>/<repo>/releases/latest/download/SHA256SUMS
   ```
4. Instale numa máquina de teste com o comando gerado no app.

Versões publicadas nunca são substituídas. Para corrigir uma versão, publique outra. Se um release
estiver comprometido:

- marque-o como pré-release;
- publique uma versão nova;
- troque os scripts no `AGENT_INSTALLER_DIR`.

## Pendente (P-31, requisito 3)

**Manifesto assinado com a versão mínima aceita.** Hoje a assinatura cobre os arquivos, mas não
amarra a versão. Quem controlar o repositório de releases pode servir em `latest/download` uma
versão antiga que ainda está assinada.

Caminho previsto:

- O `sign-release.sh` inclui no `SHA256SUMS` um arquivo `RELEASE` com a versão, coberto pela
  assinatura.
- O instalador, que vem da plataforma, ou seja, de outro servidor, traz embutida a versão com que
  foi gerado e recusa um `RELEASE` mais antigo.

Isso não entrou nesta etapa: mexe na verificação dos dois instaladores, no `verify-release.ps1` e
no formato da assinatura, e precisa ser validado na VM e num Windows Server.
