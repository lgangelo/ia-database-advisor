# ADR-0006 — Assinatura de código do agente e dos instaladores (P-25, P-26)

**Status:** Linux decidido (D-16), com **chave provisória** em uso só para teste (D-21); Windows
**aguardando a escolha do certificado** (P-25). O pipeline (`scripts/signing/`) está pronto e testado
com chaves descartáveis. **Não existe certificado Authenticode**, e nada foi comprado.

**Decisão do responsável (2026-12-21):** o agente Windows roda **no Windows** (sem contorno
"Linux primeiro" para clientes de SQL Server). O pipeline fica pronto agora; a compra do
certificado, a escolha da CA e a validação da assinatura real ficam para depois (§7). Até lá,
nenhum artefato Windows (`.exe`, `install.ps1`) é publicado para clientes; os builds Windows só
saem em modo de desenvolvimento, para a VM (`ADVISOR_RELEASE=1` recusa o modo dev).

**Revisto em D-20 (2026-12-24):** a primeira versão pode sair **só para Linux**, sem esperar o
certificado, com a assinatura OpenPGP obrigatória (`ADVISOR_RELEASE_TARGETS=linux`, T-109). Nesse
modo o build não gera nada do Windows, e assinatura, layout e publicação recusam artefato Windows.

**Linux decidido (D-16, 2026-12-21):** OpenPGP, com um único guardião por enquanto (o
responsável). Chave mestra RSA 4096 só com Certify, offline em duas cópias criptografadas; o CI usa
só uma subchave de assinatura. O responsável gera a chave sozinho, pelo roteiro
[docs/signing/chave-openpgp.md](../signing/chave-openpgp.md).

**Chave provisória (D-21, 2026-12-24):** a chave em uso **não** segue esse arranjo. Foi gerada na VPS, em
contêiner sem rede, e serve só para teste. A definitiva, offline, é a P-34 e bloqueia o primeiro
cliente.

**Premissa (decisão do responsável):** assinatura é **obrigatória**. Binários e scripts não podem
ser bloqueados por antivírus/EDR nem marcados pelo Microsoft Defender ou pelo SmartScreen.

## Resumo da recomendação

| Plataforma | Recomendação | Custo anual estimado | Prazo até o 1.º release assinado |
| --- | --- | --- | --- |
| Windows (P-25) | Certificado **OV** (não EV) de uma CA pública, com a chave num **serviço de assinatura em nuvem da própria CA** (HSM dela, chamado pela API no CI) | US$ 300–1.000+ (cotação necessária; ver §2.3) | 1–3 semanas (validação da empresa) + semanas de reputação no SmartScreen |
| Linux (P-26) | **OpenPGP (GnuPG)**: `SHA256SUMS` assinado e chave pública fixada no `install.sh`, verificada com `gpgv`; a mesma chave assina `.rpm` e o repositório APT quando vierem (E09-21) | **zero** (nada a comprar) | 1 dia (gerar e guardar a chave) |

Alternativa Windows, se a empresa já usa Azure: certificado OV (DigiCert ou GlobalSign) com a chave
num **Azure Key Vault Premium** (HSM FIPS 140-2 nível 3) da própria empresa. O **Azure Artifact
Signing não serve**: não aceita organizações do Brasil (§2.1).

## 1. Contexto

- O agente (Go, `agent/`) é instalado pelo cliente em 2–3 cliques (D-03): `curl … | bash` com
  `install.sh` (roda como root para instalar; o serviço systemd roda com usuário de sistema, sem root)
  e `irm … | iex` com `install.ps1` (serviço Windows, conta virtual),
  além de pacotes `.deb`/`.rpm`/`.msi` para ambientes restritos (E09-21).
- Os clientes são empresas brasileiras de porte médio com antivírus e EDR rígidos. Um falso
  positivo ou um alerta do SmartScreen mata a adoção.
- Binários Go têm histórico conhecido de falso positivo no Windows. A FAQ oficial do Go diz que é
  comum e "quase sempre um falso positivo", e o projeto Go trata como problema do fabricante do
  antivírus.

## 2. Windows — Authenticode (P-25)

### 2.1 O que mudou e vale hoje (dez/2026)

1. **EV não dá mais reputação imediata no SmartScreen.** A Microsoft removeu esse comportamento em
   2024. A documentação atual diz que o EV "não contorna mais o SmartScreen" e que pagar o EV só por
   isso não se justifica. Arquivos EV e OV ganham reputação do mesmo jeito: por arquivo e por
   identidade de editor, com o tempo, volume e comportamento. Não há limite exato publicado;
   "pode levar várias semanas e centenas de instalações limpas".
2. **Trocar de certificado afeta a reputação do editor.** A Microsoft recomenda manter uma
   identidade de assinatura consistente. A renovação não transfere reputação de forma documentada.
3. **Chave privada só em hardware.** Desde junho de 2023 os requisitos do CA/Browser Forum exigem
   chave de assinatura de código em hardware certificado (FIPS 140-2 nível 2 ou Common Criteria
   EAL 4+): token USB, HSM próprio, HSM de nuvem (Azure Key Vault Premium/Managed HSM) ou o serviço
   em nuvem da CA. Arquivo `.pfx` em disco não é mais emitido.
4. **Validade máxima de 460 dias** para certificados emitidos a partir de 01/03/2026 (CSBR,
   ballot CSC-31). Na prática a CA vende "1 ano" e a renovação é anual, com nova validação.
5. **Azure Artifact Signing** (antigo Trusted Signing, GA em jan/2026): US$ 9,99/mês (Basic, 5.000
   assinaturas) ou US$ 99,99/mês (Premium); certificado de 3 dias renovado pelo serviço, com
   carimbo de tempo da Microsoft. **Organizações elegíveis: EUA, Canadá, União Europeia, Reino
   Unido, Austrália, Nova Zelândia, Japão, Coreia do Sul, Singapura, Suíça, Noruega e Israel.
   Brasil não está na lista** (pessoa física: só EUA e Canadá). A região Azure "Brazil South" existe
   para a conta, mas a validação de identidade pública exige a sede num desses países. Também não
   dá reputação instantânea.
6. A Microsoft Store/MSIX elimina o alerta, mas não serve para um serviço Windows instalado por
   script em Windows Server.

### 2.2 Opções comparadas

| Opção | Custo/ano (estimativa) | Empresa brasileira? | Validação | CI | SmartScreen / Defender |
| --- | --- | --- | --- | --- | --- |
| **A. OV + nuvem da CA** (recomendada) — ex.: DigiCert (Software Trust Manager/KeyLocker), SSL.com (eSigner), GlobalSign, Sectigo, Certum (SimplySign) | certificado OV ~US$ 300–500 + serviço de nuvem (DigiCert: a partir de ~US$ 1.000/ano com 500 assinaturas; SSL.com/Certum: por volume) | Sim (CA pública, validação OV internacional) | OV: existência legal, endereço, telefone verificável, documento do solicitante, ligação de confirmação | Sim, pela API/CLI da CA a partir do runner Linux; chave nunca sai do HSM | Igual ao EV hoje; reputação acumula por editor; mesma identidade todo ano |
| B. OV + **Azure Key Vault Premium** próprio | certificado OV (DigiCert/GlobalSign) + poucos US$/mês de chave HSM no Key Vault; algumas CAs cobram atestação (SSL.com: US$ 500) | Sim | OV + prova de que a chave foi gerada no HSM (atestação) | Sim (OIDC do GitHub → Azure, sem segredo de longa duração); exige operar o Key Vault | Igual à A |
| C. OV em **token USB** | o mais barato no certificado (~US$ 300–500) | Sim | OV | Ruim: exige runner próprio com o token plugado; uma pessoa vira ponto único | Igual à A |
| D. **EV** (qualquer custódia) | ~2× o OV | Sim | EV (mais rígida) | Como A/B/C | **Sem vantagem** no SmartScreen desde 2024; só necessário para drivers de kernel, que não temos |
| E. **Azure Artifact Signing** | US$ 120/ano | **Não** (Brasil fora da lista) | Microsoft, 1–30 dias úteis | Ótimo (GitHub Action oficial) | Igual à A |
| F. Sem assinatura | zero | — | — | — | **Inaceitável**: SmartScreen "editor desconhecido", Smart App Control bloqueia, EDR desconfia |

Os preços são de tabelas públicas e revendas consultadas em dez/2026, em dólar, sem impostos de
importação de serviço (IOF, eventual retenção). **Pedir cotação** antes de decidir; CAs mudam de
produto com frequência (a DigiCert, por exemplo, encerrou a venda do KeyLocker para clientes novos
e indica o sucessor).

### 2.3 Recomendação Windows

**Opção A: certificado OV, chave no HSM de nuvem da CA**, assinatura chamada pelo CI.

- OV porque o EV não compra mais nada de reputação e custa o dobro.
- Nuvem da CA porque atende à exigência de HSM sem operarmos hardware nem Key Vault, funciona a
  partir do runner Linux do CI e não depende de uma pessoa com um token.
- Escolher a CA pela **cotação e pelo suporte à validação de empresa brasileira** (aceitar Cartão
  CNPJ/contrato social como prova de existência e um telefone verificável). Exigir da CA: carimbo de
  tempo RFC 3161, API/CLI utilizável no Linux, e que a chave e a identidade (razão social) se
  mantenham na renovação.
- Se a empresa já usa Azure, a opção B é equivalente e pode sair mais barata no longo prazo.

O pipeline não amarra a CA: o assinador é um comando plugável (§4).

## 3. Linux — assinatura de binários, pacotes e `install.sh` (P-26)

### 3.1 Opções comparadas

| Critério | **OpenPGP (GnuPG)** (recomendada) | cosign / Sigstore | minisign |
| --- | --- | --- | --- |
| Verificador no servidor do cliente | `gpgv`: instalado por padrão no Debian/Ubuntu (prioridade *required*); no RHEL/Rocky vem com o `gnupg2`, normalmente presente (a confirmar numa instalação mínima do Rocky 10 na VM); se faltar, o instalador para e diz o pacote | binário `cosign` (não vem na distribuição; teria de ser baixado — o mesmo problema de confiança que queremos resolver) | binário `minisign` (fora da base do RHEL/Rocky) |
| `.rpm` | **nativo** (`rpmsign`, só OpenPGP; rpm 6 aceita várias assinaturas e Sequoia) | não assina `.rpm` | não assina `.rpm` |
| `.deb` / repositório APT | **nativo** (repositório assinado com OpenPGP é obrigatório; chave em `signed-by`, `apt-key` foi removido no Debian 13) | não | não |
| `install.sh` e binários | assinatura destacada do `SHA256SUMS` (`.asc`) | `cosign sign-blob --bundle` | `.minisig` |
| Chaves | par de chaves próprio; primária offline, subchave de assinatura no CI, rotação de subchave sem trocar o fingerprint fixado | *keyless*: certificado efêmero ligado à identidade OIDC do GitHub Actions, registrado no log público Rekor (sem chave para guardar) ou par de chaves/KMS | par Ed25519 (a versão atual gera SLH-DSA por padrão; Ed25519 exige `-G -E`) |
| Verificação offline | sim | sim com bundle e raiz confiável; depende da infraestrutura pública do Sigstore | sim |
| Custo | zero | zero | zero |

### 3.2 Recomendação Linux

**OpenPGP (GnuPG) como raiz de confiança única no Linux.**

- É o único que serve aos três destinos (binário/script, `.rpm` e repositório APT) com uma só chave,
  e o verificador já está nos servidores dos clientes. Isso preserva a instalação em 2–3 cliques.
- Esquema:
  - O CI gera `SHA256SUMS` de todos os artefatos (inclusive `.exe` e `install.ps1` já com
    Authenticode) e assina com `gpg --detach-sign` → `SHA256SUMS.asc`.
  - O `install.sh` traz a **chave pública e o fingerprint da chave primária embutidos** e, antes de
    instalar, roda `gpgv` com um keyring temporário (nunca o do sistema), exige `VALIDSIG` do
    fingerprint fixado e confere o SHA-256 de cada arquivo. Qualquer falha: **nada é instalado**.
  - `install.sh.asc` para quem baixa e confere o script antes de rodar
    (`gpg --verify install.sh.asc install.sh`, fingerprint publicado no site e na documentação).
  - `.rpm` com `rpmsign --addsign` e repositório APT com `InRelease` quando o E09-21 chegar (o
    pipeline hoje **recusa** pacotes em modo obrigatório, em vez de publicá-los sem assinatura).
- Chave: primária só para certificar, **offline** (duas cópias cifradas em lugares diferentes;
  guardião único por enquanto, D-16), sem validade; **subchave de assinatura** com validade de 2
  anos no segredo do CI, com senha própria. Trocar a subchave não muda o fingerprint fixado.
- Algoritmo: **RSA 4096**. O `gpgv` dos alvos também aceita Ed25519, mas a mesma chave vai
  assinar `.rpm` e o repositório APT (E09-21): `rpm` antigo e políticas FIPS podem recusar EdDSA,
  e RSA 4096 é aceito por todos. Chave v4, nunca v5 ou pós-quântica, porque o `gpgv` antigo dos
  clientes não as lê.
- Passo a passo (onde gerar, comandos, backup, restauração, rotação, vazamento, segundo guardião):
  [docs/signing/chave-openpgp.md](../signing/chave-openpgp.md).
- **cosign** fica como complemento opcional no futuro (proveniência *keyless* no GitHub para
  quem audita a cadeia de suprimentos), nunca como portão do instalador. **minisign** fica
  descartado: seria um segundo sistema de chaves que não cobre `.rpm`/APT.

## 4. Pipeline preparado (sem certificado de verdade)

Arquivos em `scripts/signing/`:

| Arquivo | Papel |
| --- | --- |
| `sign-release.sh <dist>` | assina e verifica uma versão; plugável por variável de ambiente |
| `verify-release.sh` | verificação do lado do `install.sh` (fonte única; embutida no instalador e usada pelo próprio `sign-release.sh` para conferir o resultado) |
| `verify-release.ps1` | verificação do lado do `install.ps1` (Authenticode + checksum), embutida da mesma forma |
| `artifact-check.mjs` | inspeção estrutural dos `.exe`/`.ps1`: Authenticode presente, recurso de versão, **empacotador proibido** |
| `signing.test.mjs` | testes (chave OpenPGP descartável gerada na hora; assinador Authenticode falso só de teste) |

Variáveis do build (nada de segredo no repositório):

| Variável | Uso |
| --- | --- |
| `ADVISOR_SIGNING_MODE` | `required` (padrão) ou `dev`. Em `required`, falta de configuração **falha antes de tocar nos arquivos** |
| `ADVISOR_RELEASE=1` | publicação de versão: recusa `dev` |
| `ADVISOR_AUTHENTICODE_SIGN_CMD` | comando do provedor que assina `.exe`/`.ps1` no lugar, com carimbo de tempo |
| `ADVISOR_AUTHENTICODE_VERIFY_CMD` | verificação completa (cadeia, carimbo, identidade) depois da assinatura |
| `ADVISOR_AUTHENTICODE_PUBLISHER` | *Subject* exato do certificado; vai fixado no `install.ps1` |
| `ADVISOR_GPG_KEY_FPR` | fingerprint da chave primária de release, o que vai fixado no `install.sh` (a primária só certifica e fica fora do CI; o `GNUPGHOME` do CI tem só a subchave) |
| `ADVISOR_GPG_SIGNING_SUBKEY` | opcional: fingerprint da subchave que assina; recusado se não for subchave de `ADVISOR_GPG_KEY_FPR` |
| `ADVISOR_REQUIRE_VERSION_INFO=1` | falha se o `.exe` não tiver VERSIONINFO (§5) |

Contrato com os instaladores (E09-19, E09-20, escritos em outra frente): o `sign-release.sh` troca
estas linhas, e falha em modo obrigatório se faltarem:

```bash
# install.sh
ADVISOR_RELEASE_SIGNING='required'  # @advisor-signing-mode@
ADVISOR_RELEASE_KEY_B64=''          # @advisor-release-key@
ADVISOR_RELEASE_FPR=''              # @advisor-release-fpr@
# @advisor-verify-release@          (vira a função advisor_verify_release)
advisor_verify_release "$ADVISOR_RELEASE_SIGNING" "$ADVISOR_RELEASE_KEY_B64" "$ADVISOR_RELEASE_FPR" "$dir" advisor-agent_linux_amd64
```

```powershell
# install.ps1
$AdvisorReleaseSigning = 'required'  # @advisor-signing-mode@
$AdvisorPublisher = ''               # @advisor-authenticode-publisher@
# @advisor-verify-release@           (vira a função Test-AdvisorRelease)
Test-AdvisorRelease -Mode $AdvisorReleaseSigning -Publisher $AdvisorPublisher -Directory $dir -Files @('advisor-agent_windows_amd64.exe')
```

- **Falha fechado**: instalador não processado (chave vazia) recusa instalar; assinatura ausente,
  inválida, de outra chave, checksum divergente ou arquivo fora da lista → nada é instalado. No
  Windows, `Get-AuthenticodeSignature` precisa dar `Valid`, o *Subject* tem de ser exatamente o
  editor fixado, o certificado precisa do EKU de assinatura de código (1.3.6.1.5.5.7.3.3) e a
  assinatura precisa de carimbo de tempo. Thumbprint e emissor podem ser fixados também
  (`ADVISOR_AUTHENTICODE_THUMBPRINT`, `ADVISOR_AUTHENTICODE_ISSUER`; vazios até o certificado existir).
- **Modo de desenvolvimento** explícito e visível: só existe se o **build** foi feito com
  `ADVISOR_SIGNING_MODE=dev` **e** a trava `ADVISOR_ALLOW_DEV_SIGNING=1` (sem ela, pedir dev é erro).
  O instalador gerado mostra uma faixa "MODO DE DESENVOLVIMENTO: a assinatura NÃO foi verificada",
  só instala com a mesma trava no ambiente e só baixa de `file://`, `localhost` ou `*.localhost`; o
  dist recebe `DEV-UNSIGNED.txt`, que o `build-release.sh layout` recusa sem `--dev`, e o checksum
  continua obrigatório. Um instalador de produção não pode ser trocado para dev por variável de
  ambiente: o ambiente só pode travar.
- A ordem do build é: verificação embutida nos instaladores → Authenticode (`.exe`, `install.ps1`)
  → checagem estrutural e verificação completa → `SHA256SUMS` → assinatura OpenPGP →
  autoverificação com o código do instalador.

## 5. Anti-falso-positivo para binários Go

| Medida | Estado |
| --- | --- |
| **Nada de UPX, empacotador ou ofuscador** (UPX, MPRESS, ASPack, garble…) | regra; `artifact-check.mjs` recusa seções de empacotador em qualquer modo |
| **Assinatura Authenticode com carimbo de tempo** em todo `.exe`, `.ps1` e `.msi` | pipeline pronto; falta o certificado (P-25) |
| **Recurso de versão (VERSIONINFO)** no `.exe`: CompanyName (razão social), ProductName, FileDescription, FileVersion, OriginalFilename, LegalCopyright | **pendente de aprovação de ferramenta**: o Go não gera `.syso` de recurso sozinho; proposta: `github.com/josephspurrier/goversioninfo` ou `github.com/tc-hib/go-winres`, só no build (não entram no binário como dependência). Hoje o pipeline avisa; com `ADVISOR_REQUIRE_VERSION_INFO=1` passa a falhar |
| **Build reprodutível**: Go fixo (1.27.5), `CGO_ENABLED=0`, `-trimpath`, `go.sum` só leitura, sem `-ldflags "-s -w"` (há relatos de mais detecções em binário Go sem símbolos; `build-release.sh` segue a regra) | o `vm-test.sh` compila duas vezes do zero e exige bytes idênticos (linux e windows) |
| **Envio prévio à Microsoft** (WDSI, "Submit a file for malware analysis", como *Software developer*) a cada versão nova, e acompanhamento até a determinação final | processo manual; exige conta Microsoft do responsável. A Microsoft não aceita lista de permissão prévia de desenvolvedores, e o prazo não é garantido |
| **Outros fabricantes**: enviar aos portais de falso positivo dos antivírus/EDR que os pilotos usam (perguntar no onboarding) | processo manual, por cliente piloto |
| **Clientes com Defender for Endpoint/EDR**: orientar exceção **por certificado (editor)**, não por hash, que muda a cada versão | documentar na página de instalação (E13) |
| **Comportamento**: o agente não se modifica, não baixa e executa outros binários, não grava executável em pasta temporária para rodar, não usa `-EncodedCommand`, não mexe no Defender, não abre porta, não injeta em processo, não varre a rede; o instalador usa caminhos padrão (Program Files/ProgramData, `/opt`), registra o serviço pelo mecanismo do sistema e escreve logs claros | regra para E09-19/E09-20 e coletores; revisar em code review |
| **`irm … | iex`** é padrão que alguns EDRs vigiam (AMSI inspeciona o conteúdo) | manter o caminho alternativo por `.msi` assinado (E09-21) |
| **VirusTotal só por hash** (sem enviar o binário) | consulta manual de uma pessoa em virustotal.com pelo SHA-256 do `SHA256SUMS`. Hash nunca visto retorna "não encontrado"; serve para **monitorar** se algum cliente/EDR enviou o arquivo, não como teste prévio. A API pública exige conta e **proíbe uso comercial**: não automatizar sem licença |

Nenhum binário é enviado a serviço externo por este pipeline.

## 6. O que o responsável precisa providenciar

**Escolhas**
1. Windows: confirmar a opção A (OV + nuvem da CA) ou B (OV + Azure Key Vault), e qual CA, após
   cotação.
2. Linux: ~~confirmar OpenPGP; definir os guardiões~~ **decidido (D-16)**. Falta gerar a
   chave definitiva pelo [roteiro](../signing/chave-openpgp.md) (P-34); a atual é provisória (D-21).
3. Aprovar (ou não) a ferramenta de build para VERSIONINFO (§5).
4. Quem faz o envio ao WDSI a cada versão (conta Microsoft).

**Para a validação OV (qualquer CA)**
- CNPJ ativo e **razão social exata** (é o nome que aparecerá como "Editor" no Windows; não pode
  mudar depois sem perder reputação).
- Prova de existência legal emitida recentemente: Cartão CNPJ (comprovante de inscrição) e/ou
  contrato social/última alteração.
- Endereço comercial e **telefone listado em diretório público** (a CA liga para confirmar).
- E-mail num domínio da empresa (depende de P-01).
- Documento com foto do solicitante e, se ele não for sócio, carta de autorização.
- Conta no portal da CA, compra (cartão corporativo, em dólar) e renovação anual com nova validação.

**Depois da compra** (a equipe técnica faz, com o acesso concedido):
- Segredos no CI (P-17): credencial da API de assinatura da CA (ou federação OIDC → Azure),
  `ADVISOR_AUTHENTICODE_PUBLISHER`; para o OpenPGP, os nomes e o passo de preparação do GnuPG
  estão no [roteiro, §5](../signing/chave-openpgp.md#5-configurar-no-github-e-no-repositório)
  (`ADVISOR_GPG_SUBKEY`, `ADVISOR_GPG_SUBKEY_PASSPHRASE`, `ADVISOR_GPG_KEY_FPR`).
- Job de release: pronto em `.github/workflows/release-agent.yml` (E09-16, T-112), só Linux por enquanto;
  o Windows entra quando houver o certificado.
- Publicar o fingerprint OpenPGP no site e na documentação.

## 7. O que falta validar

Adiado por decisão do responsável (2026-12-21) até a compra do certificado; a lista abaixo é o
roteiro dessa validação.

- **Na VM Linux** (`bash scripts/vm-test.sh`): o passo "assinatura" (build reprodutível do agente
  linux/windows e pipeline em modo dev nos binários reais) e o `pnpm verify` dentro do contêiner
  `node:26`, que roda os testes com `gpg`/`gpgv` da imagem. Conferir também se `gpgv` existe numa
  instalação mínima do Rocky 10.
- **Com o certificado real**: assinar um `.exe` e um `.ps1` pelo provedor escolhido; conferir
  `Get-AuthenticodeSignature` = `Valid` com carimbo; conferir o comportamento do SmartScreen e do
  Defender numa **VM Windows Server limpa** (ainda não temos) e o Smart App Control num Windows 11.
- Os testes atuais cobrem a lógica com assinador Authenticode **falso**; a criptografia real do
  Windows só é exercitada com o certificado.
- `install.sh`/`install.ps1` reais (E09-19/E09-20) adotaram os marcadores do §4 (DECISIONS T-48); o
  vm-test monta a árvore com `ADVISOR_SIGNING_MODE=dev ADVISOR_ALLOW_DEV_SIGNING=1` (e `layout --dev`) e confere que o instalador cru recusa instalar.

## Fontes (consultadas em 2026-12-20)

- Microsoft — opções de assinatura de código: https://learn.microsoft.com/windows/apps/package-and-deploy/code-signing-options
- Microsoft — reputação no SmartScreen: https://learn.microsoft.com/windows/apps/package-and-deploy/smartscreen-reputation
- Azure Artifact Signing — quickstart (países elegíveis, validação): https://learn.microsoft.com/azure/artifact-signing/quickstart
- Azure Artifact Signing — FAQ: https://learn.microsoft.com/azure/artifact-signing/faq
- Azure Artifact Signing — integrações (validade de 3 dias, carimbo, CI): https://learn.microsoft.com/azure/artifact-signing/how-to-signing-integrations
- Azure Artifact Signing — preços: https://azure.microsoft.com/pricing/details/artifact-signing/
- CA/Browser Forum — Code Signing Baseline Requirements: https://cabforum.org/working-groups/code-signing/requirements/
- DigiCert — validade de 459 dias: https://knowledge.digicert.com/alerts/code-signing-certificates-459-day-validity
- DigiCert — KeyLocker × Software Trust Manager: https://www.digicert.com/content/dam/digicert/pdfs/digicert-keylocker-to-stm-comparison.pdf
- GlobalSign — certificado de assinatura no Azure Key Vault: https://support.globalsign.com/code-signing/code-signing/code-signing-certificate-setup-azure-key-vault
- Sectigo — validação OV de assinatura de código: https://www.sectigo.com/knowledge-base/detail/OV-Code-Signing-Validation-for-Organizations-and-Individuals
- Microsoft Security Intelligence — envio de arquivo: https://www.microsoft.com/wdsi/filesubmission
- Microsoft Defender — FAQ do desenvolvedor: https://learn.microsoft.com/defender-xdr/developer-faq
- Go — FAQ (antivírus): https://go.dev/doc/faq#virus
- Sigstore — assinar e verificar blobs: https://docs.sigstore.dev/cosign/signing/signing_with_blobs/ e https://docs.sigstore.dev/cosign/verifying/verify/
- minisign: https://jedisct1.github.io/minisign/
- RPM 6.0 (rpmsign, Sequoia, várias assinaturas): https://rpm.org/releases/6.0.0
- Debian — SecureApt e repositórios de terceiros: https://wiki.debian.org/SecureApt e https://wiki.debian.org/DebianRepository/UseThirdParty
- VirusTotal — API pública × premium: https://docs.virustotal.com/reference/public-vs-premium-api
