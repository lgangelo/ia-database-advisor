// Etapas reaproveitadas do vm-test.sh: só pula o que já passou com exatamente as mesmas entradas.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const vmTest = readFileSync(join(root, 'scripts', 'vm-test.sh'), 'utf8');
// No Windows, o bash do PATH pode ser o do WSL: usa o do Git (VM_TEST_BASH indica outro lugar).
const gitBash = process.env.VM_TEST_BASH ?? 'C:/Program Files/Git/bin/bash.exe';
const bash = process.platform === 'win32' ? gitBash : 'bash';
const hasBash = process.platform !== 'win32' || existsSync(gitBash);

const SCENARIO = `
set -uo pipefail
. "$LIB"
cd "$WORK" && git init -q . && git config user.email t@example.com && git config user.name t
git config commit.gpgsign false; git config core.autocrlf false
commit() { git add -A && git commit -q -m x; }
mkdir -p agent apps && echo 1 >agent/a.go && echo 1 >agent/LEIA.md && echo 1 >apps/b.ts && commit
etapa() { echo um; }
GO_IMAGE=go:1
k() { tc_key etapa agent; }
check() { if [[ "$2" == "$3" ]]; then echo "ok $1"; else echo "ERRO $1"; fi; }
hit() { if tc_passed etapa "$(k)" >/dev/null; then echo sim; else echo nao; fi; }

check "sem registro, roda" "$(hit)" nao
tc_record etapa "$(k)" 0;                         check "passou, reaproveita" "$(hit)" sim
echo 2 >apps/b.ts; commit;                        check "mudança fora das entradas" "$(hit)" sim
echo 2 >agent/LEIA.md; commit;                    check "documentação não conta" "$(hit)" sim
echo 2 >agent/a.go;                               check "só o commitado conta" "$(hit)" sim
commit;                                           check "entrada mudou, roda" "$(hit)" nao
tc_record etapa "$(k)" 0; GO_IMAGE=go:2;          check "imagem mudou, roda" "$(hit)" nao
tc_record etapa "$(k)" 0; etapa() { echo dois; }; check "código da etapa mudou, roda" "$(hit)" nao
tc_record etapa "$(k)" 0; TC_ENABLED=0;           check "--all roda" "$(hit)" nao
TC_ENABLED=1;                                     check "registro continua valendo" "$(hit)" sim
tc_record etapa "$(k)" 1;                         check "falha invalida o registro" "$(hit)" nao
echo "$(k) abc $(( $(date +%s) - 8 * 86400 ))" >"$TC_DIR/etapa"; check "registro de 8 dias, roda" "$(hit)" nao
echo lixo >"$TC_DIR/etapa";                       check "registro corrompido, roda" "$(hit)" nao
if tc_key etapa nao-existe >/dev/null; then r=0; else r=1; fi; check "caminho inexistente não gera chave" "$r" 1
if tc_key funcao_inexistente agent >/dev/null; then r=0; else r=1; fi; check "função inexistente não gera chave" "$r" 1
tc_record etapa "" 0; if tc_passed etapa ""; then r=0; else r=1; fi; check "chave vazia nunca vale" "$r" 1
a="$(tc_key etapa .)"; echo 3 >agent/LEIA.md; commit
if [[ "$a" != "$(tc_key etapa .)" ]]; then r=1; else r=0; fi; check "repositório inteiro inclui documentação" "$r" 1

# CI do GitHub (curl simulado): só vale verde, neste commit.
git remote add origin https://github.com/dono/repo.git; sha="$(git rev-parse HEAD)"; TC_CI_POLL_SEC=0
curl() { [[ "$*" == *"/repos/dono/repo/actions/workflows/ci.yml/runs?head_sha=$sha&branch=main"* ]] && echo "$RESP"; }
ci() { if tc_ci_passed; then echo sim; else echo nao; fi; }
run() { printf '{"total_count": 1, "head_sha": "%s", "conclusion": %s}' "$1" "$2"; }
RESP="$(run "$sha" '"success"')";  check "CI verde" "$(ci)" sim
TC_ENABLED=0;                      check "CI verde com --all" "$(ci)" nao
TC_ENABLED=1
RESP="$(run "$sha" '"failure"')";  check "CI vermelho" "$(ci)" nao
RESP="$(run "$sha" null)";         check "CI que não termina" "$(ci)" nao
RESP="$(run abc '"success"')";     check "CI de outro commit" "$(ci)" nao
RESP='{"total_count": 0}';         check "commit sem CI" "$(ci)" nao
curl() { return 22; };             check "sem rede" "$(ci)" nao
git remote set-url origin https://exemplo.test/dono/repo.git; check "remoto fora do GitHub" "$(ci)" nao
`;

describe('vm-test: etapas já aprovadas', () => {
  it.skipIf(!hasBash)(
    'reaproveita só com as mesmas entradas',
    () => {
      const work = mkdtempSync(join(tmpdir(), 'advisor-tc-'));
      const state = mkdtempSync(join(tmpdir(), 'advisor-tcs-'));
      const posix = (p) => p.replaceAll('\\', '/');
      try {
        const r = spawnSync(bash, ['-s'], {
          input: SCENARIO,
          encoding: 'utf8',
          env: {
            ...process.env,
            LIB: posix(join(root, 'scripts', 'vm', 'test-cache.sh')),
            WORK: posix(work),
            VM_TEST_STATE: posix(state),
          },
        });
        expect(r.stdout, r.stderr).not.toContain('ERRO');
        expect(r.stdout.match(/^ok /gm), r.stderr).toHaveLength(25);
      } finally {
        rmSync(work, { recursive: true, force: true });
        rmSync(state, { recursive: true, force: true });
      }
    },
    60_000,
  );

  it('os caminhos de entrada existem no repositório', () => {
    const paths = [...vmTest.matchAll(/^IN_\w+=\(([^)]*)\)$/gm)].flatMap((m) => m[1].split(' '));
    expect(paths.length).toBeGreaterThan(8);
    for (const p of paths) expect(existsSync(join(root, p)), p).toBe(true);
  });

  it('só o que o CI roda de verdade pode ser pulado pelo CI', () => {
    const viaCi = [...vmTest.matchAll(/^ci_once ".*" (\w+) /gm)].map((m) => m[1]).sort();
    expect(viaCi).toEqual([
      'agent_go_tests',
      'integration_tests',
      'redis_integration_tests',
      'signing_pipeline',
      'unit_tests',
    ]);
    const ci = readFileSync(join(root, '.github', 'workflows', 'ci.yml'), 'utf8');
    for (const cmd of [
      'pnpm verify',
      'go vet -tags e2e ./e2e/',
      'go test -run=NONE -fuzz=FuzzClean -fuzztime=30s ./internal/sqltext',
      'check-release-build.sh build',
      'check-release-build.sh pipeline',
      'pnpm test:integration',
      'test:integration --filter @advisor/notifications --filter @advisor/worker',
    ])
      expect(ci).toContain(cmd);
    expect(ci).not.toContain('continue-on-error');
  });

  it('deploy e fluxos ponta a ponta nunca são reaproveitados', () => {
    const once = [...vmTest.matchAll(/^ *step_once ".*" (\w+) /gm)].map((m) => m[1]).sort();
    expect(once).toEqual([
      'postgresql_blocking',
      'postgresql_collector',
      'postgresql_setup',
      'sqlserver_collector',
    ]);
    const always = [
      'compose_up',
      'migrations',
      'app_flow',
      'agent_flow',
      'agent_go_e2e',
      'agent_install_app_command',
      'staging_images',
    ];
    for (const fn of always) expect(vmTest).toMatch(new RegExp(`^step ".*" ${fn}$`, 'm'));
  });
});

describe('limite de tentativas entre rodadas do vm-test', () => {
  it.skipIf(!hasBash)('zera só os contadores do teste, nunca os de um visitante', () => {
    const fn = /^test_rate_keys\(\) \{[\s\S]*?^\}/m.exec(vmTest)?.[0];
    const mine = ['adv:rl:orgs-create:172.18.0.1', 'adv:rl:agents-create:127.0.0.1'];
    const others = [
      'adv:rl:orgs-create:172.32.0.1',
      'adv:rl:orgs-create:203.0.113.7',
      'adv:rl:auth-login:172.18.0.1',
      'bull:notifications.email:1',
      'x adv:rl:orgs-create:10.0.0.1',
    ];
    const out = spawnSync(bash, ['-c', `set -euo pipefail\n${fn}\ntest_rate_keys`], {
      input: [...mine, ...others].join('\n') + '\n',
      encoding: 'utf8',
    });
    expect(out.status).toBe(0);
    expect(out.stdout.trim().split('\n')).toEqual(mine);
  });
});
