# Roteiro: gerar e guardar a chave OpenPGP de release (P-26, D-16)

Para o **responsável**, que gera a chave sozinho, na máquina dele. Ninguém da equipe e nenhuma
sessão de IA gera, vê ou guarda a chave mestra. Decisão: [D-16](../DECISIONS.md); desenho:
[ADR-0006 §3](../adr/0006-assinatura-de-codigo-do-agente.md); pipeline:
`scripts/signing/sign-release.sh`.

> **Situação em 2026-12-24:** a chave em uso é **provisória**, só para teste, e **não** seguiu este
> roteiro (D-21; ver "Variante provisória", no fim). Este roteiro é o caminho da chave
> **definitiva**, que precisa existir antes do primeiro cliente (P-34).

**Arranjo do D-16 (definitivo):**

- **Chave mestra.** Só com a capacidade *Certify*. Fica **offline**, em duas cópias criptografadas
  guardadas em lugares diferentes.
- **Fingerprint da mestra.** É o que fica fixado no `install.sh` e publicado no site.
- **Subchave de assinatura.** Validade de 2 anos. É a única coisa que vai para o CI.
- **Rotação.** Trocar ou revogar a subchave **não muda** o fingerprint fixado.

Os comandos foram conferidos com GnuPG 2.4 numa simulação com chave descartável, incluindo o fluxo
completo do `sign-release.sh` com a subchave (teste "chave do D-16" em
`scripts/signing/signing.test.mjs`). Tempo total: cerca de 2 horas, quase tudo com backup e teste
de restauração.

**Palavras usadas aqui**, para quem nunca usou gpg:

- **gpg** (GnuPG): o programa que cria chaves e assina arquivos. Tudo é digitado no Terminal.
- **Chave mestra:** a identidade. Só serve para criar e cancelar subchaves.
- **Subchave:** a que assina cada versão. Pode ser trocada sem mudar a identidade.
- **Fingerprint:** a "impressão digital" da chave, 40 caracteres de 0 a 9 e de A a F. É público.
- **Pinentry:** a janela que pede a senha da chave. Só digite a senha nela.
- **Arquivo `.asc`:** uma chave ou assinatura em forma de texto.

---

## 0. Antes de começar

**Material:**
- 4 pendrives:
  - um para o sistema live, com 8 GB ou mais;
  - dois para os backups (A e B), de qualquer tamanho;
  - um comum, de transporte, para levar a subchave ao GitHub (§4 e §5.3). Ponha nele antes uma
    cópia deste roteiro: no Tails offline você não terá internet para lê-lo;
  - de preferência novos ou recém-formatados.
- Papel e caneta, e um envelope lacrável para cada local de guarda.
- **Três senhas fortes e diferentes**, cada uma com 6 palavras sorteadas (diceware). Use **só letras
  minúsculas de a a z, sem acento nem cedilha**, com espaço entre as palavras: assim a senha é a
  mesma em qualquer teclado. Escreva as três no papel antes de começar, com o nome de cada uma:
  1. **senha da chave** mestra;
  2. **senha dos pendrives** de backup (LUKS);
  3. **senha da subchave do CI**, usada só no segredo do CI.

  Nenhuma delas fica guardada junto com o pendrive que ela abre.
- O **e-mail de release**, num domínio da empresa (P-01), por exemplo `release@<domínio>`. Se o
  domínio ainda não existir, use um provisório. Dá para acrescentar outro e-mail (UID) depois sem
  mudar o fingerprint.

### Onde gerar

| Lugar | Veredito | Por quê |
| --- | --- | --- |
| **Live USB offline** (Tails, ou Debian Live com `gnupg`) num computador qualquer, com a rede desligada | **Melhor** | Nada é gravado no disco do computador: a pasta do GnuPG vive na RAM e some ao desligar. Sem rede, nada vaza durante a geração. Sem antivírus ou ferramenta de gestão corporativa lendo os arquivos. |
| **VM Rocky** (a de testes) com a placa de rede **removida** e os pendrives ligados por *USB passthrough* | **Aceitável** | Linux com GnuPG e `cryptsetup` prontos, e isolada da rede. Mas a VM roda **dentro** do Windows corporativo: quem controla o host (TI, EDR, backup do disco da VM) pode, em tese, ver a memória e o disco da VM. Depois, apague a pasta do GnuPG e os snapshots criados no processo. |
| **Windows corporativo** (Gpg4win, com Defender e ferramentas de gestão) | **Não usar** | A pasta do GnuPG (`%APPDATA%\gnupg`) pode entrar no OneDrive, no backup ou no perfil móvel da empresa. A TI tem acesso de administrador e o EDR pode coletar arquivos. Não há como provar depois que a chave não ficou em algum lugar. |

**Entre os dois que você tem, a VM Rocky é a aceitável; o Windows corporativo não.** O melhor é
o live USB. Este roteiro usa o **Tails** porque:
- já traz GnuPG e o aplicativo Discos (LUKS);
- tem a opção de desligar toda a rede na tela de boas-vindas;
- não grava nada no disco.

Se usar a VM Rocky, os comandos são os mesmos. A diferença é criar os pendrives LUKS com
`cryptsetup` (§3) e confirmar antes que a VM está sem placa de rede.

### Preparar o Tails

1. Baixe o Tails em `tails.net` e **verifique a imagem** como o próprio site ensina. Grave a
   imagem no pendrive do sistema.
2. Dê boot por ele. Na tela de boas-vindas, **antes de clicar em iniciar**:
   - em **Language** (idioma), escolha **Português (Brasil)**;
   - em **Keyboard Layout** (teclado), escolha **Português (Brasil)**, ou o teclado que você tem de
     fato. O Tails começa com o teclado **americano**: vários símbolos e o `ç` ficam em outro lugar;
   - em **Additional Settings** (configurações adicionais), ative o **Offline Mode** (modo offline).

   Não configure armazenamento persistente. Clique em **Start Tails** (iniciar).
3. **Teste o teclado antes de criar qualquer senha.** Abra o **Editor de texto** e digite
   `ç ã / ? " ' ~ @ - $`. Se algum sair trocado, reinicie e corrija o teclado na tela de boas-vindas.
   As janelas de senha não mostram o que você digita: com o teclado errado, você criaria uma senha
   que não consegue repetir depois. Feche o editor sem salvar.
4. Abra um **Terminal**. Tudo a seguir roda nele.

**Como usar os comandos deste roteiro:**

- Abra a cópia do roteiro no pendrive de transporte e copie os comandos de lá. No Terminal, cole com
  **Ctrl+Shift+V** e aperte Enter. Rode **uma linha por vez** e leia o resultado. Exceções, que vão
  de uma vez só: o bloco de `cat > LEIA-ME.txt` até `EOF` (§3) e linhas que terminam em `\`.
- O que vem depois de `#` é explicação: não precisa digitar.
- **Não feche o Terminal** até o fim do §4. Ele guarda onde a chave está (`GNUPGHOME`) e os
  fingerprints (`FPR` e `SUB`). Se fechar antes do backup do §3, recomece do §1.
- Se aparecer um erro, pare. Até o §3 nada é definitivo: desligue o Tails e recomece.

```bash
gpg --version | head -1        # GnuPG 2.2 ou mais novo
export GNUPGHOME="$(mktemp -d)" # pasta temporária, na RAM no Tails
chmod 700 "$GNUPGHOME"
```

---

## 1. Gerar a chave mestra (só Certify)

**Algoritmo: RSA 4096.**

- **Por que não Ed25519:** o `gpgv` de todas as distribuições suportadas também aceita Ed25519.
  Mas a **mesma chave** vai assinar `.rpm` e o repositório APT (E09-21). O `rpm` de versões antigas
  e servidores com política FIPS podem não aceitar EdDSA. RSA 4096 é aceito por todos os alvos.
- **Por que não chave v5 ou pós-quântica:** o `gpgv` antigo dos clientes não lê chave v5 nem
  pós-quântica. O GnuPG 2.2 e o 2.4 geram v4 por padrão.

Troque `release@DOMINIO` pelo e-mail de release antes de apertar Enter:

```bash
gpg --quick-gen-key "AI Database Advisor - release <release@DOMINIO>" rsa4096 cert never
```

- A janela do pinentry pede a **senha da chave**. Digite duas vezes, a mesma do papel. A geração pode
  levar alguns minutos.
- `cert` deixa a mestra só com a capacidade Certify.
- `never` significa sem validade. Uma mestra com validade obrigaria a renová-la, e todo
  `install.sh` antigo, com a chave embutida, pararia de funcionar na data. A proteção de longo
  prazo é o certificado de revogação (§1.2).

### 1.1 Anotar o fingerprint

```bash
FPR="$(gpg --with-colons --list-keys | awk -F: '$1=="fpr"{print $10; exit}')"
echo "$FPR"                       # 40 dígitos hex: ESTE é o fingerprint de release
gpg --list-keys --keyid-format long "$FPR"   # deve mostrar  rsa4096 ... [C]
```

**Escreva o fingerprint no papel.** É ele que vai para o CI, para o site e para o repositório.

### 1.2 Certificado de revogação

O GnuPG já criou um: `$GNUPGHOME/openpgp-revocs.d/$FPR.rev`. Ele permite anunciar "esta chave não
vale mais" mesmo que a mestra seja perdida. Por isso também é sensível: quem tiver o arquivo pode
revogar a chave, mas não pode assinar nada com ela.

```bash
cp "$GNUPGHOME/openpgp-revocs.d/$FPR.rev" ./revogacao-$FPR.rev
```

Vai para os dois backups (§3). Opcionalmente, imprima e guarde no envelope.

---

## 2. Subchave de assinatura (2 anos)

```bash
gpg --quick-add-key "$FPR" rsa4096 sign 2y   # pede a senha da chave
SUB="$(gpg --with-colons --list-keys "$FPR" | awk -F: '$1=="fpr"{f=$10} END{print f}')"
echo "$SUB"                       # fingerprint da subchave (a última da lista)
gpg --list-keys --keyid-format long "$FPR"
#  pub rsa4096 ... [C]
#  sub rsa4096 ... [S] [expires: <daqui a 2 anos>]
```

Escreva o fingerprint da subchave e a **data de expiração** no papel. A rotação (§7) começa **um mês antes** dela.

---

## 3. Backup em dois pendrives criptografados

**Use LUKS2**, criptografia nativa do Linux:
- o Tails cria e abre volumes LUKS;
- a chave mestra só deve ser aberta num ambiente Linux offline, nunca no Windows.

O VeraCrypt também serve, mas o Tails só *abre* volumes VeraCrypt, não cria. Se escolher VeraCrypt,
crie o volume em outro lugar confiável.

**No Tails** (os nomes podem aparecer em português ou em inglês):

1. Ligue **só o pendrive A**, para não apagar outro por engano. Abra **Discos** (*Disks*, em
   Utilitários) e clique nele na lista. Confira o nome e o tamanho: **tudo nele será apagado**.
2. No menu da barra de título, escolha **Formatar disco** (*Format Disk*) e confirme.
3. Clique no botão **+** (criar partição) e avance até o nome do volume. Digite `ADVISOR-A`.
4. Em tipo, escolha **Disco interno para uso somente com sistemas Linux (Ext4)** e marque **Volume
   protegido por senha (LUKS)**.
5. Digite duas vezes a **senha dos pendrives** e clique em **Criar**.
6. Repita com o pendrive B e o nome `ADVISOR-B`.

**Na VM Rocky** (pendrive em `/dev/sdX`; confira com `lsblk` antes, porque o comando apaga o
pendrive):

```bash
sudo cryptsetup luksFormat --type luks2 /dev/sdX
sudo cryptsetup open /dev/sdX advisor-a
sudo mkfs.ext4 -L ADVISOR-A /dev/mapper/advisor-a
sudo mount /dev/mapper/advisor-a /mnt && sudo chown "$USER" /mnt
```

**Exporte para uma pasta e copie a mesma pasta nos dois pendrives:**

O primeiro `gpg` pede a **senha da chave**.

```bash
mkdir advisor-release && cd advisor-release
gpg --armor --export-secret-keys "$FPR" > mestra-secreta.asc  # mestra + subchave, protegidas pela senha da chave
gpg --armor --export "$FPR"             > chave-publica.asc
cp ../revogacao-$FPR.rev .
cat > LEIA-ME.txt <<EOF
Chave de release do AI Database Advisor (P-26, D-16)
Fingerprint da mestra:   $FPR
Subchave de assinatura:  $SUB  (expira em: ANOTAR)
Criado em: $(date -u +%F)   Roteiro: docs/signing/chave-openpgp.md no repositório
EOF
sha256sum * > CONFERE.sha256
cd ..
# Copie a pasta advisor-release para ADVISOR-A e ADVISOR-B (arraste no Tails ou cp -r) e depois:
sync
```

Ejete os dois pela interface (no Rocky, `sudo umount /mnt && sudo cryptsetup close advisor-a`).

**Não siga para o §4 sem conferir** que os dois pendrives abrem com a senha e têm a pasta
`advisor-release` com 5 arquivos. O teste completo é o do §6.

**Onde guardar:**
- **A** e **B** ficam em lugares fisicamente diferentes, por exemplo um cofre na empresa e outro
  em casa ou num banco.
- A **senha da chave** e a **senha dos pendrives** ficam em papel, num envelope lacrado, num
  terceiro lugar ou no gerenciador de senhas pessoal. Nunca no mesmo lugar do pendrive que abrem.
- O **fingerprint** não é segredo: pode ficar em qualquer lugar.

---

## 4. Exportar a subchave para o CI

O CI recebe **só a subchave**, com uma **senha própria**, diferente da senha da chave mestra. Se o
CI vazar, a senha dos backups não vaza junto. A troca de senha é feita numa **cópia** descartável da
pasta do GnuPG, para a chave dos backups continuar com a senha original.

```bash
COPIA="$(mktemp -d)"; cp -r "$GNUPGHOME"/. "$COPIA"/
GNUPGHOME="$COPIA" gpg --passwd "$FPR"
#   o pinentry pede a senha atual (senha da chave) e depois a nova (senha da subchave do CI)
GNUPGHOME="$COPIA" gpg --armor --export-secret-subkeys "$SUB!" > ci-subchave.asc
#   pede a senha da subchave do CI; o "!" exporta só esta subchave
gpgconf --kill gpg-agent; GNUPGHOME="$COPIA" gpgconf --kill gpg-agent; rm -rf "$COPIA"
```

**Confira** que o arquivo não contém a mestra:

```bash
T="$(mktemp -d)"; GNUPGHOME="$T" gpg --batch --import ci-subchave.asc
GNUPGHOME="$T" gpg --list-secret-keys --with-subkey-fingerprint
#  sec#  rsa4096 ... [C]     <- o "#" quer dizer: segredo da mestra AUSENTE (é o que queremos)
#  ssb   rsa4096 ... [S]
GNUPGHOME="$T" gpgconf --kill gpg-agent; rm -rf "$T"
```

Se aparecer `sec` **sem** o `#`, a mestra foi junto: apague o arquivo e refaça este passo.

Copie `ci-subchave.asc` e `advisor-release/chave-publica.asc` para o **pendrive de transporte** e
ejete-o. **Não o ligue no Windows corporativo**: o cadastro no GitHub é feito como no §5.3, e depois o
pendrive é formatado. O original da subchave continua dentro do `mestra-secreta.asc` dos backups.

Desligue o Tails. A pasta do GnuPG na RAM desaparece.

---

## 5. Configurar no GitHub e no repositório

O job que assina é o `.github/workflows/release-agent.yml` (E09-16). Ele só roda quando alguém clica
em **Run workflow**, só na `main`, e para antes de assinar até o responsável aprovar.

### 5.1 O que cadastrar

Tudo no *Environment* `release` do repositório `lgangelo/ia-database-advisor`. Não use os segredos
gerais do repositório: eles ficam visíveis para qualquer workflow.

| Nome | Tipo | Conteúdo | De onde vem |
| --- | --- | --- | --- |
| `ADVISOR_GPG_SUBKEY` | segredo | `ci-subchave.asc` inteiro, com as linhas `BEGIN` e `END` | §4 |
| `ADVISOR_GPG_SUBKEY_PASSPHRASE` | segredo | **senha da subchave do CI** (não a da mestra) | papel |
| `ADVISOR_RELEASES_TOKEN` | segredo | token que só escreve em `lgangelo/agent-advisor-releases` | §5.4 |
| `ADVISOR_GPG_KEY_FPR` | variável | fingerprint da **mestra**: 40 caracteres, maiúsculos, sem espaços | papel, §1.1 |
| `ADVISOR_GPG_SIGNING_SUBKEY` | variável, opcional | fingerprint da **subchave**, no mesmo formato | papel, §2 |

A chave pública não é cadastrada: o `sign-release.sh` a tira da própria subchave importada e a
embute no `install.sh`.

### 5.2 Criar o Environment (em qualquer computador)

Este passo não usa nenhum segredo. Pode ser feito no computador de trabalho.

1. Abra o repositório `lgangelo/ia-database-advisor` no GitHub e clique em **Settings**.
2. No menu da esquerda, clique em **Environments** e depois em **New environment**.
3. Digite `release` e clique em **Configure environment**.
4. Marque **Required reviewers** e escolha o seu usuário. Deixe **Prevent self-review**
   **desmarcado**: você é o único guardião, e com a opção marcada não poderia aprovar uma release
   que você mesmo disparou.
5. Desmarque **Allow administrators to bypass configured protection rules**.
6. Clique em **Save protection rules**.
7. Em **Deployment branches**, escolha **Selected branches and tags**. Clique em **Add deployment
   branch or tag rule**, deixe o tipo em **Branch**, digite `main` e clique em **Add rule**.
8. Em **Environment variables**, clique em **Add environment variable** e cadastre
   `ADVISOR_GPG_KEY_FPR` (e, se quiser, `ADVISOR_GPG_SIGNING_SUBKEY`). Confira com o papel,
   caractere por caractere.

> **Se o repositório ficar privado.** Nos planos Free, Pro e Team, o GitHub só oferece *Required
> reviewers* em repositório **público**. Se o repositório virar privado num desses planos, a
> aprovação deixa de existir. O workflow confere isso no início e se recusa a continuar.

### 5.3 Cadastrar a subchave (fora do Windows corporativo)

> **Não abra `ci-subchave.asc` no Windows corporativo, nem ligue nele o pendrive de transporte
> enquanto o arquivo estiver lá.** Antivírus, backup e ferramentas de gestão podem copiar o arquivo,
> e copiar e colar pode ficar no histórico da área de transferência. A senha da subchave também não
> deve ser digitada nesse computador.

Use uma segunda sessão do Tails, agora com internet, ou um computador pessoal em que você confie. Com
o Tails:

1. **Desligue** o Tails da geração e **guarde os pendrives A e B**. Eles nunca ficam ligados num
   computador com internet.
2. Ligue o Tails de novo, escolha idioma e teclado como no §0 e, desta vez, **não** ative o modo
   offline. Conecte à rede e abra o **Tor Browser**.
3. Entre no GitHub com a sua conta e o segundo fator. O GitHub pode pedir uma confirmação extra por
   causa do Tor.
4. Volte a **Settings → Environments → release**. Em **Environment secrets**, clique em **Add
   environment secret**.
5. Ligue o pendrive de transporte e abra `ci-subchave.asc` no **Editor de texto**. Selecione tudo
   (Ctrl+A), copie (Ctrl+C) e cole no campo **Value**, com o nome `ADVISOR_GPG_SUBKEY`. A primeira
   linha precisa ser `-----BEGIN PGP PRIVATE KEY BLOCK-----` e a última
   `-----END PGP PRIVATE KEY BLOCK-----`. Clique em **Add secret**.
6. Do mesmo jeito, cadastre `ADVISOR_GPG_SUBKEY_PASSPHRASE` com a senha da subchave do CI.
7. **Formate o pendrive de transporte** no aplicativo **Discos**, com a opção de sobrescrever os
   dados com zeros. Antes, copie `chave-publica.asc` para onde for usá-la: ela é pública e pode ir
   para qualquer lugar. Saia do GitHub e desligue o Tails.

O GitHub não mostra o valor de um segredo depois de salvo. Se colar errado, cadastre de novo por
cima; o workflow avisa qual está errado.

### 5.4 Criar o token de publicação (em qualquer computador)

O token só publica arquivos no repositório de releases. Sem a subchave, quem o tiver não consegue
assinar uma versão falsa.

1. No GitHub, clique na sua foto, em **Settings**, **Developer settings**, **Personal access tokens**
   e **Fine-grained tokens**. Clique em **Generate new token**.
2. **Token name:** `advisor-releases-ci`. **Expiration:** 90 dias; anote a data para renovar.
   **Resource owner:** `lgangelo`.
3. Em **Repository access**, escolha **Only select repositories** e marque **só**
   `agent-advisor-releases`.
4. Em **Permissions**, na parte de repositório, dê **Contents** com leitura e escrita (*Read and
   write*). Nada mais. O GitHub inclui *Metadata* (leitura) sozinho.
5. Clique em **Generate token**, copie e cadastre como o segredo `ADVISOR_RELEASES_TOKEN` no
   Environment `release`. Não guarde em arquivo.

### 5.5 Primeiro ensaio e publicação

1. No repositório, abra **Actions → Release do agente → Run workflow**. Confira que a branch é
   `main`, digite a versão (por exemplo `0.1.0`) e **deixe Ensaio marcado**. Clique em **Run
   workflow**.
2. Os jobs *Conferir pedido*, *Testes* e *Build* rodam sozinhos, sem nenhum segredo. Depois a página
   mostra que está esperando revisão: clique em **Review deployments**, marque `release` e em
   **Approve and deploy**. Só aprove uma execução que você mesmo iniciou.
3. O ensaio assina de verdade e faz todas as conferências, mas **não publica**. O artefato
   `ensaio-nao-instalar` serve só para conferir.
4. Se tudo passar, repita com a **mesma versão** e **Ensaio desmarcado**. A versão sai em
   `lgangelo/agent-advisor-releases` e não pode ser substituída depois.
5. Na VM de testes, rode `bash scripts/vm/enable-installer.sh` e pule o resto deste passo. Em outro
   servidor: no fim da página da execução, baixe o artefato **`instalador-para-a-vps`** (`install.sh` e
   `install.sh.asc`) e siga os passos 8 a 10 de "Primeira release, só Linux" em [RELEASE_AGENT.md](../RELEASE_AGENT.md)
   (no passo 8, use os dois arquivos baixados em vez do `layout`). O
   artefato fica disponível por 30 dias.

O que o workflow garante:

- o job que assina recusa um binário diferente do que o job de build testou;
- a subchave fica numa pasta temporária, apagada mesmo se algo falhar;
- se a **mestra** tiver ido junto por engano, ele para e avisa: apague o segredo e siga o §8;
- faltando menos de 30 dias para a subchave expirar, aparece um aviso (§7).

A primeira release é **só para Linux**. O Windows espera o certificado Authenticode (P-25).

### 5.6 No repositório

Por PR, feito pelo responsável ou por alguém da equipe com o arquivo **público**:

- `chave-publica.asc` em `docs/signing/advisor-release-key.asc`;
- o fingerprint na seção "Fingerprint publicado" abaixo e em [SECURITY.md](../SECURITY.md) §10;
- o fingerprint também no site, que é um servidor **diferente** do de downloads (requisito 2 de
  P-31, D-15).

### Modo dev e modo required

A VM de testes continua montando a árvore com `ADVISOR_SIGNING_MODE=dev ADVISOR_ALLOW_DEV_SIGNING=1`,
sem assinatura e com a faixa "MODO DE DESENVOLVIMENTO". O workflow de release não define nenhuma das
duas e usa `ADVISOR_RELEASE=1`, que recusa o modo dev mesmo que alguém o configure por engano.

### Fingerprint publicado

**Chave PROVISÓRIA, só para teste** (D-21). Será trocada antes do primeiro cliente (P-34).

| | |
| --- | --- |
| Mestra (a que fica fixada no `install.sh`) | `38F367793516B15AAF863674AA7BEA30770DAE9E` |
| Subchave de assinatura | `C6F4D7C8D590FFA87A27DFF65A4EFFA224CED686`, expira em 2028-12-23 |
| Identificação | `AI Database Advisor - release <release@btechsecurity.com.br>` |
| Em uso desde | 2026-12-24 |
| Chave pública | [advisor-release-key.asc](advisor-release-key.asc) |

Confira a chave pública com:

```bash
gpg --show-keys --with-subkey-fingerprint docs/signing/advisor-release-key.asc
```

---

## 6. Testar a restauração (logo depois, e uma vez por ano)

Um backup só vale se abrir. Faça **para cada pendrive (A e B)**, num boot novo do Tails offline:

```bash
# abra o pendrive pelo Arquivos/Discos (senha dos pendrives) e entre na pasta advisor-release
sha256sum -c CONFERE.sha256                       # tudo OK
export GNUPGHOME="$(mktemp -d)"; chmod 700 "$GNUPGHOME"
gpg --import mestra-secreta.asc
FPR=<fingerprint anotado no papel>
gpg --list-secret-keys "$FPR"                     # "sec" SEM "#": o segredo da mestra está lá
# prova que a senha da chave funciona: certificar uma chave descartável
gpg --batch --passphrase '' --quick-gen-key teste-restauracao ed25519 sign 1d
gpg --local-user "$FPR!" --quick-sign-key \
  "$(gpg --with-colons --list-keys teste-restauracao | awk -F: '$1=="fpr"{print $10; exit}')"
gpg --check-sigs teste-restauracao                # mostra "sig!" da chave de release
```

Desligue o Tails ao terminar. Anote no `LEIA-ME.txt` (ou num registro à parte) a data do teste.
Para um pendrive que falhar, refaça a cópia a partir do outro.

---

## 7. Rotação da subchave (a cada 2 anos)

Comece **um mês antes** da expiração:

1. **Tails offline:** abra um backup e importe `mestra-secreta.asc` (como no §6).
2. **Nova subchave:**
   ```bash
   gpg --quick-add-key "$FPR" rsa4096 sign 2y
   ```
   Anote o novo `SUB`, que é a última da lista.
3. **Atualize os backups:** refaça as exportações do §3 e copie para **A e B**, substituindo a
   pasta.
4. **Atualize o CI:** exporte a nova subchave para o CI (§4) e troque `ADVISOR_GPG_SUBKEY` (e
   `ADVISOR_GPG_SIGNING_SUBKEY`, se usada).
5. **Atualize a chave pública** no repositório com a nova `chave-publica.asc`.
6. **Publique um release.** O `install.sh` novo embute a chave pública atualizada. O fingerprint
   fixado é o mesmo, então nada muda para o cliente.

A subchave antiga pode ficar até expirar. O `gpgv` dá `EXPKEYSIG` para assinatura feita por
subchave expirada, e o instalador só aceita `GOODSIG`. Por isso, **versões antigas ainda
oferecidas para download precisam ter o `SHA256SUMS.asc` reassinado** com a subchave nova antes
da expiração da antiga.

## 8. Se a subchave vazar (ou houver suspeita)

1. **Imediatamente:** apague `ADVISOR_GPG_SUBKEY` e `ADVISOR_GPG_SUBKEY_PASSPHRASE` do CI e
   suspenda os releases.
2. **Tails offline:** importe a mestra (§6) e revogue a subchave:
   ```bash
   gpg --edit-key "$FPR"
   #   gpg> list          (a subchave vazada aparece numerada, ex.: ssb ... é a "key 1")
   #   gpg> key 1         (seleciona; fica marcada com *)
   #   gpg> revkey        (motivo: 1 = a chave foi comprometida)
   #   gpg> save
   ```
3. Crie uma subchave nova e siga os passos 3 a 6 do §7.
4. Verifique se algum `SHA256SUMS.asc` foi assinado com a subchave vazada **fora** do pipeline.
   Os releases legítimos estão listados no repositório de releases (D-15). Reassine os que forem
   continuar disponíveis.
5. Registre o incidente (SECURITY.md) e avise os clientes. A chave pública com a revogação vai
   embutida no `install.sh` novo.

**Limite honesto:** um `install.sh` **antigo**, já baixado por alguém, traz embutida a chave sem
a revogação e continuaria aceitando a subchave vazada. Por isso:
- o `install.sh` é servido sempre na versão atual, pelo domínio da plataforma (D-15);
- os binários ficam em outro servidor;
- quem tem só a subchave ainda precisa comprometer o servidor de downloads para entregar algo.

### Se a mestra vazar ou os dois backups se perderem

- **Mestra vazada:** publique o certificado de revogação (`revogacao-<FPR>.rev`).
- **Nos dois casos:** gere uma chave nova do zero (§1 a §5) e troque o fingerprint em todo lugar
  (CI, site, SECURITY.md, chave no repositório). Avise os clientes, porque o `install.sh` antigo
  passa a recusar os releases novos.

**Backups perdidos sem vazamento:** a subchave atual continua assinando até expirar. Depois disso
não há como emitir outra. É por isso que existem duas cópias e o teste anual.

---

## 9. Incluir um segundo guardião depois

Quando houver outra pessoa de confiança (D-16), a forma mais simples, sem mudar a chave nem o
fingerprint, é esta:

1. Entregue a ela **um** dos pendrives (por exemplo, o B, ou uma terceira cópia feita como no §3).
2. Entregue também, em envelope lacrado e guardado num lugar diferente do pendrive:
   - a **senha dos pendrives** e a **senha da chave**; **ou**
   - **só a senha dos pendrives**, com a senha da chave num envelope que fica com você.

   A primeira opção dá autonomia total. A segunda exige os dois juntos para usar a mestra.
3. Entregue o **certificado de revogação**, para que ela possa revogar a chave se você estiver
   indisponível e houver vazamento.
4. Ela faz o teste de restauração do §6 com você presente. Registrem a data em
   [DECISIONS.md](../DECISIONS.md) (D-16) e atualizem SECURITY.md §10.

Se um guardião sair:
- troque as senhas;
- gere novos pendrives;
- recolha o pendrive antigo e destrua-o fisicamente;
- se houver qualquer dúvida sobre cópias, faça a **rotação da subchave** (§7).

A mestra continua a mesma, a menos que haja suspeita de cópia. Nesse caso, siga "Se a mestra
vazar".

---

## Variante provisória: contêiner sem rede na VPS (só para teste)

Foi o caminho da chave atual (D-21). Serve para testar a release assinada antes de ter o Tails e os
pendrives. **Não use para a chave que vai a clientes.**

**O que ela não garante.** O contêiner não tem rede, mas a **VPS tem**. Quem controla o servidor (um
invasor, o provedor, quem tem `root`) pode ler a memória durante a geração. Esta chave não pode ser
chamada de offline.

O que muda em relação ao roteiro:

- **Onde:** um contêiner descartável, sem rede, com a pasta do GnuPG em memória. A imagem precisa já
  ter o `gpg`, porque não há rede para instalar:

  ```bash
  docker run --rm -it --network none --log-driver none \
    --tmpfs /chave:mode=700,size=16m --workdir /chave golang:1.27.5-bookworm bash
  export GNUPGHOME=/chave/gnupg GPG_TTY=$(tty) && mkdir -m 700 "$GNUPGHOME"
  ```

  O `--log-driver none` importa: sem ele, o Docker grava em disco tudo o que aparece no terminal,
  inclusive uma chave mostrada com `cat`. Este comando é um modelo e ainda não foi ensaiado.
- **Geração:** os comandos dos §1, §2 e §4 são os mesmos. Confira o `sec#` do §4 antes de levar a
  subchave ao GitHub.
- **Guarda, no lugar dos pendrives:** `mestra-secreta.asc` (já cifrado pela senha da chave) e o
  certificado de revogação vão para o gerenciador de senhas pessoal, com uma **segunda cópia em outro
  lugar**. Guarde a senha da chave separada do arquivo: juntas, uma só invasão leva as duas.
- **No fim:** saia do contêiner (a pasta em memória some), limpe a tela e o histórico do terminal e não
  deixe cópia da chave no disco da VPS.

### Trocar pela chave definitiva (P-34)

Antes do primeiro cliente:

1. Gere uma chave **nova** pelos §1 a §4. Não importe a provisória no Tails nem crie subchave nela: o
   que se perde é a confiança na mestra.
2. Troque no Environment `release` os dois segredos da subchave e as duas variáveis de fingerprint
   (§5).
3. Troque `advisor-release-key.asc`, "Fingerprint publicado", SECURITY.md §10 e o site.
4. Publique uma versão nova e copie o `install.sh` e o `install.sh.asc` dela para a VPS. O
   `install.sh` antigo recusa as versões novas, e isso é o esperado.
5. Revogue a provisória com o certificado de revogação dela e tire do ar as versões de teste que ela
   assinou.
