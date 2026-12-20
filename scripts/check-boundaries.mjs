// Verifica as fronteiras entre pacotes a partir das dependências declaradas.
// O pnpm já impede importar o que não está declarado; aqui validamos a declaração.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ALLOWED, SCOPE } from './boundaries.mjs';

function readPackages(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && existsSync(join(dir, d.name, 'package.json')))
    .map((d) => ({
      folder: d.name,
      pkg: JSON.parse(readFileSync(join(dir, d.name, 'package.json'), 'utf8')),
    }));
}

function internalDeps(pkg) {
  const all = { ...pkg.dependencies, ...pkg.devDependencies, ...pkg.peerDependencies };
  return Object.keys(all)
    .filter((n) => n.startsWith(SCOPE))
    .map((n) => n.slice(SCOPE.length));
}

export function checkBoundaries(rootDir, allowed = ALLOWED) {
  const errors = [];
  const packages = readPackages(join(rootDir, 'packages'));
  const apps = readPackages(join(rootDir, 'apps'));
  const appNames = new Set(apps.map((a) => a.pkg.name));

  for (const { folder, pkg } of packages) {
    if (pkg.name !== `${SCOPE}${folder}`) {
      errors.push(
        `packages/${folder}: o nome deve ser ${SCOPE}${folder} (encontrado: ${pkg.name})`,
      );
    }
    const rule = allowed[folder];
    if (!rule) {
      errors.push(
        `packages/${folder}: pacote fora da matriz de fronteiras (scripts/boundaries.mjs)`,
      );
      continue;
    }
    for (const dep of internalDeps(pkg)) {
      if (appNames.has(`${SCOPE}${dep}`) || dep.startsWith('app')) {
        errors.push(`packages/${folder}: pacotes não podem depender de apps (${SCOPE}${dep})`);
      } else if (!rule.includes(dep)) {
        errors.push(`packages/${folder}: dependência proibida em ${SCOPE}${dep}`);
      }
    }
  }
  for (const { folder, pkg } of apps) {
    for (const dep of internalDeps(pkg)) {
      if (appNames.has(`${SCOPE}${dep}`)) {
        errors.push(`apps/${folder}: apps não podem depender de outros apps (${SCOPE}${dep})`);
      }
    }
  }
  return errors;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = resolve(fileURLToPath(import.meta.url), '..', '..');
  const errors = checkBoundaries(root);
  if (errors.length) {
    process.stderr.write(
      `Fronteiras entre pacotes violadas:\n${errors.map((e) => `  - ${e}`).join('\n')}\n`,
    );
    process.exit(1);
  }
  process.stdout.write('Fronteiras entre pacotes: OK\n');
}
