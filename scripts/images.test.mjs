// Regras das imagens de produção e do compose de staging (E01-25), verificadas sem Docker.
// O vm-test.sh confere o mesmo nas imagens reais.
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = resolve(fileURLToPath(import.meta.url), '..', '..');
const read = (p) => readFileSync(join(root, p), 'utf8');
const APPS = ['api', 'worker', 'app', 'marketing'];

describe('Dockerfiles de produção', () => {
  for (const app of APPS) {
    describe(app, () => {
      const file = read(`apps/${app}/Dockerfile`);

      it('Node em versão exata (x.y.z), não só a major', () => {
        expect(file).toMatch(/^ARG NODE_IMAGE=node:\d+\.\d+\.\d+-(slim|alpine)$/m);
      });

      it('pnpm na versão do packageManager e lockfile congelado', () => {
        expect(file).toContain('"packageManager": "pnpm@');
        expect(file).toContain('pnpm install --frozen-lockfile');
      });

      it('rótulos OCI de versão, commit e data', () => {
        for (const label of ['version', 'revision', 'created', 'title']) {
          expect(file).toContain(`org.opencontainers.image.${label}=`);
        }
      });

      it('runtime com usuário sem privilégio', () => {
        const runtime = file.slice(file.lastIndexOf('FROM '));
        expect(runtime).toMatch(/^USER node$/m);
      });
    });
  }

  it('a versão do Node é a mesma nas quatro imagens', () => {
    const versions = APPS.map(
      (a) => read(`apps/${a}/Dockerfile`).match(/^ARG NODE_IMAGE=node:(\d+\.\d+\.\d+)-/m)?.[1],
    );
    expect(new Set(versions).size).toBe(1);
  });
});

describe('build das imagens com cache (T-118)', () => {
  for (const app of APPS) {
    describe(app, () => {
      const file = read(`apps/${app}/Dockerfile`);
      const runtime = file.slice(file.lastIndexOf('FROM '));
      const build = file.slice(file.indexOf('AS build'), file.lastIndexOf('FROM '));

      it('instala as dependências só com os package.json e o lockfile, antes do código', () => {
        const deps = file.slice(file.indexOf('AS deps'), file.indexOf('AS build'));
        expect(file).toMatch(/^FROM base AS manifests$/m);
        expect(deps).toContain('COPY --from=manifests /out/ ./');
        expect(deps).toContain('pnpm install --frozen-lockfile');
        expect(deps).not.toMatch(/^COPY \. \.$/m);
        expect(file).toMatch(/^FROM deps AS build$/m);
        expect(build).toMatch(/^COPY \. \.$/m);
      });

      it('só caches do BuildKit (nunca secret ou ssh) e o store do pnpm fora das camadas', () => {
        const mounts = [...file.matchAll(/--mount=([^\s\\]+)/g)].map((m) => m[1]);
        expect(mounts.length).toBeGreaterThan(0);
        for (const m of mounts) expect(m).toMatch(/^type=cache,id=advisor-[a-z-]+,target=\//);
        expect(file).toContain('--store-dir /pnpm/store');
      });

      it('imagem final sem pnpm, caches nem ferramentas de build', () => {
        expect(runtime).not.toMatch(/--mount|pnpm|npm install|apk add|apt-get/);
        for (const from of runtime.matchAll(/COPY --from=(\S+)/g)) expect(from[1]).toBe('build');
      });
    });
  }

  it('docs, agent, scripts e infra fora do contexto; o mesmo .dockerignore nos três arquivos', () => {
    const body = (p) =>
      read(p)
        .split('\n')
        .filter((l) => l && !l.startsWith('#'))
        .join('\n');
    const root = body('.dockerignore');
    expect(body('apps/app/Dockerfile.dockerignore')).toBe(root);
    expect(body('apps/marketing/Dockerfile.dockerignore')).toBe(root);
    const lines = root.split('\n');
    for (const p of [
      'docs',
      'agent',
      'scripts',
      'infrastructure',
      '.git',
      '**/.env',
      '**/.env.*',
    ]) {
      expect(lines).toContain(p);
    }
    // apps/*/scripts (wrapper do Next) precisa continuar no contexto.
    expect(lines).not.toContain('**/scripts');
  });

  it('build-images.sh exige BuildKit; vm-test compila em grupos antes do up', () => {
    expect(read('scripts/build-images.sh')).toMatch(/^export DOCKER_BUILDKIT=1$/m);
    const vm = read('scripts/vm-test.sh');
    expect(vm).not.toContain('up -d --build');
    expect(vm).toMatch(/VM_TEST_BUILD_GROUPS:-api,worker app marketing/);
  });
});

describe('compose de staging', () => {
  const compose = read('infrastructure/docker/compose.staging.yml');
  const services = compose
    .slice(compose.indexOf('\nservices:'), compose.indexOf('\nnetworks:'))
    .split(/\n(?=  [a-z][\w-]*:\n)/)
    .slice(1)
    .map((block) => ({ name: block.match(/^ {2}([\w-]+):/)[1], block }));

  it('tem os serviços esperados', () => {
    expect(services.map((s) => s.name).sort()).toEqual(
      [
        'api',
        'app',
        'marketing',
        'migrate',
        'redis',
        'traefik',
        'victoriametrics',
        'worker',
      ].sort(),
    );
  });

  it('nenhum build: só imagens prontas', () => {
    expect(compose).not.toMatch(/^\s+build:/m);
  });

  it('imagens próprias pela tag do commit; de terceiros com versão obrigatória', () => {
    for (const { name, block } of services) {
      const image = block.match(/^ {4}image: (.+)$/m)?.[1];
      expect(image, name).toBeDefined();
      expect(image, name).toMatch(/^advisor-[a-z]+:\$\{ADVISOR_VERSION:\?|^\$\{[A-Z_]+_IMAGE:\?/);
      expect(image, name).not.toContain('latest');
    }
  });

  it('todo serviço herda o endurecimento (read-only, sem capabilities, no-new-privileges)', () => {
    expect(compose).toMatch(/x-hardening: &hardening\n {2}read_only: true\n {2}cap_drop: \[ALL\]/);
    expect(compose).toContain("security_opt: ['no-new-privileges:true']");
    for (const { name, block } of services) {
      expect(block, name).toMatch(/<<: (\*hardening|\[\*hardening)/);
    }
  });

  it('só o Traefik publica porta, e só em localhost', () => {
    for (const { name, block } of services) {
      if (name === 'traefik') {
        const ports = block.match(/^ {4}ports:\n((?: {6}.*\n)+)/m)?.[1] ?? '';
        const published = ports.split('\n').filter((l) => l.trim().startsWith('- '));
        expect(published).toHaveLength(2);
        for (const port of published) expect(port).toMatch(/:-127\.0\.0\.1:\d+\}:/);
      } else {
        expect(block, name).not.toMatch(/^ {4}ports:/m);
      }
    }
  });

  it('nenhum serviço alcança o Docker do servidor, nem no staging nem no que está no ar (T-184)', () => {
    for (const text of [compose, read('infrastructure/docker/compose.dev.yml')]) {
      expect(text).not.toMatch(/docker\.sock|providers\.docker|traefik\.enable|privileged: true/);
      expect(text).toContain('--providers.file.directory=/etc/traefik/dynamic');
    }
  });
});

describe('instaladores do agente servidos pela api (D-15)', () => {
  for (const file of ['compose.dev.yml', 'compose.staging.yml']) {
    it(`${file}: diretório montado só leitura, variáveis repassadas, padrão desligado`, () => {
      const compose = read(`infrastructure/docker/${file}`);
      const start = compose.indexOf('\n  api:\n');
      const end = compose.indexOf('\n  worker:\n', start);
      const api = compose.slice(start, end > start ? end : undefined);
      expect(api).toContain('AGENT_INSTALLER_AVAILABLE: ${AGENT_INSTALLER_AVAILABLE:-false}');
      expect(api).toContain('AGENT_INSTALLER_TARGETS: ${AGENT_INSTALLER_TARGETS:-all}');
      expect(api).toContain('AGENT_INSTALLER_DIR: /srv/agent-installer');
      expect(api).toMatch(
        / {6}- type: bind\n {8}source: \$\{AGENT_INSTALLER_HOST_DIR:-\.\/agent-installer\}\n {8}target: \/srv\/agent-installer\n {8}read_only: true\n {8}bind: \{ create_host_path: false \}\n/,
      );
    });
  }

  it('o diretório padrão existe no repositório e nunca versiona os scripts', () => {
    expect(read('infrastructure/docker/agent-installer/README.md')).toContain('só leitura');
    expect(read('infrastructure/docker/agent-installer/.gitignore').split('\n')).toEqual(
      expect.arrayContaining(['install.sh', 'install.sh.asc', 'install.ps1']),
    );
  });
});
