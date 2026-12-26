// Testes do pipeline de assinatura (P-25, P-26, ADR-0006).
//
// - artifact-check.mjs: sempre (só Node).
// - sign-release.sh / verify-release.sh: precisam de bash, gpg e gpgv. Sem eles (raro: o Git for
//   Windows, a imagem node:26 do vm-test.sh e o runner do CI têm os três) os testes são PULADOS com
//   aviso, como o agent-go.mjs faz com o Go.
// - verify-release.ps1: só no Windows (Get-AuthenticodeSignature é do Windows).
//
// A chave OpenPGP é gerada na hora, num GNUPGHOME temporário, e jogada fora no fim. O assinador
// Authenticode é FALSO (testdata/fake-authenticode.mjs): exercita o encanamento, não a criptografia
// do Windows, que só um certificado real valida (ver ADR-0006, "o que falta validar").
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { checkArtifact, inspectPe, ps1HasSignature } from './artifact-check.mjs';

const here = resolve(fileURLToPath(import.meta.url), '..');
const SIGN = join(here, 'sign-release.sh');
const VERIFY = join(here, 'verify-release.sh');
const VERIFY_PS1 = join(here, 'verify-release.ps1');
const FAKE_SIGNER = join(here, 'testdata', 'fake-authenticode.mjs');
const CHECK = join(here, 'artifact-check.mjs');
const PUBLISH = join(here, '..', 'release', 'publish-github.sh');
const fwd = (p) => p.replaceAll('\\', '/');

// ---------------------------------------------------------------------------------------------
// PE sintético (PE32+, AMD64) com seções escolhidas e, opcionalmente, recurso de versão.
function makePe({ versionInfo = true, extraSections = [] } = {}) {
  const sections = [{ name: '.text', va: 0x1000, raw: 0x400, size: 0x200 }];
  if (versionInfo) sections.push({ name: '.rsrc', va: 0x2000, raw: 0x600, size: 0x200 });
  extraSections.forEach((name, i) =>
    sections.push({ name, va: 0x3000 + i * 0x1000, raw: 0x800 + i * 0x200, size: 0x200 }),
  );
  const total = 0x400 + sections.length * 0x200;
  const b = Buffer.alloc(total);
  b.writeUInt16LE(0x5a4d, 0);
  b.writeUInt32LE(0x40, 0x3c);
  b.writeUInt32LE(0x00004550, 0x40);
  const coff = 0x44;
  b.writeUInt16LE(0x8664, coff);
  b.writeUInt16LE(sections.length, coff + 2);
  b.writeUInt16LE(240, coff + 16);
  const opt = coff + 20;
  b.writeUInt16LE(0x20b, opt);
  b.writeUInt32LE(16, opt + 108);
  const dd = opt + 112;
  if (versionInfo) {
    b.writeUInt32LE(0x2000, dd + 2 * 8);
    b.writeUInt32LE(0x20, dd + 2 * 8 + 4);
  }
  const table = opt + 240;
  sections.forEach((s, i) => {
    const o = table + i * 40;
    b.write(s.name, o, 8, 'latin1');
    b.writeUInt32LE(s.size, o + 8);
    b.writeUInt32LE(s.va, o + 12);
    b.writeUInt32LE(s.size, o + 16);
    b.writeUInt32LE(s.raw, o + 20);
  });
  if (versionInfo) {
    b.writeUInt16LE(1, 0x600 + 14); // uma entrada por ID
    b.writeUInt32LE(16, 0x600 + 16); // RT_VERSION
    b.writeUInt32LE(0x80000018, 0x600 + 20);
  }
  return b;
}

describe('artifact-check (estrutura dos artefatos Windows)', () => {
  it('lê PE sem assinatura, com recurso de versão e sem empacotador', () => {
    const info = inspectPe(makePe());
    expect(info).toMatchObject({
      pe32plus: true,
      authenticode: false,
      versionInfo: true,
      packers: [],
    });
  });

  it('detecta UPX e outros empacotadores como erro, mesmo sem exigir assinatura', () => {
    const r = checkArtifact('a.exe', makePe({ extraSections: ['UPX0', 'UPX1'] }));
    expect(r.errors.join()).toMatch(/empacotado \(UPX0, UPX1\)/);
  });

  it('exige assinatura Authenticode quando pedido', () => {
    expect(checkArtifact('a.exe', makePe(), { requireSignature: true }).errors.join()).toMatch(
      /sem assinatura Authenticode/,
    );
  });

  it('sem VERSIONINFO: aviso por padrão, erro com --require-version-info', () => {
    const pe = makePe({ versionInfo: false });
    expect(checkArtifact('a.exe', pe).warnings.join()).toMatch(/recurso de versão/);
    expect(checkArtifact('a.exe', pe, { requireVersionInfo: true }).errors.join()).toMatch(
      /recurso de versão/,
    );
  });

  it('recusa arquivo que não é PE', () => {
    expect(checkArtifact('a.exe', Buffer.from('#!/bin/sh\n')).errors.join()).toMatch(
      /não é um executável PE/,
    );
  });

  it('reconhece o bloco de assinatura de script PowerShell', () => {
    expect(ps1HasSignature('Write-Host 1\r\n')).toBe(false);
    expect(
      ps1HasSignature(
        'x\r\n# SIG # Begin signature block\r\n# abc\r\n# SIG # End signature block\r\n',
      ),
    ).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------
const tools = spawnSync(
  'bash',
  ['-c', 'command -v gpg && command -v gpgv && command -v base64 && command -v awk'],
  { encoding: 'utf8' },
);
const haveBash = !tools.error && tools.status === 0;
if (!haveBash) {
  process.stderr.write(
    '[signing] bash, gpg ou gpgv ausentes: testes do sign-release.sh PULADOS.\n',
  );
}

function bash(script, args = [], env = {}) {
  const r = spawnSync('bash', ['-c', script, 'teste', ...args], {
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
  return { status: r.status, out: r.stdout, err: r.stderr };
}

// install.sh mínimo que segue o contrato do sign-release.sh (marcadores) e verifica o binário.
// Versão de todos os dists de teste: no RELEASE e embutida nos instaladores (P-31, requisito 3).
const REL = '1.2.3';
const FAKE_INSTALL_SH = `#!/usr/bin/env bash
set -euo pipefail
ADVISOR_RELEASE_VERSION='${REL}'
ADVISOR_RELEASE_SIGNING='required'  # @advisor-signing-mode@
ADVISOR_RELEASE_KEY_B64=''  # @advisor-release-key@
ADVISOR_RELEASE_FPR=''  # @advisor-release-fpr@
# @advisor-verify-release@
advisor_verify_release "$ADVISOR_RELEASE_SIGNING" "$ADVISOR_RELEASE_KEY_B64" "$ADVISOR_RELEASE_FPR" "$1" advisor-agent_linux_amd64 RELEASE
advisor_verify_min_version "$1" "$ADVISOR_RELEASE_VERSION" "\${2:-latest}"
echo INSTALADO
`;
const FAKE_INSTALL_PS1 = `param([string]$Dir)
$AdvisorReleaseVersion = '${REL}'
$AdvisorReleaseSigning = 'required'  # @advisor-signing-mode@
$AdvisorPublisher = ''  # @advisor-authenticode-publisher@
$AdvisorPublisherThumbprint = ''  # @advisor-authenticode-thumbprint@
$AdvisorPublisherIssuer = ''  # @advisor-authenticode-issuer@
$AdvisorExeSha256 = ''  # @advisor-exe-sha256@
# @advisor-verify-release@
Test-AdvisorRelease -Mode $AdvisorReleaseSigning -Publisher $AdvisorPublisher -Thumbprint $AdvisorPublisherThumbprint -Issuer $AdvisorPublisherIssuer -Directory $Dir -Files @('advisor-agent_windows_amd64.exe')
Write-Host INSTALADO
`;

// Instaladores de teste gerados para outra versão (troca a versão embutida).
const forVersion = (text, version) => text.replaceAll(`'${REL}'`, `'${version}'`);

function makeDist({ withWindows = true, packed = false, version = REL } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'advisor-dist-'));
  writeFileSync(join(dir, 'advisor-agent_linux_amd64'), Buffer.from('\x7fELF binário de teste'));
  writeFileSync(join(dir, 'RELEASE'), `version=${version}\n`);
  writeFileSync(join(dir, 'install.sh'), forVersion(FAKE_INSTALL_SH, version));
  chmodSync(join(dir, 'install.sh'), 0o755);
  if (withWindows) {
    writeFileSync(
      join(dir, 'advisor-agent_windows_amd64.exe'),
      makePe(packed ? { extraSections: ['UPX0'] } : {}),
    );
    writeFileSync(join(dir, 'install.ps1'), forVersion(FAKE_INSTALL_PS1, version));
  }
  return dir;
}

// gpg, bash e o build são lentos no Windows (vários segundos por teste): timeout folgado no bloco.
describe.skipIf(!haveBash)('sign-release.sh e verify-release.sh', { timeout: 30_000 }, () => {
  let gnupghome;
  let fpr;
  let otherFpr;
  const dirs = [];
  const dist = (o) => {
    const d = makeDist(o);
    dirs.push(d);
    return d;
  };
  const run = (dir, env) =>
    bash('bash "$1" "$2"', [fwd(SIGN), fwd(dir)], { GNUPGHOME: gnupghome, ...env });
  const requiredEnv = () => ({
    ADVISOR_SIGNING_MODE: 'required',
    ADVISOR_GPG_KEY_FPR: fpr,
    ADVISOR_AUTHENTICODE_SIGN_CMD: `node ${fwd(FAKE_SIGNER)}`,
    ADVISOR_AUTHENTICODE_VERIFY_CMD: `node ${fwd(CHECK)} --require-signature`,
    ADVISOR_AUTHENTICODE_PUBLISHER: 'CN=Empresa Teste Ltda, O=Empresa Teste Ltda, C=BR',
  });
  const verify = (dir, mode, keyfile, f, files = ['advisor-agent_linux_amd64']) =>
    bash('bash "$@"', [fwd(VERIFY), mode, keyfile, f, fwd(dir), ...files], {
      GNUPGHOME: gnupghome,
    });

  beforeAll(() => {
    // GNUPGHOME curto e criado pelo próprio bash (caminho que o gpg do Git for Windows entende).
    const g = bash(`set -e
      h="$(mktemp -d)"; export GNUPGHOME="$h"
      for n in release outra; do
        gpg --batch --pinentry-mode loopback --passphrase '' --quick-gen-key "Teste $n <$n@exemplo.test>" ed25519 sign never 2>/dev/null
      done
      echo "$h"
      gpg --batch --with-colons --list-secret-keys | awk -F: '$1=="fpr"{print $10}'`);
    expect(g.status, g.err).toBe(0);
    const lines = g.out.trim().split('\n');
    gnupghome = lines[0];
    // A primeira "fpr" de cada chave é a primária (sem subchaves aqui).
    [fpr, otherFpr] = lines.slice(1);
    expect(fpr).toMatch(/^[0-9A-F]{40}$/);
  }, 60_000);

  afterAll(() => {
    if (gnupghome)
      bash('gpgconf --kill gpg-agent >/dev/null 2>&1; rm -rf "$GNUPGHOME"', [], {
        GNUPGHOME: gnupghome,
      });
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  });

  describe('modo required (falha fechado)', () => {
    it('sem ADVISOR_GPG_KEY_FPR: falha antes de alterar qualquer arquivo', () => {
      const d = dist();
      const r = run(d, { ...requiredEnv(), ADVISOR_GPG_KEY_FPR: '' });
      expect(r.status).not.toBe(0);
      expect(r.err).toMatch(/ADVISOR_GPG_KEY_FPR ausente/);
      expect(readFileSync(join(d, 'install.sh'), 'utf8')).toBe(FAKE_INSTALL_SH);
      expect(existsSync(join(d, 'SHA256SUMS'))).toBe(false);
    });

    it('modo é required quando a variável não é definida', () => {
      const r = run(dist(), { ADVISOR_SIGNING_MODE: '', ADVISOR_GPG_KEY_FPR: '' });
      expect(r.status).not.toBe(0);
      expect(r.err).toMatch(/ADVISOR_GPG_KEY_FPR ausente/);
    });

    it('com artefato Windows e sem certificado Authenticode configurado: falha citando P-25', () => {
      const env = requiredEnv();
      delete env.ADVISOR_AUTHENTICODE_SIGN_CMD;
      const r = run(dist(), env);
      expect(r.status).not.toBe(0);
      expect(r.err).toMatch(/ADVISOR_AUTHENTICODE_SIGN_CMD ausente.*P-25/);
    });

    it('assinador que não assina de verdade: a checagem estrutural recusa', () => {
      const r = run(dist(), { ...requiredEnv(), ADVISOR_AUTHENTICODE_SIGN_CMD: 'true' });
      expect(r.status).not.toBe(0);
      expect(r.err).toMatch(/sem assinatura Authenticode/);
    });

    it('instalador sem o marcador de verificação: falha', () => {
      const d = dist({ withWindows: false });
      writeFileSync(
        join(d, 'install.sh'),
        `#!/usr/bin/env bash\nADVISOR_RELEASE_VERSION='${REL}'\necho sem verificação\n`,
      );
      const r = run(d, requiredEnv());
      expect(r.status).not.toBe(0);
      expect(r.err).toMatch(/@advisor-verify-release@/);
    });

    it('pacotes ainda não suportados são recusados em vez de saírem sem assinatura', () => {
      const d = dist({ withWindows: false });
      writeFileSync(join(d, 'advisor-agent.rpm'), 'x');
      const r = run(d, requiredEnv());
      expect(r.status).not.toBe(0);
      expect(r.err).toMatch(/E09-21/);
    });
  });

  describe('fluxo completo assinado', () => {
    let d;
    beforeAll(() => {
      d = dist();
      const r = run(d, requiredEnv());
      expect(r.status, r.err).toBe(0);
    }, 60_000);

    it('gera SHA256SUMS assinado, install.sh.asc e a chave pública', () => {
      for (const f of ['SHA256SUMS', 'SHA256SUMS.asc', 'install.sh.asc', 'release-key.gpg.b64']) {
        expect(existsSync(join(d, f)), f).toBe(true);
      }
      expect(existsSync(join(d, 'DEV-UNSIGNED.txt'))).toBe(false);
      const sums = readFileSync(join(d, 'SHA256SUMS'), 'utf8');
      for (const f of [
        'advisor-agent_linux_amd64',
        'advisor-agent_windows_amd64.exe',
        'install.sh',
        'install.ps1',
      ]) {
        expect(sums).toMatch(new RegExp(`^[0-9a-f]{64}  ${f.replace('.', '\\.')}$`, 'm'));
      }
    });

    it('embute a verificação, a chave e o fingerprint no install.sh, e o editor no install.ps1', () => {
      const sh = readFileSync(join(d, 'install.sh'), 'utf8');
      expect(sh).toContain("ADVISOR_RELEASE_SIGNING='required'");
      expect(sh).toContain(`ADVISOR_RELEASE_FPR='${fpr}'`);
      expect(sh).toMatch(/^advisor_verify_release\(\) \{$/m);
      expect(sh).not.toContain('@fim-embutivel@');
      expect(sh).not.toContain('Execução direta');
      const ps1 = readFileSync(join(d, 'install.ps1'), 'utf8');
      expect(ps1).toContain(
        "$AdvisorPublisher = 'CN=Empresa Teste Ltda, O=Empresa Teste Ltda, C=BR'",
      );
      expect(ps1).toMatch(/^function Test-AdvisorRelease \{$/m);
      expect(ps1).toContain('# SIG # Begin signature block');
    });

    it('o install.sh gerado instala o que confere', () => {
      const r = bash('bash "$1/install.sh" "$1"', [fwd(d)]);
      expect(r.status, r.err).toBe(0);
      expect(r.out).toContain('INSTALADO');
    });

    it('verify-release.sh aceita com a chave e o fingerprint certos', () => {
      const r = verify(d, 'required', fwd(join(d, 'release-key.gpg.b64')), fpr);
      expect(r.status, r.err).toBe(0);
    });

    it('recusa fingerprint diferente do fixado, mesmo com assinatura válida', () => {
      const r = verify(d, 'required', fwd(join(d, 'release-key.gpg.b64')), otherFpr);
      expect(r.status).not.toBe(0);
      expect(r.err).toMatch(/chave diferente da fixada/);
    });

    it('recusa instalador sem chave configurada (falha fechado)', () => {
      const r = verify(d, 'required', '-', '-');
      expect(r.status).not.toBe(0);
      expect(r.err).toMatch(/não tem a chave pública de release/);
    });

    it('recusa binário adulterado e SHA256SUMS adulterado; o instalador não instala', () => {
      const t = mkdtempSync(join(tmpdir(), 'advisor-tamper-'));
      dirs.push(t);
      cpSync(d, t, { recursive: true });
      writeFileSync(join(t, 'advisor-agent_linux_amd64'), 'binário trocado');
      let r = bash('bash "$1/install.sh" "$1"', [fwd(t)]);
      expect(r.status).not.toBe(0);
      expect(r.out).not.toContain('INSTALADO');
      expect(r.err).toMatch(/checksum de advisor-agent_linux_amd64 não confere/);

      // Atacante recalcula o SHA256SUMS: a assinatura deixa de valer.
      bash(
        'cd "$1" && h=$(sha256sum advisor-agent_linux_amd64 | cut -d" " -f1) && sed -i "s/^[0-9a-f]*  advisor-agent_linux_amd64$/$h  advisor-agent_linux_amd64/" SHA256SUMS',
        [fwd(t)],
      );
      r = bash('bash "$1/install.sh" "$1"', [fwd(t)]);
      expect(r.status).not.toBe(0);
      expect(r.err).toMatch(/assinatura do SHA256SUMS inválida/);
    });

    it('recusa quando o SHA256SUMS.asc some', () => {
      const t = mkdtempSync(join(tmpdir(), 'advisor-noasc-'));
      dirs.push(t);
      cpSync(d, t, { recursive: true });
      rmSync(join(t, 'SHA256SUMS.asc'));
      const r = bash('bash "$1/install.sh" "$1"', [fwd(t)]);
      expect(r.status).not.toBe(0);
      expect(r.err).toMatch(/assinatura ausente/);
    });

    it('recusa SHA256SUMS assinado por outra chave', () => {
      const t = mkdtempSync(join(tmpdir(), 'advisor-otherkey-'));
      dirs.push(t);
      cpSync(d, t, { recursive: true });
      const s = bash(
        'cd "$1" && gpg --batch --yes --local-user "$2!" --armor --detach-sign --output SHA256SUMS.asc SHA256SUMS',
        [fwd(t), otherFpr],
        {
          GNUPGHOME: gnupghome,
        },
      );
      expect(s.status, s.err).toBe(0);
      const r = bash('bash "$1/install.sh" "$1"', [fwd(t)]);
      expect(r.status).not.toBe(0);
      expect(r.err).toMatch(/assinatura do SHA256SUMS inválida/);
    });

    it('arquivo que não consta do SHA256SUMS é recusado', () => {
      writeFileSync(join(d, 'intruso'), 'x');
      const r = verify(d, 'required', fwd(join(d, 'release-key.gpg.b64')), fpr, ['intruso']);
      rmSync(join(d, 'intruso'));
      expect(r.status).not.toBe(0);
      expect(r.err).toMatch(/não consta do SHA256SUMS/);
    });
  });

  // Arranjo do D-16 e de docs/signing/chave-openpgp.md: primária só com Certify (segredo fora do
  // CI), subchave de assinatura no GNUPGHOME do CI. O install.sh fixa o fingerprint da primária.
  describe('chave do D-16: primária só certifica, CI só com a subchave', () => {
    let home;
    let primary;
    let subkey;
    const runD16 = (dir, extra = {}) =>
      bash('bash "$1" "$2"', [fwd(SIGN), fwd(dir)], {
        GNUPGHOME: home,
        ...requiredEnv(),
        ADVISOR_GPG_KEY_FPR: primary,
        ...extra,
      });

    beforeAll(() => {
      const g = bash(`set -e
        h="$(mktemp -d)"; export GNUPGHOME="$h"
        gpg --batch --pinentry-mode loopback --passphrase '' --quick-gen-key "Teste D16 <d16@exemplo.test>" ed25519 cert never 2>/dev/null
        p="$(gpg --batch --with-colons --list-keys | awk -F: '$1=="fpr"{print $10; exit}')"
        gpg --batch --pinentry-mode loopback --passphrase '' --quick-add-key "$p" ed25519 sign 2y 2>/dev/null
        # Tira o segredo da primária, como no CI (gpg passa a mostrar "sec#").
        grip="$(gpg --batch --with-colons --with-keygrip --list-secret-keys "$p" | awk -F: '$1=="grp"{print $10; exit}')"
        rm "$h/private-keys-v1.d/$grip.key"
        echo "$h"
        gpg --batch --with-colons --list-secret-keys "$p" | awk -F: '$1=="sec"{print $15} $1=="fpr"{print $10}'`);
      expect(g.status, g.err).toBe(0);
      const [h, secSerial, p, s] = g.out.trim().split('\n');
      home = h;
      primary = p;
      subkey = s;
      expect(secSerial).toBe('#'); // segredo da primária ausente
      expect(subkey).toMatch(/^[0-9A-F]{40}$/);
      expect(subkey).not.toBe(primary);
    }, 60_000);

    afterAll(() => {
      if (home)
        bash('gpgconf --kill gpg-agent >/dev/null 2>&1; rm -rf "$GNUPGHOME"', [], {
          GNUPGHOME: home,
        });
    });

    it('assina com a subchave e o install.sh aceita pelo fingerprint da primária', () => {
      const d = dist();
      const r = runD16(d);
      expect(r.status, r.err).toBe(0);
      expect(readFileSync(join(d, 'install.sh'), 'utf8')).toContain(
        `ADVISOR_RELEASE_FPR='${primary}'`,
      );
      const v = verify(d, 'required', fwd(join(d, 'release-key.gpg.b64')), primary);
      expect(v.status, v.err).toBe(0);
      const i = bash('bash "$1/install.sh" "$1"', [fwd(d)]);
      expect(i.status, i.err).toBe(0);
      expect(i.out).toContain('INSTALADO');
    }, 60_000);

    it('ADVISOR_GPG_SIGNING_SUBKEY fixa a subchave certa', () => {
      const r = runD16(dist(), { ADVISOR_GPG_SIGNING_SUBKEY: subkey.toLowerCase() });
      expect(r.status, r.err).toBe(0);
    }, 60_000);

    it('ADVISOR_GPG_SIGNING_SUBKEY de outra chave é recusada antes de assinar', () => {
      const d = dist();
      const r = runD16(d, { ADVISOR_GPG_SIGNING_SUBKEY: otherFpr });
      expect(r.status).not.toBe(0);
      expect(r.err).toMatch(/não é subchave de/);
      expect(existsSync(join(d, 'SHA256SUMS'))).toBe(false);
    });
  });

  // P-31, requisito 3: RELEASE coberto pela assinatura e versão mínima embutida no instalador.
  // Cenário do ataque: o servidor de download serve, no lugar da atual, uma versão ANTIGA que
  // também está assinada com a chave de release.
  describe('versão mínima assinada (P-31)', () => {
    const openpgpOnly = () => ({ ADVISOR_SIGNING_MODE: 'required', ADVISOR_GPG_KEY_FPR: fpr });
    const signedDist = (version) => {
      const d = dist({ withWindows: false, version });
      const r = run(d, openpgpOnly());
      expect(r.status, r.err).toBe(0);
      return d;
    };
    // install.sh <dir do download> [<versão pedida>]
    const install = (installer, from, wanted = 'latest') =>
      bash('bash "$1/install.sh" "$2" "$3"', [fwd(installer), fwd(from), wanted]);
    let atual;
    let antiga;
    beforeAll(() => {
      atual = signedDist(REL);
      antiga = signedDist('1.2.0');
    }, 60_000);

    it('RELEASE entra no SHA256SUMS assinado', () => {
      expect(readFileSync(join(atual, 'SHA256SUMS'), 'utf8')).toMatch(/^[0-9a-f]{64} {2}RELEASE$/m);
    });

    it('instala a versão do próprio instalador e uma mais nova', () => {
      const r = install(atual, atual);
      expect(r.status, r.err).toBe(0);
      expect(r.err).toContain(`versão ${REL} confirmada`);
      expect(install(antiga, atual).status).toBe(0);
    });

    it('recusa versão antiga, mesmo assinada com a chave de release', () => {
      const r = install(atual, antiga);
      expect(r.status).not.toBe(0);
      expect(r.err).toMatch(
        /versão baixada \(1\.2\.0\) é mais antiga que a deste instalador \(1\.2\.3\)/,
      );
      expect(r.out).not.toContain('INSTALADO');
    });

    it('com --version, recusa RELEASE de outra versão', () => {
      const r = install(atual, atual, '1.2.4');
      expect(r.status).not.toBe(0);
      expect(r.err).toMatch(/foi pedida a versão 1\.2\.4, mas o RELEASE baixado é da 1\.2\.3/);
    });

    it('RELEASE trocado depois da assinatura: o checksum recusa antes da versão', () => {
      const t = mkdtempSync(join(tmpdir(), 'advisor-rel-'));
      dirs.push(t);
      cpSync(atual, t, { recursive: true });
      writeFileSync(join(t, 'RELEASE'), 'version=9.9.9\n');
      const r = install(atual, t);
      expect(r.status).not.toBe(0);
      expect(r.err).toMatch(/checksum de RELEASE não confere/);
    });

    it('sign-release recusa dist sem RELEASE, com RELEASE inválido ou com versão diferente da do instalador', () => {
      const semRelease = dist({ withWindows: false });
      rmSync(join(semRelease, 'RELEASE'));
      let r = run(semRelease, openpgpOnly());
      expect(r.status).not.toBe(0);
      expect(r.err).toMatch(/RELEASE ausente ou inválido/);
      expect(existsSync(join(semRelease, 'SHA256SUMS'))).toBe(false);

      const invalido = dist({ withWindows: false });
      writeFileSync(join(invalido, 'RELEASE'), 'version=1.2\n');
      expect(run(invalido, openpgpOnly()).err).toMatch(/RELEASE ausente ou inválido/);

      const outra = dist({ withWindows: false });
      writeFileSync(join(outra, 'RELEASE'), 'version=1.2.4\n');
      r = run(outra, openpgpOnly());
      expect(r.status).not.toBe(0);
      expect(r.err).toMatch(/install\.sh não tem embutida a versão do RELEASE \(1\.2\.4\)/);
      expect(existsSync(join(outra, 'SHA256SUMS'))).toBe(false);
    });

    it('ordem do SemVer 2.0 (pré-release, números longos, metadados)', () => {
      const pares = [
        ['0.9.0', '0.10.0'],
        ['1.0.0-rc.1', '1.0.0'],
        ['1.0.0-alpha', '1.0.0-alpha.1'],
        ['1.0.0-alpha.1', '1.0.0-alpha.beta'],
        ['1.0.0-beta.2', '1.0.0-beta.11'],
        ['99999999999999999999.0.0', '100000000000000000000.0.0'],
      ];
      const script = `. "$1"; shift
        while [ $# -gt 0 ]; do
          advisor_semver_lt "$1" "$2" || { echo "falhou: $1 < $2"; exit 1; }
          ! advisor_semver_lt "$2" "$1" || { echo "falhou: não $2 < $1"; exit 1; }
          shift 2
        done
        ! advisor_semver_lt 1.0.0+build 1.0.0 && ! advisor_semver_lt 1.0.0 1.0.0+build`;
      const r = bash(script, [fwd(VERIFY), ...pares.flat()]);
      expect(r.status, r.out + r.err).toBe(0);
    });
  });

  // scripts/release/publish-github.sh (D-15), sempre em ensaio (ADVISOR_PUBLISH_DRY_RUN=1): nada
  // vai para o GitHub. Confere as recusas e o comando que seria executado.
  describe('publish-github.sh (ensaio)', () => {
    const REPO = 'dono-teste/advisor-agent-releases';
    const releaseDist = (env = requiredEnv(), repo = REPO, version = REL) => {
      const d = dist({ version });
      writeFileSync(join(d, 'advisor-agent_linux_arm64'), Buffer.from('\x7fELF arm64 de teste'));
      const url = `https://github.com/${repo}/releases`;
      writeFileSync(
        join(d, 'install.sh'),
        forVersion(FAKE_INSTALL_SH, version).replace(
          'set -euo pipefail\n',
          `set -euo pipefail\nDEFAULT_DOWNLOAD_URL="${url}"\n`,
        ),
      );
      writeFileSync(
        join(d, 'install.ps1'),
        forVersion(FAKE_INSTALL_PS1, version).replace(
          'param([string]$Dir)\n',
          `param([string]$Dir)\r\n$DefaultDownloadUrl = '${url}'\r\n`,
        ),
      );
      const r = run(d, env);
      expect(r.status, r.err).toBe(0);
      return d;
    };
    const publish = (d, env = {}) =>
      bash('bash "$1" "$2"', [fwd(PUBLISH), fwd(d)], {
        GNUPGHOME: gnupghome,
        ADVISOR_RELEASE: '1',
        ADVISOR_PUBLISH_DRY_RUN: '1',
        VERSION: '1.2.3',
        ADVISOR_RELEASE_REPO: REPO,
        ADVISOR_GPG_KEY_FPR: fpr,
        ...env,
      });
    let signed;
    beforeAll(() => {
      signed = releaseDist();
    }, 60_000);

    it('build assinado: monta gh release create com os binários, sem os scripts de instalação', () => {
      const r = publish(signed);
      expect(r.status, r.err).toBe(0);
      const cmd = r.out.split('\n').find((l) => l.startsWith('gh ')) ?? '';
      expect(cmd).toMatch(/^gh release create v1\.2\.3 --repo dono-teste\/advisor-agent-releases /);
      expect(cmd).toContain(' --latest ');
      for (const f of [
        'advisor-agent_linux_amd64',
        'advisor-agent_linux_arm64',
        'advisor-agent_windows_amd64.exe',
        'SHA256SUMS',
        'SHA256SUMS.asc',
        'release-key.gpg.b64',
      ]) {
        expect(cmd).toContain(f);
      }
      // P-31 requisito 1: os scripts saem do domínio da plataforma, não do servidor dos binários.
      expect(cmd).not.toMatch(/install\.(sh|ps1)/);
    });

    it('versão com sufixo vira pré-release, sem tomar o lugar da última', () => {
      const rc = releaseDist(requiredEnv(), REPO, '1.2.3-rc.1');
      const r = publish(rc, { VERSION: '1.2.3-rc.1' });
      expect(r.status, r.err).toBe(0);
      expect(r.out).toContain('--prerelease --latest=false');
    }, 60_000);

    it('publica o RELEASE; VERSION diferente da do RELEASE assinado → recusa (P-31)', () => {
      const cmd =
        publish(signed)
          .out.split('\n')
          .find((l) => l.startsWith('gh ')) ?? '';
      expect(cmd).toMatch(/\/RELEASE( |$)/);
      const r = publish(signed, { VERSION: '1.2.4' });
      expect(r.status).toBe(1);
      expect(r.err).toMatch(/RELEASE do dist não é da versão 1\.2\.4/);
    });

    it('sem ADVISOR_RELEASE=1 → recusa', () => {
      const r = publish(signed, { ADVISOR_RELEASE: '' });
      expect(r.status).toBe(1);
      expect(r.err).toMatch(/exige ADVISOR_RELEASE=1/);
    });

    it('build de desenvolvimento (DEV-UNSIGNED.txt) → recusa', () => {
      const d = releaseDist({ ADVISOR_SIGNING_MODE: 'dev', ADVISOR_ALLOW_DEV_SIGNING: '1' });
      const r = publish(d);
      expect(r.status).toBe(1);
      expect(r.err).toMatch(/DEV-UNSIGNED\.txt/);
    }, 60_000);

    it('fingerprint diferente do da chave que assinou → recusa', () => {
      const r = publish(signed, { ADVISOR_GPG_KEY_FPR: otherFpr });
      expect(r.status).toBe(1);
      expect(r.err).toMatch(/verificação da assinatura ou dos checksums falhou/);
    });

    it('instaladores gerados para outro repositório → recusa', () => {
      const r = publish(signed, { ADVISOR_RELEASE_REPO: 'outro/repo' });
      expect(r.status).toBe(1);
      expect(r.err).toMatch(/outra URL de download/);
    });

    it('binário alterado depois da assinatura → recusa', () => {
      const d = releaseDist();
      writeFileSync(join(d, 'advisor-agent_linux_arm64'), Buffer.from('trocado'));
      const r = publish(d);
      expect(r.status).toBe(1);
      expect(r.err).toMatch(/verificação da assinatura ou dos checksums falhou/);
    }, 60_000);

    it('subdiretório no dist ou versão fora do semver → recusa', () => {
      const d = releaseDist();
      mkdirSync(join(d, 'agent'));
      expect(publish(d).err).toMatch(/arquivos planos/);
      expect(publish(signed, { VERSION: 'latest' }).err).toMatch(/VERSION inválida/);
      expect(publish(signed, { VERSION: '1.2.3+build.1' }).err).toMatch(/VERSION inválida/);
    }, 60_000);

    // Release só Linux (ADVISOR_RELEASE_TARGETS=linux): sem certificado Authenticode (P-25), o
    // Linux sai com a assinatura OpenPGP obrigatória e nada do Windows é publicado.
    describe('release só Linux', () => {
      const LINUX = { ADVISOR_RELEASE_TARGETS: 'linux' };
      const openpgpOnly = () => ({
        ADVISOR_SIGNING_MODE: 'required',
        ADVISOR_GPG_KEY_FPR: fpr,
        ...LINUX,
      });
      const linuxDist = () => {
        const d = dist({ withWindows: false });
        writeFileSync(join(d, 'advisor-agent_linux_arm64'), Buffer.from('\x7fELF arm64 de teste'));
        writeFileSync(
          join(d, 'install.sh'),
          FAKE_INSTALL_SH.replace(
            'set -euo pipefail\n',
            `set -euo pipefail\nDEFAULT_DOWNLOAD_URL="https://github.com/${REPO}/releases"\n`,
          ),
        );
        return d;
      };
      let linuxSigned;
      beforeAll(() => {
        linuxSigned = linuxDist();
        const r = run(linuxSigned, openpgpOnly());
        expect(r.status, r.err).toBe(0);
      }, 60_000);

      it('assina só com OpenPGP, sem configuração Authenticode', () => {
        expect(readFileSync(join(linuxSigned, 'SHA256SUMS'), 'utf8')).not.toMatch(/\.exe|\.ps1/);
        expect(existsSync(join(linuxSigned, 'SHA256SUMS.asc'))).toBe(true);
        expect(existsSync(join(linuxSigned, 'install.sh.asc'))).toBe(true);
      });

      it('sign-release recusa artefato Windows no dist, antes de alterar qualquer arquivo', () => {
        const d = dist();
        const before = readFileSync(join(d, 'install.sh'), 'utf8');
        const r = run(d, { ...requiredEnv(), ...LINUX });
        expect(r.status).toBe(1);
        expect(r.err).toMatch(
          /release só Linux.*artefato Windows: advisor-agent_windows_amd64\.exe/,
        );
        expect(readFileSync(join(d, 'install.sh'), 'utf8')).toBe(before);
        expect(existsSync(join(d, 'SHA256SUMS'))).toBe(false);
      });

      it('publica só os binários Linux, avisando que o Windows não saiu', () => {
        const r = publish(linuxSigned, LINUX);
        expect(r.status, r.err).toBe(0);
        const cmd = r.out.split('\n').find((l) => l.startsWith('gh ')) ?? '';
        for (const f of [
          'advisor-agent_linux_amd64',
          'advisor-agent_linux_arm64',
          'SHA256SUMS.asc',
        ]) {
          expect(cmd).toContain(f);
        }
        expect(cmd).not.toMatch(/windows|\.exe|install\./);
        // nota da release (o %q do bash escapa espaços e acentos)
        expect(cmd).toMatch(/Windows.{0,4}ainda/);
      });

      it('sem o modo explícito, o padrão (tudo) recusa o dist sem Windows', () => {
        const r = publish(linuxSigned);
        expect(r.status).toBe(1);
        expect(r.err).toMatch(/faltando no dist: advisor-agent_windows_amd64\.exe/);
      });

      it('modo só Linux recusa um dist com Windows; valor desconhecido também', () => {
        const full = publish(signed, LINUX);
        expect(full.status).toBe(1);
        expect(full.err).toMatch(/artefato Windows/);
        const bad = publish(signed, { ADVISOR_RELEASE_TARGETS: 'windows' });
        expect(bad.status).toBe(1);
        expect(bad.err).toMatch(/ADVISOR_RELEASE_TARGETS inválido/);
      });
    });
  });

  // Versão de teste do Windows (D-24): sem Authenticode, com o SHA-256 do .exe gravado no install.ps1.
  describe('release com Windows de teste', () => {
    const REPO = 'dono-teste/advisor-agent-releases';
    const TESTE = { ADVISOR_RELEASE_TARGETS: 'windows-teste' };
    const EXE = 'advisor-agent_windows_amd64.exe';
    const openpgpOnly = () => ({ ADVISOR_RELEASE: '1', ADVISOR_GPG_KEY_FPR: fpr, ...TESTE });
    const publish = (d, env = {}) =>
      bash('bash "$1" "$2"', [fwd(PUBLISH), fwd(d)], {
        GNUPGHOME: gnupghome,
        ADVISOR_RELEASE: '1',
        ADVISOR_PUBLISH_DRY_RUN: '1',
        VERSION: REL,
        ADVISOR_RELEASE_REPO: REPO,
        ADVISOR_GPG_KEY_FPR: fpr,
        ...TESTE,
        ...env,
      });
    let d;
    beforeAll(() => {
      d = dist();
      const url = `https://github.com/${REPO}/releases`;
      writeFileSync(join(d, 'advisor-agent_linux_arm64'), Buffer.from('\x7fELF arm64 de teste'));
      writeFileSync(
        join(d, 'install.sh'),
        FAKE_INSTALL_SH.replace(
          'set -euo pipefail\n',
          `set -euo pipefail\nDEFAULT_DOWNLOAD_URL="${url}"\n`,
        ),
      );
      writeFileSync(
        join(d, 'install.ps1'),
        FAKE_INSTALL_PS1.replace(
          'param([string]$Dir)\n',
          `param([string]$Dir)\n$DefaultDownloadUrl = '${url}'\n`,
        ),
      );
      const r = run(d, openpgpOnly());
      expect(r.status, r.err).toBe(0);
      expect(r.err).toMatch(/Windows SEM Authenticode/);
    }, 60_000);

    it('grava o SHA-256 do .exe no install.ps1 e assina os dois na lista', () => {
      const sha = createHash('sha256')
        .update(readFileSync(join(d, EXE)))
        .digest('hex');
      const ps1 = readFileSync(join(d, 'install.ps1'), 'utf8');
      expect(ps1).toContain("$AdvisorReleaseSigning = 'teste'");
      expect(ps1).toContain(`$AdvisorExeSha256 = '${sha}'`);
      expect(readFileSync(join(d, 'install.sh'), 'utf8')).toContain(
        "ADVISOR_RELEASE_SIGNING='required'",
      );
      const sums = readFileSync(join(d, 'SHA256SUMS'), 'utf8');
      expect(sums).toContain(`${sha}  ${EXE}`);
      expect(sums).toMatch(/ {2}install\.ps1\n/);
    });

    it('publica o .exe dizendo que é teste, sem os scripts de instalação', () => {
      const r = publish(d);
      expect(r.status, r.err).toBe(0);
      const cmd = r.out.split('\n').find((l) => l.startsWith('gh ')) ?? '';
      expect(cmd).toContain(EXE);
      expect(cmd).not.toMatch(/install\.(sh|ps1)/);
      expect(cmd).toMatch(/sem.{0,4}certificado/);
    });

    it('nunca passa por release completa (all), que exige Authenticode', () => {
      const r = publish(d, { ADVISOR_RELEASE_TARGETS: 'all' });
      expect(r.status).toBe(1);
      expect(r.err).toMatch(/install\.ps1 não está em modo required/);
    });

    it('com assinador Authenticode configurado, manda usar all', () => {
      const r = run(dist(), { ...requiredEnv(), ...TESTE });
      expect(r.status).toBe(1);
      expect(r.err).toMatch(/use ADVISOR_RELEASE_TARGETS=all/);
    });
  });

  describe('modo de desenvolvimento (explícito e visível)', () => {
    const devEnv = { ADVISOR_SIGNING_MODE: 'dev', ADVISOR_ALLOW_DEV_SIGNING: '1' };
    const install = (d, env = { ADVISOR_ALLOW_DEV_SIGNING: '1' }) =>
      bash('bash "$1/install.sh" "$1"', [fwd(d)], env);

    it('sem ADVISOR_ALLOW_DEV_SIGNING=1, pedir dev é erro (nunca cai em dev por engano)', () => {
      const d = dist();
      const before = readFileSync(join(d, 'install.sh'), 'utf8');
      const r = run(d, { ADVISOR_SIGNING_MODE: 'dev' });
      expect(r.status).not.toBe(0);
      expect(r.err).toMatch(/ADVISOR_ALLOW_DEV_SIGNING=1/);
      expect(readFileSync(join(d, 'install.sh'), 'utf8')).toBe(before);
      expect(existsSync(join(d, 'DEV-UNSIGNED.txt'))).toBe(false);
    });

    it('instalador de build dev não instala sem a trava no ambiente', () => {
      const d = dist({ withWindows: false });
      expect(run(d, devEnv).status).toBe(0);
      const i = install(d, {});
      expect(i.status).not.toBe(0);
      expect(i.err).toMatch(/só instala com ADVISOR_ALLOW_DEV_SIGNING=1/);
      expect(i.out).not.toContain('INSTALADO');
    });

    it('não assina, marca o dist e avisa em letras grandes; o instalador também avisa', () => {
      const d = dist();
      const r = run(d, devEnv);
      expect(r.status, r.err).toBe(0);
      expect(r.err).toContain('MODO DE DESENVOLVIMENTO');
      expect(existsSync(join(d, 'DEV-UNSIGNED.txt'))).toBe(true);
      expect(existsSync(join(d, 'SHA256SUMS.asc'))).toBe(false);
      expect(readFileSync(join(d, 'install.sh'), 'utf8')).toContain(
        "ADVISOR_RELEASE_SIGNING='dev'",
      );
      const i = install(d);
      expect(i.status, i.err).toBe(0);
      expect(i.err).toContain('MODO DE DESENVOLVIMENTO');
    });

    it('mesmo em dev, checksum adulterado é recusado', () => {
      const d = dist({ withWindows: false });
      expect(run(d, devEnv).status).toBe(0);
      writeFileSync(join(d, 'advisor-agent_linux_amd64'), 'trocado');
      const i = install(d);
      expect(i.status).not.toBe(0);
      expect(i.err).toMatch(/não confere/);
    });

    it('é recusado numa publicação de versão (ADVISOR_RELEASE=1)', () => {
      const r = run(dist(), { ...devEnv, ADVISOR_RELEASE: '1' });
      expect(r.status).not.toBe(0);
      expect(r.err).toMatch(/nunca sai sem assinatura/);
    });

    it('empacotador continua proibido em dev', () => {
      const r = run(dist({ packed: true }), devEnv);
      expect(r.status).not.toBe(0);
      expect(r.err).toMatch(/empacotado/);
    });

    it('modo desconhecido é erro', () => {
      const r = run(dist(), { ADVISOR_SIGNING_MODE: 'talvez' });
      expect(r.status).not.toBe(0);
      expect(r.err).toMatch(/desconhecido/);
    });
  });
});

// ---------------------------------------------------------------------------------------------
const isWindows = process.platform === 'win32';
describe.skipIf(!isWindows)('verify-release.ps1 (Windows PowerShell)', { timeout: 30_000 }, () => {
  let d;
  // A trava do modo dev vale por padrão nestes testes; o último argumento troca parâmetros e ambiente.
  const ps = (
    mode,
    publisher,
    files = ['advisor-agent_windows_amd64.exe'],
    { args = '', env = { ADVISOR_ALLOW_DEV_SIGNING: '1' } } = {},
  ) => {
    const script = `. '${VERIFY_PS1}'; try { Test-AdvisorRelease -Mode '${mode}' -Publisher '${publisher}' ${args} -Directory '${d}' -Files @(${files.map((f) => `'${f}'`).join(',')}); exit 0 } catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }`;
    const r = spawnSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
      { encoding: 'utf8', env: { ...process.env, ADVISOR_ALLOW_DEV_SIGNING: '', ...env } },
    );
    return { status: r.status, out: r.stdout, err: r.stderr };
  };

  beforeAll(() => {
    d = mkdtempSync(join(tmpdir(), 'advisor-ps-'));
    const exe = makePe();
    writeFileSync(join(d, 'advisor-agent_windows_amd64.exe'), exe);
    writeFileSync(
      join(d, 'SHA256SUMS'),
      `${createHash('sha256').update(exe).digest('hex')}  advisor-agent_windows_amd64.exe\n`,
    );
  });
  afterAll(() => rmSync(d, { recursive: true, force: true }));

  it('required sem editor configurado: falha fechado', () => {
    const r = ps('required', '');
    expect(r.status).toBe(1);
    expect(r.err).toMatch(/nao tem o editor/);
  });

  it('required com .exe sem assinatura: falha fechado', () => {
    const r = ps('required', 'CN=Empresa Teste Ltda');
    expect(r.status).toBe(1);
    expect(r.err).toMatch(/invalida ou ausente \(NotSigned\)/);
  }, 30_000);

  it('dev: aceita sem assinatura, com aviso visível', () => {
    const r = ps('dev', '');
    expect(r.status, r.err).toBe(0);
    expect(r.out).toContain('MODO DE DESENVOLVIMENTO');
  }, 30_000);

  it('dev: checksum adulterado é recusado', () => {
    writeFileSync(join(d, 'outro.exe'), makePe({ versionInfo: false }));
    writeFileSync(
      join(d, 'SHA256SUMS'),
      readFileSync(join(d, 'SHA256SUMS'), 'utf8') + `${'0'.repeat(64)}  outro.exe\n`,
    );
    const r = ps('dev', '', ['outro.exe']);
    expect(r.status).toBe(1);
    expect(r.err).toMatch(/Checksum de outro.exe nao confere/);
  }, 30_000);

  it('dev sem ADVISOR_ALLOW_DEV_SIGNING=1: recusa (pacote dev não instala em cliente)', () => {
    const r = ps('dev', '', undefined, { env: {} });
    expect(r.status).toBe(1);
    expect(r.err).toMatch(/so instala com ADVISOR_ALLOW_DEV_SIGNING=1/);
  }, 30_000);

  it('teste (D-24): só aceita o arquivo do SHA-256 gravado no instalador, e avisa', () => {
    const exe = 'advisor-agent_windows_amd64.exe';
    const sha = createHash('sha256')
      .update(readFileSync(join(d, exe)))
      .digest('hex');
    const ok = ps('teste', '', [exe], { args: `-ExeSha256 '${sha}'`, env: {} });
    expect(ok.status, ok.err).toBe(0);
    expect(ok.out).toContain('VERSAO DE TESTE');
    const trocado = ps('teste', '', [exe], { args: `-ExeSha256 '${'0'.repeat(64)}'`, env: {} });
    expect(trocado.status).toBe(1);
    expect(trocado.err).toMatch(/nao e o arquivo desta versao/);
    const vazio = ps('teste', '', [exe], { env: {} });
    expect(vazio.status).toBe(1);
    expect(vazio.err).toMatch(/nao tem o SHA-256 do agente/);
  }, 30_000);

  it('thumbprint fixado em formato inválido: falha antes de qualquer verificação', () => {
    const r = ps('required', 'CN=Empresa Teste Ltda', undefined, { args: "-Thumbprint 'xyz'" });
    expect(r.status).toBe(1);
    expect(r.err).toMatch(/Thumbprint fixado invalido/);
  }, 30_000);

  it('versão mínima (P-31): recusa versão antiga e versão diferente da pedida', () => {
    const run = (args) =>
      spawnSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-ExecutionPolicy',
          'Bypass',
          '-Command',
          `. '${VERIFY_PS1}'; try { Test-AdvisorMinVersion ${args}; exit 0 } catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }`,
        ],
        { encoding: 'utf8' },
      );
    expect(run("-Version '1.2.3' -Minimum '1.2.3'").status).toBe(0);
    expect(run("-Version '1.10.0' -Minimum '1.9.0'").status).toBe(0);
    let r = run("-Version '1.2.0' -Minimum '1.2.3'");
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/mais antiga que a deste instalador/);
    r = run("-Version '1.2.3-rc.1' -Minimum '1.2.3'");
    expect(r.status).toBe(1);
    r = run("-Version '1.2.3' -Minimum '1.2.3' -Wanted '1.2.4'");
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/Foi pedida a versao 1\.2\.4/);
    r = run("-Version '' -Minimum '1.2.3'");
    expect(r.status).toBe(1);
    r = run("-Version '1.2.3' -Minimum '__ADVISOR_RELEASE_VERSION__'");
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/nao tem a versao minima/);
  }, 30_000);

  it('arquivo fora do SHA256SUMS é recusado', () => {
    writeFileSync(join(d, 'intruso.exe'), makePe());
    const r = ps('dev', '', ['intruso.exe']);
    expect(r.status).toBe(1);
    expect(r.err).toMatch(/nao consta do SHA256SUMS/);
  }, 30_000);
});
