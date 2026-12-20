// Gera packages/contracts/schemas/agent/*.schema.json a partir dos schemas zod (DECISIONS T-30).
// Uso: pnpm --filter @advisor/contracts generate:agent-schemas (roda o build antes).
// O teste "JSON Schema commitado = gerado" falha se alguém esquecer de rodar este script.
import { mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const { buildAgentJsonSchemas, serializeAgentJsonSchema } = require(join(root, 'dist/index.js'));

const outDir = join(root, 'schemas', 'agent');
mkdirSync(outDir, { recursive: true });
for (const file of readdirSync(outDir)) {
  if (file.endsWith('.schema.json')) rmSync(join(outDir, file));
}
const schemas = buildAgentJsonSchemas();
for (const [name, schema] of Object.entries(schemas)) {
  writeFileSync(join(outDir, `${name}.schema.json`), serializeAgentJsonSchema(schema));
}
console.log(`${Object.keys(schemas).length} schemas gravados em ${outDir}`);
