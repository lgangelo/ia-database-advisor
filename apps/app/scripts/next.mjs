// Roda o CLI do Next com a telemetria desligada em qualquer SO.
// Sem isso, `next build`/`next dev` enviam estatísticas anônimas para telemetry.nextjs.org
// (domínio da Vercel), bloqueado em redes corporativas e desnecessário para nós.
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const nextBin = require.resolve('next/dist/bin/next');
const result = spawnSync(process.execPath, [nextBin, ...process.argv.slice(2)], {
  stdio: 'inherit',
  env: { ...process.env, NEXT_TELEMETRY_DISABLED: '1', DO_NOT_TRACK: '1' },
});
process.exit(result.status ?? 1);
