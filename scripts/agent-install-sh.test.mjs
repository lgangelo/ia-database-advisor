// Verificações do instalador Linux (E09-19) e do build-release.sh. O teste de verdade (instalar num
// contêiner Rocky Linux, enroll e agente online) roda no scripts/vm-test.sh.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = resolve(fileURLToPath(import.meta.url), '..', '..');
const sh = readFileSync(join(root, 'agent', 'installer', 'install.sh'), 'utf8');
const buildScript = join(root, 'agent', 'installer', 'build-release.sh');
const build = readFileSync(buildScript, 'utf8');

describe('agent/installer/install.sh', () => {
  it('aceita os parâmetros do comando gerado no app (--token, --url)', () => {
    expect(sh).toMatch(/--token\)/);
    expect(sh).toMatch(/--url\)/);
    expect(sh).toContain('set -euo pipefail');
  });

  it('verificação de assinatura pelo contrato do ADR-0006 (falha fechado)', () => {
    expect(sh).toMatch(/^ADVISOR_RELEASE_SIGNING='required' +# @advisor-signing-mode@$/m);
    expect(sh).toMatch(/^ADVISOR_RELEASE_KEY_B64='' +# @advisor-release-key@$/m);
    expect(sh).toMatch(/^ADVISOR_RELEASE_FPR='' +# @advisor-release-fpr@$/m);
    expect(sh).toMatch(/^# @advisor-verify-release@$/m);
    expect(sh).toContain(
      'advisor_verify_release "$ADVISOR_RELEASE_SIGNING" "$ADVISOR_RELEASE_KEY_B64" "$ADVISOR_RELEASE_FPR" "$tmp" "$name"',
    );
    expect(sh).toContain('declare -F advisor_verify_release');
    // P-31, requisito 3: RELEASE no checksum assinado e versão mínima gravada pelo build.
    expect(sh).toMatch(/^ADVISOR_RELEASE_VERSION='__ADVISOR_RELEASE_VERSION__'$/m);
    expect(sh).toContain('"$tmp" "$name" RELEASE ||');
    expect(sh).toContain(
      'advisor_verify_min_version "$tmp" "$ADVISOR_RELEASE_VERSION" "$version" ||',
    );
    expect(sh).toContain('SHA256SUMS.asc');
    // Nada de desligar a verificação por opção ou ambiente.
    expect(sh).not.toMatch(/--signature-verifier|--require-signature|--insecure/);
  });

  it('roda como usuário de sistema, com systemd endurecido', () => {
    expect(sh).toContain('useradd --system');
    expect(sh).toContain('User=$SVC_USER');
    expect(sh).toContain('NoNewPrivileges=yes');
    expect(sh).toContain('ProtectSystem=strict');
    expect(sh).toContain('ReadWritePaths=$DATA');
    expect(sh).toContain('RestartPreventExitStatus=2 3');
    for (const directive of [
      'ProtectProc=invisible',
      'SystemCallFilter=@system-service',
      'RestrictNamespaces=yes',
      'ProtectClock=yes',
      'ProtectHostname=yes',
    ]) {
      expect(sh.split('\n')).toContain(directive);
    }
  });

  it('sem systemd ativo: recusa antes de baixar, criar usuário ou gastar o token, salvo com --no-start', () => {
    const check = sh.indexOf('if ! have_systemd; then');
    expect(check).toBeGreaterThan(sh.indexOf('if [[ $uninstall -eq 1 ]]; then'));
    for (const later of ['curl ', 'useradd --system', '" enroll -config']) {
      expect(sh.indexOf(later, check), later).toBeGreaterThan(check);
    }
    const block = sh.slice(check, sh.indexOf('\nfi\n', check));
    expect(block).toContain('[[ $no_start -eq 1 ]] ||');
    expect(block).toContain('die "systemd não está ativo nesta máquina');
    // Com --no-start, a unit é gravada mesmo sem /etc/systemd/system (contêiner).
    expect(sh).toContain('install -d -m 0755 -o root -g root "$(dirname "$UNIT")"');
    // --uninstall remove a unit mesmo sem systemd ativo.
    expect(sh).toMatch(/if \[\[ -f "\$UNIT" \]\]; then\n\s+have_systemd && \{ systemctl disable/);
  });

  it('--help mostra o cabeçalho inteiro, até a linha antes do set -euo', () => {
    const lines = sh.split('\n');
    const setLine = lines.indexOf('set -euo pipefail') + 1;
    expect(sh).toContain(`sed -n '2,${setLine - 1}p' "$0"`);
  });

  it('passa o token ao enroll só por variável de ambiente', () => {
    expect(sh).toContain(
      'ADVISOR_AGENT_ENROLLMENT_TOKEN="$token" runuser -u "$SVC_USER" -- "$BIN" enroll',
    );
    expect(sh).not.toMatch(/enroll[^\n]*-token/);
    expect(sh).not.toMatch(/echo[^\n]*\$token/);
  });

  it('aceita o token pela entrada padrão (--token-stdin) e documenta o risco da linha de comando', () => {
    expect(sh).toContain('--token-stdin) IFS= read -r token');
    expect(sh).toMatch(/lista de processos/);
    expect(sh).toMatch(/vale 15 minutos/);
  });

  it('download só segue redirecionamento para https', () => {
    expect(sh).toContain('--proto-redir =https');
  });

  it('desinstalar sem --purge passa os dados para root antes do userdel', () => {
    const chown = sh.indexOf('chown -R -h root:root');
    expect(chown).toBeGreaterThan(0);
    expect(chown).toBeLessThan(sh.indexOf('userdel "$SVC_USER"'));
    expect(sh).toContain('chown -R -h "$SVC_USER:$SVC_USER" "$DATA"');
  });

  it('o endereço de download é gravado pelo build do pacote', () => {
    expect(sh).toContain('DEFAULT_DOWNLOAD_URL="__ADVISOR_DOWNLOAD_URL__"');
    expect(build).toContain('__ADVISOR_DOWNLOAD_URL__');
    expect(build).toContain('sign-release.sh');
    expect(build).toMatch(/sem SHA256SUMS/);
  });

  it('build sem -ldflags "-s -w" (ADR-0006 §5)', () => {
    expect(build).not.toContain('-s -w -X');
  });
});

// Comportamento real (bash): validação de URL do install.sh e travas do build-release.sh. Não
// precisa de Go nem de rede. No Windows, o bash do PATH pode ser o do WSL: o vm-test cobre.
// No Windows só com ADVISOR_TEST_BASH=1 (Git Bash): o CI roda em Linux.
const hasBash =
  (process.platform !== 'win32' || process.env.ADVISOR_TEST_BASH === '1') &&
  spawnSync('bash', ['-c', 'true']).status === 0;

function runBash(script, args = [], env = {}) {
  return spawnSync('bash', ['-c', script, 'teste', ...args], {
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
}

describe.skipIf(!hasBash)('install.sh e build-release.sh (bash)', () => {
  const urlFns = sh.match(/^url_host\(\) \{[\s\S]*?^\}\nurl_ok\(\) \{[\s\S]*?^\}$/m)?.[0] ?? '';
  const urlOk = (u) => runBash(urlFns + '\nurl_ok "$1"', [u]).status === 0;

  it('build grava RELEASE e a mesma versão nos instaladores (P-31; go falso no PATH)', () => {
    const base = mkdtempSync(join(tmpdir(), 'advisor-build-'));
    try {
      const bin = join(base, 'bin');
      mkdirSync(bin);
      // "go build ... -o <arquivo> ./cmd/advisor-agent": só cria o arquivo pedido.
      writeFileSync(
        join(bin, 'go'),
        '#!/usr/bin/env bash\nwhile [[ $# -gt 0 ]]; do [[ $1 == -o ]] && { echo bin >"$2"; shift; }; shift; done\n',
        { mode: 0o755 },
      );
      const dist = join(base, 'dist');
      const r = runBash('PATH="$1:$PATH" bash "$2" build "$3"', [bin, buildScript, dist], {
        VERSION: '1.2.3',
        ADVISOR_RELEASE_REPO: 'dono/repo',
        ADVISOR_RELEASE_TARGETS: 'linux',
      });
      expect(r.status, r.stderr).toBe(0);
      expect(readFileSync(join(dist, 'RELEASE'), 'utf8')).toBe('version=1.2.3\n');
      const built = readFileSync(join(dist, 'install.sh'), 'utf8');
      expect(built).toMatch(/^ADVISOR_RELEASE_VERSION='1\.2\.3'$/m);
      expect(built).toContain('DEFAULT_DOWNLOAD_URL="https://github.com/dono/repo/releases"');
      expect(built).not.toContain('__ADVISOR_');
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it('url_ok: https sempre; http só local; nada de usuário, query ou fragmento no host', () => {
    expect(urlFns).not.toBe('');
    for (const u of [
      'https://get.exemplo.com.br',
      'https://h.exemplo.com:8443/a/b',
      'http://localhost:3000',
      'http://app.localhost',
    ]) {
      expect(urlOk(u), u).toBe(true);
    }
    for (const u of [
      'http://evil.com',
      'http://evil.com#.localhost',
      'http://evil.com?.localhost',
      'http://x.localhost@evil.com',
      'https://user@h.com',
      'https://h.com?x=1',
      'ftp://h.com',
    ]) {
      expect(urlOk(u), u).toBe(false);
    }
  });

  it('pacote dev só instala de file://, localhost ou *.localhost', () => {
    const block = sh.match(/^if \[\[ "\$ADVISOR_RELEASE_SIGNING" == dev[\s\S]*?^fi$/m)?.[0] ?? '';
    expect(block).not.toBe('');
    const prelude =
      urlFns + '\ndie() { exit 1; }\nADVISOR_RELEASE_SIGNING=dev\ndownload_url="$1"\n';
    const dev = (u) => runBash(prelude + block, [u]).status === 0;
    expect(dev('file:///release')).toBe(true);
    expect(dev('http://localhost:8080')).toBe(true);
    expect(dev('https://get.localhost')).toBe(true);
    expect(dev('https://downloads.exemplo.com.br')).toBe(false);
    expect(dev('http://evil.com#.localhost')).toBe(false);
  });

  it('build: DOWNLOAD_URL fora do formato estrito é recusada antes de compilar', () => {
    for (const u of [
      'http://h.com',
      'https://h.com/a|b',
      "https://h.com/'x",
      'https://u@h.com',
      'https://h.com?x',
    ]) {
      const r = runBash('bash "$1" build "$2"', [buildScript, join(tmpdir(), 'nao-usado')], {
        VERSION: '0.0.1',
        DOWNLOAD_URL: u,
      });
      expect(r.status, u).toBe(2);
      expect(r.stderr).toMatch(/DOWNLOAD_URL inválida/);
    }
  });

  it('download-url: GitHub Releases de ADVISOR_RELEASE_REPO; recusa nome inválido ou os dois juntos', () => {
    const url = (env) =>
      runBash('bash "$1" download-url', [buildScript], {
        VERSION: '1.2.3',
        DOWNLOAD_URL: '',
        ADVISOR_RELEASE_REPO: '',
        ...env,
      });
    const ok = url({ ADVISOR_RELEASE_REPO: 'dono-x/advisor-agent-releases' });
    expect(ok.status, ok.stderr).toBe(0);
    expect(ok.stdout.trim().split('\n')).toEqual([
      'https://github.com/dono-x/advisor-agent-releases/releases',
      'https://github.com/dono-x/advisor-agent-releases/releases/download/v1.2.3/SHA256SUMS',
      'https://github.com/dono-x/advisor-agent-releases/releases/latest/download/SHA256SUMS',
    ]);
    for (const repo of ['sem-barra', 'a/b/c', '-x/y', 'a/..', 'a/b;rm', "a/b'x", 'a b/c']) {
      const r = url({ ADVISOR_RELEASE_REPO: repo });
      expect(r.status, repo).toBe(2);
      expect(r.stderr).toMatch(/ADVISOR_RELEASE_REPO inválido/);
    }
    const both = url({ ADVISOR_RELEASE_REPO: 'a/b', DOWNLOAD_URL: 'https://h.com' });
    expect(both.status).toBe(2);
    expect(both.stderr).toMatch(/não os dois/);
  });

  it('install.sh baixa no formato do GitHub Releases (versão e latest), redirecionamento só https', () => {
    expect(sh).toContain('--proto-redir =https --max-redirs 5');
    const fetchFns =
      sh.match(
        /^if \[\[ "\$version" == latest \]\]; then release_path=[\s\S]*?^fetch\(\) \{[\s\S]*?^\}$/m,
      )?.[0] ?? '';
    expect(fetchFns).not.toBe('');
    const base = mkdtempSync(join(tmpdir(), 'advisor-fetch-'));
    try {
      for (const [dir, version] of [
        [join(base, 'download', 'v1.2.3'), '1.2.3'],
        [join(base, 'latest', 'download'), 'latest'],
      ]) {
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, 'SHA256SUMS'), `soma ${version}\n`);
        const r = runBash(
          `version="$1"; download_url="$2"\n${fetchFns}\nfetch SHA256SUMS "$3" && cat "$3"`,
          [version, pathToFileURL(base).href, join(base, `out-${version}`)],
        );
        expect(r.status, r.stderr).toBe(0);
        expect(r.stdout).toBe(`soma ${version}\n`);
      }
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it('layout: espelho plano no formato do Releases; recusa dist com subdiretório', () => {
    const base = mkdtempSync(join(tmpdir(), 'advisor-layout-'));
    try {
      const dist = join(base, 'dist');
      mkdirSync(dist);
      for (const f of [
        'SHA256SUMS',
        'RELEASE',
        'advisor-agent_linux_amd64',
        'advisor-agent_linux_arm64',
        'advisor-agent_windows_amd64.exe',
        'install.sh',
        'install.ps1',
        'install.sh.asc',
      ])
        writeFileSync(join(dist, f), f);
      const layout = (out) =>
        runBash('bash "$@"', [buildScript, 'layout', dist, out], { VERSION: '1.2.3' });
      const out = join(base, 'out');
      const r = layout(out);
      expect(r.status, r.stderr).toBe(0);
      for (const rel of ['download/v1.2.3', 'latest/download']) {
        expect(readFileSync(join(out, 'releases', rel, 'advisor-agent_linux_amd64'), 'utf8')).toBe(
          'advisor-agent_linux_amd64',
        );
      }
      for (const f of ['install.sh', 'install.ps1', 'install.sh.asc']) {
        expect(readFileSync(join(out, f), 'utf8')).toBe(f);
      }
      mkdirSync(join(dist, 'agent'));
      const sub = layout(join(base, 'out2'));
      expect(sub.status).toBe(1);
      expect(sub.stderr).toMatch(/arquivos planos/);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it('layout: release só Linux exige os dois binários Linux e recusa artefato Windows', () => {
    const base = mkdtempSync(join(tmpdir(), 'advisor-layout-'));
    try {
      const dist = join(base, 'dist');
      const out = join(base, 'out');
      mkdirSync(dist);
      mkdirSync(out);
      writeFileSync(join(out, 'install.ps1'), 'versão anterior');
      for (const f of [
        'SHA256SUMS',
        'RELEASE',
        'advisor-agent_linux_amd64',
        'install.sh',
        'install.sh.asc',
      ])
        writeFileSync(join(dist, f), f);
      const layout = (env) =>
        runBash('bash "$@"', [buildScript, 'layout', dist, out], { VERSION: '1.2.3', ...env });
      const linux = { ADVISOR_RELEASE_TARGETS: 'linux' };
      const missing = layout(linux);
      expect(missing.status).toBe(1);
      expect(missing.stderr).toMatch(/faltando no dist .*advisor-agent_linux_arm64/);
      writeFileSync(join(dist, 'advisor-agent_linux_arm64'), 'arm64');
      // Sem o modo explícito, o padrão (tudo) exige o Windows.
      expect(layout({}).stderr).toMatch(/faltando no dist .*advisor-agent_windows_amd64\.exe/);
      const ok = layout(linux);
      expect(ok.status, ok.stderr).toBe(0);
      expect(readFileSync(join(out, 'install.sh'), 'utf8')).toBe('install.sh');
      // A API não pode servir um install.ps1 de outra versão.
      expect(existsSync(join(out, 'install.ps1'))).toBe(false);
      writeFileSync(join(dist, 'install.ps1'), 'sem assinatura');
      const win = layout(linux);
      expect(win.status).toBe(1);
      expect(win.stderr).toMatch(/release só Linux .*install\.ps1/);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it('layout recusa dist de desenvolvimento sem --dev', () => {
    const base = mkdtempSync(join(tmpdir(), 'advisor-layout-'));
    try {
      const dist = join(base, 'dist');
      mkdirSync(dist);
      writeFileSync(join(dist, 'SHA256SUMS'), '');
      writeFileSync(join(dist, 'install.sh'), '#!/bin/sh\n');
      for (const f of ['advisor-agent_linux_amd64', 'advisor-agent_linux_arm64', 'RELEASE'])
        writeFileSync(join(dist, f), f);
      writeFileSync(join(dist, 'DEV-UNSIGNED.txt'), 'dev\n');
      const layout = (...args) =>
        runBash('bash "$@"', [buildScript, 'layout', ...args], {
          VERSION: '0.0.1',
          ADVISOR_RELEASE_TARGETS: 'linux',
        });
      const r = layout(dist, join(base, 'out'));
      expect(r.status).toBe(1);
      expect(r.stderr).toMatch(/build de desenvolvimento/);
      const ok = layout('--dev', dist, join(base, 'out'));
      expect(ok.status, ok.stderr).toBe(0);
      expect(readFileSync(join(base, 'out', 'install.sh'), 'utf8')).toBe('#!/bin/sh\n');
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});
