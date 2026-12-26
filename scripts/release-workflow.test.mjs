// Workflow de release do agente (E09-16): regras do YAML, verificadas sem o GitHub, e os passos de
// scripts/release/ci-release.sh, exercitados com chave descartável num GNUPGHOME temporário (gpg
// sempre em --batch com loopback: nenhum teste abre diálogo).
import { spawnSync } from 'node:child_process';
import {
  appendFileSync,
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

const root = resolve(fileURLToPath(import.meta.url), '..', '..');
const yaml = readFileSync(join(root, '.github/workflows/release-agent.yml'), 'utf8');
const semComentarios = yaml.replace(/^\s*#.*$/gm, '').replace(/ # v\d+$/gm, '');
const jobs = Object.fromEntries(
  semComentarios
    .slice(semComentarios.indexOf('\njobs:\n') + 7)
    .split(/^(?= {2}[a-z]+:$)/m)
    .filter((b) => b.trim())
    .map((b) => [b.match(/^ {2}([a-z]+):/)[1], b]),
);
const passos = (job) => job.split(/^(?= {6}- )/m).slice(1);

describe('release-agent.yml', () => {
  it('só dispara manualmente', () => {
    const on = semComentarios.match(/^on:\n((?: .*\n|\n)+)/m)[1];
    expect(on.match(/^ {2}\w+/gm)).toEqual(['  workflow_dispatch']);
  });

  it('ensaio ligado por padrão, e a versão é obrigatória', () => {
    expect(yaml).toMatch(/ {6}ensaio:\n(?: {8}.*\n)*? {8}default: true\n/);
    expect(yaml).toMatch(/ {6}versao:\n(?: {8}.*\n)*? {8}required: true\n/);
  });

  it('tem os quatro jobs, e o de assinatura espera todos', () => {
    expect(Object.keys(jobs)).toEqual(['preparo', 'testes', 'build', 'assinar']);
    expect(jobs.assinar).toContain('needs: [preparo, testes, build]');
    expect(jobs.testes).toContain('needs: preparo');
    expect(jobs.build).toContain('needs: preparo');
  });

  it('recusa fora da main, com falha visível e também no job que assina', () => {
    expect(passos(jobs.preparo)[0]).toMatch(/GITHUB_REF.*refs\/heads\/main.*exit 1/);
    expect(jobs.assinar).toMatch(/^ {4}if: github\.ref == 'refs\/heads\/main'$/m);
  });

  it('segredos só no job do Environment release', () => {
    for (const [nome, job] of Object.entries(jobs)) {
      if (nome === 'assinar') continue;
      expect(job, nome).not.toMatch(/secrets\b|environment:/);
    }
    expect(jobs.assinar).toMatch(/^ {4}environment: release$/m);
    expect(semComentarios.slice(0, semComentarios.indexOf('\njobs:'))).not.toMatch(/secrets\b/);
  });

  it('cada segredo aparece só no passo que o usa', () => {
    const com = (s) => passos(jobs.assinar).filter((p) => p.includes(`secrets.${s} `));
    for (const s of ['ADVISOR_GPG_SUBKEY', 'ADVISOR_GPG_SUBKEY_PASSPHRASE']) {
      expect(com(s)).toHaveLength(1);
      expect(com(s)[0]).toContain('importar-chave');
    }
    expect(com('ADVISOR_RELEASES_TOKEN')).toHaveLength(1);
    expect(com('ADVISOR_RELEASES_TOKEN')[0]).toContain('name: Publicar');
    expect(new Set(jobs.assinar.match(/secrets\.\w+/g)).size).toBe(3);
  });

  it('nenhuma expressão ${{ }} dentro de run', () => {
    const runs = Object.values(jobs)
      .flatMap(passos)
      .map((p) => p.match(/^(?: {6}- | {8})run: ?([\s\S]*?)(?=^ {8}\w|(?![\s\S]))/m)?.[1])
      .filter(Boolean);
    expect(runs.length).toBeGreaterThan(10);
    for (const r of runs) expect(r).not.toContain('${{');
  });

  it('actions fixadas por SHA e checkout sem credencial persistida', () => {
    const uses = yaml.match(/uses: .*/g);
    expect(uses.length).toBeGreaterThan(5);
    for (const u of uses) expect(u).toMatch(/^uses: [\w-]+\/[\w-]+@[0-9a-f]{40} # v\d+$/);
    for (const p of Object.values(jobs).flatMap(passos)) {
      if (p.includes('actions/checkout@')) expect(p).toContain('persist-credentials: false');
    }
  });

  it('permissões mínimas: nada por padrão e nenhuma escrita', () => {
    expect(yaml).toMatch(/^permissions: \{\}$/m);
    for (const [nome, job] of Object.entries(jobs)) {
      expect(job, nome).toMatch(/^ {4}permissions:\n {6}contents: read$/m);
    }
    expect(semComentarios).not.toMatch(/: write\b|write-all|id-token/);
  });

  it('sem cache em nenhum job', () => {
    expect(semComentarios).not.toMatch(/actions\/cache|cache: (?!false)/);
    for (const p of Object.values(jobs).flatMap(passos)) {
      if (p.includes('actions/setup-go@')) expect(p).toContain('cache: false');
    }
  });

  it('nunca em modo dev', () => {
    expect(semComentarios).not.toMatch(/ADVISOR_ALLOW_DEV_SIGNING|ADVISOR_SIGNING_MODE/);
    expect(jobs.assinar).toContain("ADVISOR_RELEASE: '1'");
  });

  it('ordem: confere, importa, assina, apaga a chave, ensaia e só então publica', () => {
    const ordem = [
      'ci-release.sh conferir "',
      'importar-chave',
      'sign-release.sh',
      'limpar-chave',
      'conferir-binarios',
      'name: Publicar',
    ].map((t) => jobs.assinar.indexOf(t));
    expect(ordem.every((i) => i > 0)).toBe(true);
    expect(ordem).toEqual([...ordem].sort((a, b) => a - b));
    expect(passos(jobs.assinar).find((p) => p.includes('limpar-chave'))).toContain('if: always()');
  });

  it('só publica com ensaio explicitamente desligado', () => {
    const publica = passos(jobs.assinar).filter((p) => p.includes('publish-github.sh'));
    expect(publica).toHaveLength(2);
    expect(publica[0]).toContain("ADVISOR_PUBLISH_DRY_RUN: '1'");
    expect(publica[1]).toContain("if: format('{0}', inputs.ensaio) == 'false'");
  });

  it('guarda o install.sh e a assinatura para a VPS', () => {
    const p = passos(jobs.assinar).at(-1);
    expect(p).toContain('dist/install.sh\n');
    expect(p).toContain('dist/install.sh.asc\n');
    expect(p).toContain('dist/install.ps1\n');
    expect(p).toContain("'ensaio-nao-instalar'");
  });

  it('Windows só como versão de teste até haver certificado (D-24, P-25), igual em todos os jobs que usam', () => {
    for (const nome of ['preparo', 'build', 'assinar']) {
      expect(jobs[nome], nome).toMatch(/^ {6}ADVISOR_RELEASE_TARGETS: windows-teste$/m);
      expect(jobs[nome], nome).toMatch(
        /^ {6}ADVISOR_RELEASE_REPO: lgangelo\/agent-advisor-releases$/m,
      );
      expect(jobs[nome], nome).toMatch(/^ {6}VERSION: \$\{\{ inputs\.versao \}\}$/m);
    }
    expect(semComentarios.match(/ADVISOR_RELEASE_TARGETS: .*/g)).toHaveLength(3);
  });

  it('variáveis da release não chegam ao job de testes', () => {
    expect(jobs.testes).not.toMatch(/ADVISOR_|VERSION:|^ {4}env:/m);
    expect(semComentarios).not.toMatch(/^env:/m);
  });

  it('mesma versão do Go do CI', () => {
    const go = (t) => [...new Set(t.match(/go-version: '.*'/g))];
    const ci = readFileSync(join(root, '.github/workflows/ci.yml'), 'utf8');
    expect(go(yaml)).toEqual(go(ci));
  });
});

// ---------------------------------------------------------------------------------------------
const tools = spawnSync('bash', ['-c', 'command -v gpg && command -v gpgv && command -v awk']);
const haveBash = !tools.error && tools.status === 0;
if (!haveBash) {
  process.stderr.write('[release] bash, gpg ou gpgv ausentes: testes do ci-release.sh PULADOS.\n');
}

describe.skipIf(!haveBash)('ci-release.sh', { timeout: 60_000 }, () => {
  const fwd = (p) => p.replaceAll('\\', '/');
  const CI = fwd(join(root, 'scripts/release/ci-release.sh'));
  const SIGN = fwd(join(root, 'scripts/signing/sign-release.sh'));
  const dirs = [];
  const bash = (script, args = [], env = {}, input = '') => {
    const r = spawnSync('bash', ['-c', script, 'teste', ...args], {
      encoding: 'utf8',
      input,
      timeout: 50_000,
      env: { ...process.env, ...env },
    });
    return { status: r.status, out: r.stdout, err: r.stderr };
  };
  const ci = (args, env, input) => bash('bash "$@"', [CI, ...args], env, input);
  const pacote = () => {
    const d = mkdtempSync(join(tmpdir(), 'advisor-ci-'));
    dirs.push(d);
    mkdirSync(join(d, 'dist'));
    writeFileSync(join(d, 'dist/advisor-agent_linux_amd64'), 'amd64');
    writeFileSync(join(d, 'dist/advisor-agent_linux_arm64'), 'arm64');
    // Versão (P-31, requisito 3): RELEASE e a mesma versão embutida no install.sh, como o build grava.
    writeFileSync(join(d, 'dist/RELEASE'), 'version=0.1.0\n');
    writeFileSync(
      join(d, 'dist/install.sh'),
      `#!/usr/bin/env bash
ADVISOR_RELEASE_VERSION='0.1.0'
ADVISOR_RELEASE_SIGNING=''  # @advisor-signing-mode@
ADVISOR_RELEASE_KEY_B64=''  # @advisor-release-key@
ADVISOR_RELEASE_FPR=''  # @advisor-release-fpr@
# @advisor-verify-release@
`,
    );
    return d;
  };
  afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

  it('versao: aceita semver e recusa o resto, inclusive injeção', () => {
    for (const v of ['0.1.0', '10.20.30', '0.2.0-rc.1']) {
      expect(ci(['versao'], { VERSION: v }).status, v).toBe(0);
    }
    for (const v of [
      '',
      'v0.1.0',
      '0.1',
      '01.0.0',
      '1.0.0+x',
      '1.0.0 ',
      '1.0.0\nx',
      '1.0.0$(id)',
    ]) {
      expect(ci(['versao'], { VERSION: v }).status, v).not.toBe(0);
    }
  });

  it('ambiente: exige revisor obrigatório e branch restrita', () => {
    const ok = {
      name: 'release',
      protection_rules: [{ type: 'required_reviewers', reviewers: [{ type: 'User' }] }],
      deployment_branch_policy: { protected_branches: false, custom_branch_policies: true },
    };
    const testa = (e) => ci(['ambiente'], {}, JSON.stringify(e));
    expect(testa(ok).status).toBe(0);
    expect(testa({ ...ok, protection_rules: [] }).err).toMatch(/revisor obrigatório/);
    expect(testa({ ...ok, deployment_branch_policy: null }).err).toMatch(/restrinja à main/);
    expect(ci(['ambiente'], {}, '').status).not.toBe(0);
  });

  it('conferir: aceita o dist selado e recusa qualquer diferença', () => {
    const d = pacote();
    const selo = ci(['selar', fwd(d)]);
    expect(selo.status, selo.err).toBe(0);
    const sha = selo.out.trim();
    const confere = (s = sha) => ci(['conferir', fwd(d), s]);
    expect(confere().status).toBe(0);
    expect(confere('').err).toMatch(/ausente/);
    expect(confere('0'.repeat(64)).err).toMatch(/não é a que o job de build gerou/);
    writeFileSync(join(d, 'dist/intruso'), 'x');
    expect(confere().err).toMatch(/diferente do que o job de build testou/);
    rmSync(join(d, 'dist/intruso'));
    appendFileSync(join(d, 'dist/advisor-agent_linux_amd64'), 'x');
    expect(confere().err).toMatch(/diferente do que o job de build testou/);
    // Trocar também a lista não adianta: o hash dela vem do output do job, fora do artefato.
    ci(['selar', fwd(d)]);
    expect(confere().err).toMatch(/não é a que o job de build gerou/);
  });

  describe('subchave', () => {
    const SENHA = 'senha do ci';
    let base;
    let fpr;
    let sub;
    let soSubchave;
    let comMestra;
    let n = 0;
    const env = (extra = {}) => ({
      GNUPGHOME: `${base}/ci${n++}`,
      ADVISOR_GPG_SUBKEY: soSubchave,
      ADVISOR_GPG_SUBKEY_PASSPHRASE: SENHA,
      ADVISOR_GPG_KEY_FPR: fpr,
      ADVISOR_GPG_SIGNING_SUBKEY: '',
      ...extra,
    });
    const existe = (e) => bash('[[ -e "$GNUPGHOME" ]]', [], e).status === 0;

    beforeAll(() => {
      const g = bash(
        `set -e
        b="$(mktemp -d)"; export GNUPGHOME="$b/off"; (umask 077; mkdir "$GNUPGHOME")
        q() { gpg --batch --quiet --pinentry-mode loopback --passphrase "$1" "\${@:2}" 2>/dev/null; }
        q "$1" --quick-gen-key 'Teste CI <ci@exemplo.test>' ed25519 cert never
        p="$(gpg --batch --with-colons -k 2>/dev/null | awk -F: '$1=="fpr"{print $10; exit}')"
        q "$1" --quick-add-key "$p" ed25519 sign 2y
        s="$(gpg --batch --with-colons -k 2>/dev/null | awk -F: '$1=="fpr"{f=$10} END{print f}')"
        q "$1" --armor --export-secret-subkeys "$s!" >"$b/sub.asc"
        q "$1" --armor --export-secret-keys "$p" >"$b/mestra.asc"
        gpgconf --kill gpg-agent
        printf '%s\\n' "$b" "$p" "$s"; cat "$b/sub.asc"; echo =====; cat "$b/mestra.asc"`,
        [SENHA],
      );
      expect(g.status, g.err).toBe(0);
      const [b, p, s, ...resto] = g.out.split('\n');
      [base, fpr, sub] = [b, p, s];
      [soSubchave, comMestra] = resto.join('\n').split('=====\n');
    }, 60_000);

    afterAll(() => {
      if (base) {
        bash('for h in "$1"/*/; do GNUPGHOME="$h" gpgconf --kill gpg-agent; done; rm -rf -- "$1"', [
          base,
        ]);
      }
    });

    it('importa, assina o dist, apaga a chave e confere os binários', () => {
      const e = env({ ADVISOR_GPG_SIGNING_SUBKEY: sub });
      const d = pacote();
      expect(ci(['selar', fwd(d)]).status).toBe(0);
      const i = ci(['importar-chave'], e);
      expect(i.status, i.err).toBe(0);
      expect(i.out).toContain(sub);
      expect(i.out + i.err).not.toContain(SENHA);

      const { GNUPGHOME, ADVISOR_GPG_KEY_FPR } = e;
      const semSegredo = {
        GNUPGHOME,
        ADVISOR_GPG_KEY_FPR,
        ADVISOR_RELEASE: '1',
        ADVISOR_RELEASE_TARGETS: 'linux',
      };
      const s = bash('bash "$@"', [SIGN, fwd(join(d, 'dist'))], semSegredo);
      expect(s.status, s.err).toBe(0);
      expect(existsSync(join(d, 'dist/install.sh.asc'))).toBe(true);

      expect(ci(['limpar-chave'], e).status).toBe(0);
      expect(existe(e)).toBe(false);
      expect(ci(['limpar-chave'], e).status).toBe(0); // repetir não falha

      expect(ci(['conferir-binarios', fwd(d)]).status).toBe(0);
      appendFileSync(join(d, 'dist/advisor-agent_linux_arm64'), 'x');
      expect(ci(['conferir-binarios', fwd(d)]).err).toMatch(/mudou depois do build/);
    });

    it.each([
      ['mestra junto', () => ({ ADVISOR_GPG_SUBKEY: comMestra }), /MESTRA veio junto/],
      ['senha errada', () => ({ ADVISOR_GPG_SUBKEY_PASSPHRASE: 'outra' }), /não assina/],
      ['fingerprint de outra', () => ({ ADVISOR_GPG_KEY_FPR: 'A'.repeat(40) }), /não é a de/],
      ['outra subchave', () => ({ ADVISOR_GPG_SIGNING_SUBKEY: 'A'.repeat(40) }), /SIGNING_SUBKEY/],
      ['texto cortado', () => ({ ADVISOR_GPG_SUBKEY: 'x' }), /BEGIN e END/],
    ])('recusa %s e apaga a pasta', (_nome, extra, erro) => {
      const e = env(extra());
      const r = ci(['importar-chave'], e);
      expect(r.status).not.toBe(0);
      expect(r.err).toMatch(erro);
      expect(r.out + r.err).not.toContain(SENHA);
      expect(existe(e)).toBe(false);
    });

    it('recusa segredo ausente e pasta que já existe (sem apagá-la)', () => {
      expect(ci(['importar-chave'], env({ ADVISOR_GPG_SUBKEY: '' })).err).toMatch(/ausente/);
      const e = env({ GNUPGHOME: `${base}/off` });
      expect(ci(['importar-chave'], e).err).toMatch(/já existe/);
      expect(ci(['limpar-chave'], e).status).toBe(0);
      expect(existe(e)).toBe(true);
    });
  });
});
