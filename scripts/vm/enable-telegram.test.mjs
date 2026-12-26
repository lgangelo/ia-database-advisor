// enable-telegram.sh com curl e docker de mentira: o token nunca aparece na saída nem nos argumentos,
// e uma falha ao subir devolve o .env anterior.
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const root = resolve(fileURLToPath(import.meta.url), '..', '..', '..');
const enabled = process.platform !== 'win32' || process.env.ADVISOR_TEST_BASH === '1';
const TOKEN = `123456:${'a'.repeat(35)}`;
const BEFORE = 'JWT_SECRET=x\nTELEGRAM_BOT_USERNAME=antigo_bot';
const dirs = [];
afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));

function run({
  args = [],
  input = `${TOKEN}\n`,
  reply = '{"ok":true,"result":{"username":"novo_bot"}}',
  up = 0,
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'telegram-'));
  dirs.push(dir);
  const posix = dir.replaceAll('\\', '/');
  const env = join(dir, 'env');
  writeFileSync(env, BEFORE);
  writeFileSync(
    join(dir, 'curl'),
    `#!/bin/sh\necho "curl $*" >>"${posix}/args"\ncat >/dev/null\necho '${reply}'\n`,
  );
  writeFileSync(
    join(dir, 'docker'),
    `#!/bin/sh\necho "docker $*" >>"${posix}/args"\ncase "$*" in *" up "*) exit ${up};; esac\n`,
  );
  for (const f of ['curl', 'docker']) chmodSync(join(dir, f), 0o755);
  const sh = `PATH="$(cd "$1" && pwd):$PATH"; shift; exec bash "$@"`;
  const r = spawnSync(
    'bash',
    ['-c', sh, '-', posix, `${root.replaceAll('\\', '/')}/scripts/vm/enable-telegram.sh`, ...args],
    {
      input,
      encoding: 'utf8',
      env: { ...process.env, ADVISOR_ENV_FILE: `${posix}/env` },
    },
  );
  let calls = '';
  try {
    calls = readFileSync(join(dir, 'args'), 'utf8');
  } catch {
    // Nenhum comando chamado.
  }
  return { status: r.status, out: r.stdout + r.stderr, env: readFileSync(env, 'utf8'), calls };
}

describe.skipIf(!enabled)('enable-telegram.sh', () => {
  it('grava o bot e o token sem mostrar o token', () => {
    const r = run();
    expect(r.status, r.out).toBe(0);
    expect(r.env).toBe(
      `JWT_SECRET=x\nTELEGRAM_BOT_USERNAME=novo_bot\nTELEGRAM_BOT_TOKEN=${TOKEN}\n`,
    );
    expect(r.out).toContain('@novo_bot');
    expect(r.out + r.calls).not.toContain(TOKEN);
    expect(r.calls).toMatch(/up .*api worker/);
  });

  it('token recusado, malformado ou no comando: não muda nada', () => {
    for (const x of [
      run({ reply: '{"ok":false}' }),
      run({ input: 'abc\n' }),
      run({ args: [TOKEN] }),
    ]) {
      expect(x.status).toBe(1);
      expect(x.env).toBe(BEFORE);
      expect(x.calls).not.toContain('docker');
      expect(x.out).not.toContain(TOKEN);
    }
  });

  it('serviço que não sobe: volta o .env anterior', () => {
    const r = run({ up: 1 });
    expect(r.status).toBe(1);
    expect(r.env).toBe(BEFORE);
  });

  it('--off apaga o token', () => {
    const r = run({ args: ['--off'], input: '' });
    expect(r.status, r.out).toBe(0);
    expect(r.env).toBe('JWT_SECRET=x\n');
  });
});
