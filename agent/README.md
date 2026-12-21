# advisor-agent — agente local (Go)

Agente instalado no ambiente do cliente. Coleta métricas dos bancos com usuário somente
leitura e envia à plataforma **só por HTTPS de saída** (porta 443). Não abre porta nenhuma.

Estado atual: base do agente (E09-07, E09-08, E09-09) e guarda de licenciamento (E09-24).
**Ainda não há coletores** (E09-10 em diante), enrollment (E09-02) nem assinatura HMAC no
agente (E09-03): o agente sobe, mantém o buffer e drena o que estiver nele.

## Estrutura

| Caminho                          | O que faz                                                                                 |
| -------------------------------- | ----------------------------------------------------------------------------------------- |
| `cmd/advisor-agent`              | binário: flags `-config`, `-check-config`, `-version`; para em SIGINT/SIGTERM             |
| `internal/config`                | arquivo JSON + variáveis `ADVISOR_AGENT_*`, validação com mensagens em pt-BR              |
| `internal/logging`               | log JSON (`log/slog`) com mascaramento de segredos                                        |
| `internal/scheduler`             | tarefas periódicas com jitter, sem sobreposição, parada ordenada                          |
| `internal/buffer`                | buffer persistente em SQLite Go puro (`modernc.org/sqlite`, sem CGO)                      |
| `internal/transport`             | cliente HTTPS, classificação de respostas, backoff, circuit breaker, ponto de assinatura  |
| `internal/payload`               | interface `Envelope` (formato do lote isolado), UUIDv7, lote de telemetria do contrato v1 |
| `internal/licensing`             | guarda de licenciamento (D-02)                                                            |
| `internal/app`                   | montagem e ciclo de vida                                                                  |
| `scripts/licensing/denylist.txt` | objetos de recursos pagos proibidos nos scripts                                           |
| `configs/agent.example.json`     | exemplo de configuração                                                                   |

## Configuração

Arquivo padrão: `/etc/advisor-agent/agent.json` (Linux) ou `%ProgramData%\AdvisorAgent\agent.json`
(Windows). Arquivo ausente vale o padrão + ambiente. Campos desconhecidos são recusados.

| Campo                       | Padrão                   | Limites                                  |
| --------------------------- | ------------------------ | ---------------------------------------- |
| `platformUrl`               | —                        | obrigatório; HTTPS (HTTP só `localhost`) |
| `dataDir`                   | `/var/lib/advisor-agent` | caminho absoluto; criado com 0700        |
| `logLevel`                  | `info`                   | debug, info, warn, error                 |
| `shutdownTimeout`           | `15s`                    | 1s – 5m                                  |
| `buffer.maxBytes`           | 512 MiB                  | 16 MiB – 4 GiB                           |
| `buffer.maxAge`             | `72h`                    | 24h – 30 dias                            |
| `transport.requestTimeout`  | `30s`                    | 1s – 2m                                  |
| `transport.flushInterval`   | `5s`                     | 1s – 10m                                 |
| `transport.backoffBase`     | `1s`                     | ≥ 100ms e ≤ `backoffMax`                 |
| `transport.backoffMax`      | `5m`                     | ≤ 1h                                     |
| `transport.breakerFailures` | 5                        | 1 – 100                                  |
| `transport.breakerCooldown` | `30s`                    | 1s – 1h                                  |
| `scheduler.jitter`          | 0,1 (±10 %)              | 0 – 0,5                                  |

Variáveis: `ADVISOR_AGENT_PLATFORM_URL`, `ADVISOR_AGENT_DATA_DIR`, `ADVISOR_AGENT_LOG_LEVEL`,
`ADVISOR_AGENT_BUFFER_MAX_BYTES`, `ADVISOR_AGENT_BUFFER_MAX_AGE`, `ADVISOR_AGENT_SHUTDOWN_TIMEOUT`.

A credencial do agente e as senhas dos bancos **não** ficam neste arquivo (E09-02, E09-22).

## Comportamento

- **Buffer**: todo lote passa pelo SQLite antes de sair. Ao passar de `maxBytes`, os lotes mais
  antigos são descartados primeiro; lotes mais velhos que `maxAge` também. Cada descarte é contado
  por motivo (`capacity`, `age`, `rejected`) para o heartbeat (`buffer.droppedBatches`).
- **Envio**: do mais antigo para o mais novo. `2xx`/`409` → entregue; `400`/`413`/`422` →
  recusado e descartado; `401`/`403` → envios pausados, dados mantidos; rede, `3xx`, `404`, `429`,
  `5xx` → nova tentativa com backoff exponencial e jitter (respeita `Retry-After`). Depois de
  `breakerFailures` falhas seguidas o circuito abre por `breakerCooldown` (dobra a cada nova falha,
  até 20×). Redirecionamentos não são seguidos. Proxy pelo `HTTPS_PROXY` do ambiente.
- **Parada**: SIGINT/SIGTERM param o agendamento; o que está em andamento tem até
  `shutdownTimeout`; um envio interrompido continua no buffer e sai na próxima execução.

## Testes

Não há Go nas máquinas Windows de desenvolvimento. Os testes rodam:

- no `bash scripts/vm-test.sh` (passo "agente Go", contêiner `golang:1.27.5-bookworm`);
- no CI (`actions/setup-go` + `pnpm verify`);
- em qualquer máquina com Go 1.27: `pnpm agent:test` (sem Go, o passo avisa e é pulado).

```bash
cd agent
CGO_ENABLED=0 go test ./...
```
