// Roda o turbo com toda telemetria desligada, em qualquer SO.
// Turborepo e Next.js (ferramentas da Vercel) enviam estatísticas anônimas por padrão para
// domínios da Vercel (telemetry.vercel.com, telemetry.nextjs.org), bloqueados na rede
// corporativa. As variáveis são herdadas por todos os comandos que o turbo dispara
// (next build, next typegen etc.).
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

export const NO_TELEMETRY_ENV = {
  TURBO_TELEMETRY_DISABLED: '1',
  NEXT_TELEMETRY_DISABLED: '1',
  DO_NOT_TRACK: '1',
};

const require = createRequire(import.meta.url);
const turboBin = join(dirname(require.resolve('turbo/package.json')), 'bin', 'turbo');
const result = spawnSync(process.execPath, [turboBin, ...process.argv.slice(2)], {
  stdio: 'inherit',
  env: { ...process.env, ...NO_TELEMETRY_ENV },
});
process.exit(result.status ?? 1);
