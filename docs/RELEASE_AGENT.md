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
2. Crie um repositório **público** só para releases. **Criado pelo responsável em 2026-12-24:**
   `lgangelo/agent-advisor-releases` (D-15).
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
4. O nome `lgangelo/agent-advisor-releases` é o `ADVISOR_RELEASE_REPO` dos passos 4 e 5.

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

**Caminho normal: o workflow [`release-agent.yml`](../.github/workflows/release-agent.yml)**, manual,
com ensaio ligado por padrão e aprovação do responsável. Configuração e passo a passo em
[signing/chave-openpgp.md](signing/chave-openpgp.md) §5. Os comandos abaixo são os mesmos passos à
mão, para entender ou diagnosticar.

```bash
export VERSION=0.1.0 ADVISOR_RELEASE_REPO=lgangelo/agent-advisor-releases

# 1. Build: grava https://github.com/lgangelo/agent-advisor-releases/releases nos instaladores.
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

Na VM de testes, `bash scripts/vm/enable-installer.sh` (como root) faz os passos 1 e 2 sem copiar
arquivos: remonta o `install.sh` a partir do repositório, só o aceita se o SHA-256 for o do
`SHA256SUMS` assinado da versão publicada, liga a opção e recria a API. Rode depois de **cada**
versão publicada; o `vm-test.sh` também faz isso onde o instalador já está ligado. Não gera o
`install.sh.asc`: `/agent/install.sh.asc` responde 404 até ele ser copiado do artefato.

Depois de publicar:

1. Copie `saida/install.sh`, `saida/install.ps1` e `saida/install.sh.asc` para o diretório do
   servidor da plataforma que o compose monta **só leitura** na API (`AGENT_INSTALLER_HOST_DIR`
   no `.env`, por exemplo `/srv/advisor/agent-installer`; dentro do contêiner ele aparece em
   `/srv/agent-installer`). O usuário `node` do contêiner precisa ler: diretório `0755`,
   arquivos `0644`.
2. **Somente na primeira release assinada**, ligue `AGENT_INSTALLER_AVAILABLE=true` e recrie a
   API. Sem os scripts no diretório, a API não sobe com essa opção.
3. Confira, de uma máquina fora da rede da plataforma:

   ```bash
   curl -fsSL https://<app>/agent/install.sh -o install.sh
   curl -fsSL https://<app>/agent/install.sh.asc -o install.sh.asc
   gpg --verify install.sh.asc install.sh   # fingerprint igual ao publicado no passo 3
   curl -fsSLI https://github.com/lgangelo/agent-advisor-releases/releases/latest/download/SHA256SUMS
   ```
4. Instale numa máquina de teste com o comando gerado no app.

Versões publicadas nunca são substituídas. Para corrigir uma versão, publique outra. Se um release
estiver comprometido:

- marque-o como pré-release;
- publique uma versão nova;
- troque os scripts no diretório montado na API (`AGENT_INSTALLER_HOST_DIR`).

## Primeira release, só Linux

**Aprovado pelo responsável em D-20 (2026-12-24):** a primeira versão sai só para Linux, sem
esperar o certificado Authenticode. A proibição de publicar vale para os artefatos Windows até
haver certificado ([DECISIONS.md](DECISIONS.md), D-20 e T-109).

Sem o certificado, o Linux pode sair sozinho com `ADVISOR_RELEASE_TARGETS=linux`. A assinatura
OpenPGP continua obrigatória, e nada do Windows é gerado nem publicado: o app mostra o comando
Windows como "ainda não publicado". Use o **mesmo** valor em todos os passos (por isso o `export`).

1. **Repositório de releases:** `lgangelo/agent-advisor-releases`, já criado. Falta o responsável
   conferir as proteções da seção 1 e o README.
2. **Chave OpenPGP:** [signing/chave-openpgp.md](signing/chave-openpgp.md) (uma vez). No
   `GNUPGHOME` de assinatura fica só a subchave. Publique o fingerprint da primária (seção 3).
3. **Variáveis da versão:**

   ```bash
   export VERSION=0.1.0 ADVISOR_RELEASE_REPO=lgangelo/agent-advisor-releases ADVISOR_RELEASE_TARGETS=linux
   export ADVISOR_GPG_KEY_FPR=<fingerprint da primária> ADVISOR_GPG_SIGNING_SUBKEY=<fingerprint da subchave>
   bash agent/installer/build-release.sh download-url   # confira as URLs
   ```

4. **Build** (Go 1.27; sem Go na máquina, use o contêiner):

   ```bash
   docker run --rm -v "$PWD:/repo" -w /repo -u "$(id -u):$(id -g)" -e HOME=/tmp \
     -e VERSION -e ADVISOR_RELEASE_REPO -e ADVISOR_RELEASE_TARGETS -e CGO_ENABLED=0 \
     golang:1.27.5-bookworm bash agent/installer/build-release.sh build dist
   ls dist   # advisor-agent_linux_amd64, advisor-agent_linux_arm64, install.sh (nada .exe nem .ps1)
   ```

5. **Assinatura** (modo required, sem nenhuma variável Authenticode):

   ```bash
   ADVISOR_RELEASE=1 bash scripts/signing/sign-release.sh dist
   ```

6. **Ensaio** (nada é enviado; confira que o comando do gh não tem `.exe`):

   ```bash
   ADVISOR_RELEASE=1 ADVISOR_PUBLISH_DRY_RUN=1 bash scripts/release/publish-github.sh dist
   ```

7. **Publicação** (gh com a conta de 2FA):

   ```bash
   ADVISOR_RELEASE=1 bash scripts/release/publish-github.sh dist
   ```

8. **Scripts para a plataforma** (no servidor da plataforma):

   ```bash
   bash agent/installer/build-release.sh layout dist saida
   sudo install -d -m 0755 /srv/advisor/agent-installer
   sudo install -m 0644 saida/install.sh saida/install.sh.asc /srv/advisor/agent-installer/
   ```

9. **`.env` da plataforma** (`infrastructure/docker/.env` ou `.env.staging`) e recriação da API:

   ```bash
   AGENT_INSTALLER_HOST_DIR=/srv/advisor/agent-installer
   AGENT_INSTALLER_AVAILABLE=true
   AGENT_INSTALLER_TARGETS=linux
   ```

   ```bash
   docker compose -f infrastructure/docker/compose.dev.yml --env-file infrastructure/docker/.env up -d --no-deps --wait api
   ```

10. **Teste:**

    ```bash
    curl -fsSL https://<app>/agent/install.sh -o install.sh
    curl -fsSL https://<app>/agent/install.sh.asc -o install.sh.asc
    gpg --verify install.sh.asc install.sh   # fingerprint igual ao publicado
    curl -s -o /dev/null -w "%{http_code}\n" https://<app>/agent/install.ps1   # 404: Windows não publicado
    ```

    No app, gere o comando de um servidor Linux de teste e rode-o lá. Na aba Windows, a tela deve
    avisar "Instalador para Windows ainda não publicado".

## Windows em versão de teste, sem certificado (D-24, T-139)

O workflow **Release do agente** usa `ADVISOR_RELEASE_TARGETS=windows-teste`: publica o Linux como
antes e o `advisor-agent_windows_amd64.exe` **sem Authenticode**. Só para teste, não para clientes.

- **O que garante o arquivo:** o `install.ps1` traz gravado o SHA-256 do `.exe` e recusa qualquer
  outro. O `install.ps1` consta do `SHA256SUMS` assinado com OpenPGP, e o
  `scripts/vm/enable-installer.sh` só o publica na plataforma se conferir.
- **O que não resolve:** o Windows não conhece essa assinatura. SmartScreen, Smart App Control,
  AppLocker, WDAC ou antivírus podem avisar ou bloquear. Não desligue a proteção para instalar.
- **Na plataforma:** atualize a API antes; depois rode `bash scripts/vm/enable-installer.sh`, que
  grava `AGENT_INSTALLER_TARGETS=windows-teste` e confere os dois scripts no ar.
- **Antes de publicar:** o workflow **Agente no Windows** precisa estar verde (instala, confere e
  remove o agente em Windows Server 2022 e 2025).

Quando o certificado chegar, a versão seguinte sai com `ADVISOR_RELEASE_TARGETS=all` (seção 4,
com as variáveis Authenticode), e o `.env` passa a `AGENT_INSTALLER_TARGETS=all` com o
`install.ps1` no diretório.

## Versão mínima assinada (P-31, requisito 3; T-119)

A assinatura cobre os arquivos, mas sozinha não amarra a versão: quem controlasse o repositório de
releases poderia servir em `latest/download` uma versão antiga que também está assinada. Por isso:

- O `build-release.sh build` grava no dist o arquivo `RELEASE` (uma linha `version=<semver>`) e
  embute a mesma versão nos instaladores (`ADVISOR_RELEASE_VERSION` / `$AdvisorReleaseVersion`).
- O `sign-release.sh` recusa, antes de tocar em arquivos, dist sem `RELEASE`, com `RELEASE`
  inválido ou com instalador de outra versão. O `RELEASE` entra no `SHA256SUMS` assinado.
- O `publish-github.sh` publica o `RELEASE` e recusa `VERSION` diferente da do `RELEASE` ou da
  embutida no `install.sh`.
- **Linux:** o `install.sh` baixa o `RELEASE`, confere o checksum (pela assinatura OpenPGP) e
  recusa versão **mais antiga que a dele** ou, com `--version`, diferente da pedida.
- **Windows:** a Authenticode cobre o `.exe`, não o `SHA256SUMS`. Por isso o `install.ps1`
  confere a versão que o próprio `.exe`, já verificado, informa (`-version`), com as mesmas regras.

Consequências:

- O instalador servido pela plataforma é sempre o da última versão publicada. Instalar uma versão
  **anterior** a ela com `--version` passa a ser recusado. É o comportamento pretendido: é
  justamente o rebaixamento que se quer impedir.
- Trocar os scripts no diretório da API (passo 8 do roteiro) faz parte de toda publicação. Sem
  isso, a versão mínima fica parada na versão anterior.
- Ordem de versões: SemVer 2.0. Um pré-release (`0.2.0-rc.1`) vem antes da versão final
  (`0.2.0`), e metadados `+…` não contam.

O `scripts/vm/enable-installer.sh` remonta o `install.sh` com a versão do `RELEASE` publicado,
conferido pelo `SHA256SUMS` assinado. A 0.1.0, anterior a esta regra, não tem `RELEASE` e continua
sendo remontada pelo código da época. `scripts/vm/enable-installer.test.mjs` confere que o
`install.sh` remontado é idêntico ao assinado.

Validado com testes (bash, gpg e Windows PowerShell 5.1). Falta rodar na VM e num Windows Server.
