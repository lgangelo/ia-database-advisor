// Verificação do agente Go (agent/) dentro do `pnpm verify`.
//
// Com Go no PATH: gofmt, go vet e go test (sem CGO, go.sum só leitura, sem baixar toolchain).
// Sem Go (máquina Windows de desenvolvimento, contêiner Node do vm-test.sh): avisa e sai com 0.
// Nesses casos os testes do agente rodam no passo próprio do vm-test.sh (contêiner golang de
// versão fixa) e no CI (actions/setup-go).
import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(import.meta.url), '..', '..');
const agentDir = join(root, 'agent');
const env = {
  ...process.env,
  CGO_ENABLED: '0',
  GOFLAGS: '-mod=readonly',
  // Não baixar outra versão do Go por conta própria: usa a instalada ou falha com mensagem clara.
  GOTOOLCHAIN: 'local',
};

const probe = spawnSync('go', ['version'], { env, encoding: 'utf8' });
if (probe.error || probe.status !== 0) {
  process.stderr.write(
    '[agent] Go não encontrado no PATH: verificação do agente PULADA. ' +
      'Ela roda no vm-test.sh (contêiner golang) e no CI.\n',
  );
  process.exit(0);
}
process.stdout.write(`[agent] ${probe.stdout.trim()}\n`);

function step(label, cmd, args) {
  process.stdout.write(`[agent] ${label}\n`);
  const r = spawnSync(cmd, args, { cwd: agentDir, env, stdio: 'inherit' });
  if (r.status !== 0) {
    process.stderr.write(`[agent] falhou: ${label}\n`);
    process.exit(r.status ?? 1);
  }
}

const fmt = spawnSync('gofmt', ['-l', '.'], { cwd: agentDir, env, encoding: 'utf8' });
if (fmt.status !== 0 || fmt.stdout.trim() !== '') {
  process.stderr.write(
    `[agent] gofmt: arquivos fora do padrão (rode gofmt -w):\n${fmt.stdout}${fmt.stderr ?? ''}\n`,
  );
  process.exit(1);
}
step('go vet ./...', 'go', ['vet', './...']);
step('go test ./...', 'go', ['test', '-count=1', './...']);
