# Spike Oracle (E09-11): driver Go e contêiner de teste

Data: 2026-12-21. Decisões: T-103 (driver) e T-104 (contêiner de teste) em [DECISIONS.md](../DECISIONS.md).

## 1. Driver: `go-ora` × `godror`

| Critério | `github.com/sijms/go-ora/v2` (v2.9.0) | `github.com/godror/godror` (v0.54.0) |
|---|---|---|
| CGO | **não**: Go puro, implementa o protocolo TNS/TTC | **sim**: 13 arquivos com `import "C"` (ODPI-C) |
| Build do agente (`CGO_ENABLED=0`, Linux e Windows) | compila nos dois (testado) | **não compila**: `undefined: VersionInfo` com `CGO_ENABLED=0` (testado) |
| Dependência em tempo de execução | nenhuma | **Oracle Instant Client** instalado no servidor do agente (biblioteca proprietária, licença própria da Oracle, distribuição separada) |
| Dependências Go de terceiros | nenhuma (só pacotes do próprio módulo) | protobuf, logfmt, easyproto, knownpb |
| Licença | MIT | Apache-2.0 / UPL (o driver; o Instant Client é da Oracle) |
| Versões do Oracle | 10g a 23ai/26ai (protocolo negociado) | as que o Instant Client suportar |
| Rede | TCP e TCPS (TLS), criptografia nativa (Native Network Encryption) e checksum | tudo o que o Instant Client oferece (wallet, Kerberos, LDAP) |
| Distribuição do agente | binário único, como hoje | binário + Instant Client por plataforma; instalador mais complexo |

**Resultado:** o `godror` sai, porque exige cgo e o Instant Client, o que quebra o binário único com `CGO_ENABLED=0` (T-60 e T-68 seguem a mesma regra) e põe uma biblioteca proprietária no servidor do cliente. Fica o **`go-ora` v2**.

Limitações aceitas do `go-ora`:
- não lê `sqlnet.ora` nem wallet como o cliente oficial; TLS por parâmetro da URL;
- Kerberos e autenticação do sistema operacional ficam fora do piloto: só usuário e senha.

O agente usa o `go-ora` por `database/sql`, só com `SELECT`, e liga o trace do driver nunca: ele gravaria pacotes, e a senha poderia aparecer.

## 2. Contêiner de teste

Conferido pelo protocolo do registry, de forma anônima, em 2026-12-21:

- **`container-registry.oracle.com/database/free`** (oficial da Oracle):
  - token anônimo concedido para `repository:database/free:pull`; o manifesto de `23.26.4.0-amd64` respondeu 200, **sem login e sem aceite de termos em clique**;
  - rótulos da imagem: "Oracle AI Database 26ai Free", vendor Oracle Corporation, base `oraclelinux:9`, porta 1521, SID `FREE`, senha na variável `ORACLE_PWD`;
  - cerca de 2,1 GB comprimidos; há uma tag `-lite`, menor.
- **`container-registry.oracle.com/database/enterprise`** (19c): token anônimo **recusado (401)**. Exige login e aceite de licença, por isso **não é usado**. **Não há imagem gratuita do 19c.**
- **`gvenzl/oracle-xe:21`** (Docker Hub, comunitária e muito usada): tem o XE 21c (PDB `XEPDB1`, variável `ORACLE_PASSWORD`). O próprio repositório recomenda migrar para `gvenzl/oracle-free` e diz que a manutenção é temporária. **Não é usada por enquanto.**

**Licença.** A Oracle Database Free é distribuída pela Oracle sob os **Oracle Free Use Terms and Conditions** (uso gratuito, inclusive para desenvolvimento e testes). Limites da edição Free: 2 threads de CPU, 2 GB de RAM e 12 GB de dados de usuário. Isso vem do conhecimento da equipe: as páginas da Oracle (OCR e oracle.com) não abriram pela ferramenta de busca nesta data. **O responsável deve conferir a licença na página da imagem antes de usar fora do vm-test.** O pull em si não pede aceite.

**Memória.** A VM tem 3,6 GB. O vm-test sobe um contêiner de banco de cada vez: para a stack do compose e o SQL Server antes do Oracle, e para o Oracle no fim. Sem a imagem, ou se ela não subir, o passo termina em SKIP explicado.

**Cobertura de versões (D-17):**
- **26ai:** testes de integração contra o contêiner Free.
- **19c e 21c:** testes com respostas gravadas, a partir das colunas documentadas das views. Os scripts só usam views e colunas presentes desde o 19c, com `-- versao_minima: 19`.
- **Validação real em 19c:** depende de um ambiente do cliente ou do responsável.
