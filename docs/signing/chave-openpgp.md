# Roteiro: gerar e guardar a chave OpenPGP de release (P-26, D-16)

Para o **responsável**, que gera a chave sozinho, na máquina dele. Ninguém da equipe e nenhuma
sessão de IA gera, vê ou guarda a chave mestra. Decisão: [D-16](../DECISIONS.md); desenho:
[ADR-0006 §3](../adr/0006-assinatura-de-codigo-do-agente.md); pipeline:
`scripts/signing/sign-release.sh`.

**Arranjo do D-16:**

- **Chave mestra.** Só com a capacidade *Certify*. Fica **offline**, em duas cópias criptografadas
  guardadas em lugares diferentes.
- **Fingerprint da mestra.** É o que fica fixado no `install.sh` e publicado no site.
- **Subchave de assinatura.** Validade de 2 anos. É a única coisa que vai para o CI.
- **Rotação.** Trocar ou revogar a subchave **não muda** o fingerprint fixado.

Os comandos foram conferidos com GnuPG 2.4 numa simulação com chave descartável, incluindo o fluxo
completo do `sign-release.sh` com a subchave (teste "chave do D-16" em
`scripts/signing/signing.test.mjs`). Tempo total: cerca de 2 horas, quase tudo com backup e teste
de restauração.

---

## 0. Antes de começar

**Material:**
- 3 pendrives:
  - um para o sistema live, com 8 GB ou mais;
  - dois para os backups (A e B), de qualquer tamanho;
  - de preferência novos ou recém-formatados.
- Papel e caneta, e um envelope lacrável para cada local de guarda.
- **Três senhas fortes e diferentes**, por exemplo 6 palavras aleatórias (diceware):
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
2. Dê boot por ele. Na tela de boas-vindas, em configurações adicionais, **desative toda a rede**
   (modo offline). Não configure armazenamento persistente.
3. Abra um Terminal. Tudo a seguir roda nele.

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

```bash
gpg --quick-gen-key "AI Database Advisor - release <release@DOMINIO>" rsa4096 cert never
```

- A janela do pinentry pede a **senha da chave**. Digite duas vezes.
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
gpg --quick-add-key "$FPR" rsa4096 sign 2y
SUB="$(gpg --with-colons --list-keys "$FPR" | awk -F: '$1=="fpr"{f=$10} END{print f}')"
echo "$SUB"                       # fingerprint da subchave (a última da lista)
gpg --list-keys --keyid-format long "$FPR"
#  pub rsa4096 ... [C]
#  sub rsa4096 ... [S] [expires: <daqui a 2 anos>]
```

Anote a **data de expiração**. A rotação (§6) começa **um mês antes** dela.

---

## 3. Backup em dois pendrives criptografados

**Use LUKS2**, criptografia nativa do Linux:
- o Tails cria e abre volumes LUKS;
- a chave mestra só deve ser aberta num ambiente Linux offline, nunca no Windows.

O VeraCrypt também serve, mas o Tails só *abre* volumes VeraCrypt, não cria. Se escolher VeraCrypt,
crie o volume em outro lugar confiável.

**No Tails:** abra **Discos** e escolha o pendrive A. Formate com "Criptografado, compatível com
sistemas Linux (LUKS + Ext4)", nome `ADVISOR-A`, usando a **senha dos pendrives**. Repita para o B.

**Na VM Rocky** (pendrive em `/dev/sdX`; confira com `lsblk` antes, porque o comando apaga o
pendrive):

```bash
sudo cryptsetup luksFormat --type luks2 /dev/sdX
sudo cryptsetup open /dev/sdX advisor-a
sudo mkfs.ext4 -L ADVISOR-A /dev/mapper/advisor-a
sudo mount /dev/mapper/advisor-a /mnt && sudo chown "$USER" /mnt
```

**Exporte para uma pasta e copie a mesma pasta nos dois pendrives:**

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
GNUPGHOME="$T" gpg --list-secret-keys
#  sec#  rsa4096 ... [C]     <- o "#" quer dizer: segredo da mestra AUSENTE (é o que queremos)
#  ssb   rsa4096 ... [S]
GNUPGHOME="$T" gpgconf --kill gpg-agent; rm -rf "$T"
```

Leve `ci-subchave.asc` e `chave-publica.asc` para fora do Tails num **quarto pendrive comum**, só de
transporte. Cadastre a subchave como segredo do CI (§5). Depois **apague `ci-subchave.asc` do
pendrive de transporte**. O original da subchave continua dentro do `mestra-secreta.asc` dos
backups.

Desligue o Tails. A pasta do GnuPG na RAM desaparece.

---

## 5. Configurar no repositório e no CI

**Repositório** (por PR, feito pelo responsável ou por alguém da equipe com o arquivo público):

- Publique `chave-publica.asc` em `docs/signing/advisor-release-key.asc`.
- Publique o fingerprint na seção "Fingerprint publicado" abaixo e em [SECURITY.md](../SECURITY.md)
  §10.
- Publique o fingerprint também no site, que é um servidor **diferente** do de downloads
  (requisito 2 de P-31, D-15).

**CI.** No GitHub do repositório, crie o *Environment* `release` com aprovação obrigatória do
responsável e com estes valores:

| Nome | Tipo | Conteúdo |
| --- | --- | --- |
| `ADVISOR_GPG_SUBKEY` | segredo | conteúdo de `ci-subchave.asc` |
| `ADVISOR_GPG_SUBKEY_PASSPHRASE` | segredo | senha da subchave do CI |
| `ADVISOR_GPG_KEY_FPR` | variável | fingerprint da **mestra** (40 hex) |
| `ADVISOR_GPG_SIGNING_SUBKEY` | variável (opcional) | fingerprint da subchave (fixa qual assina; o `sign-release.sh` recusa se ela não for da mestra) |

O job de release (E09-16, **ainda não existe**) prepara o GnuPG antes do `sign-release.sh`. Não
é preciso configurar a chave pública à parte: o `sign-release.sh` a exporta do GnuPG do CI e a
embute no `install.sh` junto com o fingerprint (marcadores `@advisor-release-key@` e
`@advisor-release-fpr@`). Esboço do passo de preparação:

```bash
export GNUPGHOME="$RUNNER_TEMP/gnupg"; mkdir -m 700 "$GNUPGHOME"
printf '%s' "$ADVISOR_GPG_SUBKEY_PASSPHRASE" > "$GNUPGHOME/senha"
printf 'pinentry-mode loopback\npassphrase-file %s\n' "$GNUPGHOME/senha" > "$GNUPGHOME/gpg.conf"
printf '%s\n' "$ADVISOR_GPG_SUBKEY" | gpg --batch --import
# confere que a chave importada é a fixada (falha se não for)
gpg --batch --with-colons --list-keys "$ADVISOR_GPG_KEY_FPR" | grep -q "^fpr:::::::::$ADVISOR_GPG_KEY_FPR:"
```

### Trocar o modo dev pelo modo required

Hoje a VM de testes monta a árvore com `ADVISOR_SIGNING_MODE=dev ADVISOR_ALLOW_DEV_SIGNING=1`:
- não assina;
- gera a faixa "MODO DE DESENVOLVIMENTO" e o `DEV-UNSIGNED.txt`.

No job de release:
- **não** defina `ADVISOR_SIGNING_MODE`, porque o padrão já é `required`;
- **não** defina `ADVISOR_ALLOW_DEV_SIGNING`;
- defina **`ADVISOR_RELEASE=1`**, que recusa o modo dev mesmo que alguém o configure por engano.

```bash
ADVISOR_RELEASE=1 bash scripts/signing/sign-release.sh <dist>
```

A VM de testes continua em dev, que é o lugar dele.

**Atenção, Windows:** enquanto o certificado Authenticode (P-25) não existir, um release em modo
required **com** `.exe`/`.ps1` falha de propósito (`ADVISOR_AUTHENTICODE_SIGN_CMD ausente`). Para
validar a parte Linux antes disso, rode o `sign-release.sh` num diretório só com os artefatos
Linux (binário e `install.sh`) e depois rode o `install.sh` gerado.

### Fingerprint publicado

Aguardando a geração da chave pelo responsável.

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
