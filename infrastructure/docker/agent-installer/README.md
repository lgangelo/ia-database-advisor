# Instaladores servidos pela API (D-15)

Diretório montado **só leitura** em `/srv/agent-installer` no contêiner da api (compose dev e
staging; troque com `AGENT_INSTALLER_HOST_DIR`). A API serve daqui `GET /agent/install.sh`,
`/agent/install.ps1` e `/agent/install.sh.asc`, byte a byte.

Fica vazio no repositório. Os arquivos vêm de `build-release.sh layout` de uma release
**assinada** (`docs/RELEASE_AGENT.md`) e nunca são versionados. O usuário `node` do contêiner
precisa ler: `chmod a+rX` no diretório e `a+r` nos arquivos.
