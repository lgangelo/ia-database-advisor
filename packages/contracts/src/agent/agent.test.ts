import { createHash, createHmac } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  agentCanonicalString,
  agentMessageSchemas,
  buildAgentJsonSchemas,
  countSamples,
  formatAgentAuthorization,
  parseAgentAuthorization,
  serializeAgentJsonSchema,
  telemetryBatchSchema,
  type AgentMessageName,
} from './index';
import { validateMetricCardinality, validateMetricSample } from '../metrics';

const pkgRoot = join(__dirname, '..', '..');
const fixturesDir = join(pkgRoot, 'fixtures', 'agent');
const schemasDir = join(pkgRoot, 'schemas', 'agent');
const names = Object.keys(agentMessageSchemas) as AgentMessageName[];

/** `next`: formato novo (T-121) que o agente Go ainda não lê; vai para `valid` quando ele ler. */
function fixtures(kind: 'valid' | 'invalid' | 'next', name: AgentMessageName): [string, unknown][] {
  const dir = join(fixturesDir, kind, name);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .map((f) => [f, JSON.parse(readFileSync(join(dir, f), 'utf8')) as unknown]);
}

describe('contrato do agente — JSON Schema gerado (E09-01)', () => {
  it('os arquivos commitados são exatamente o que o zod gera (rode generate:agent-schemas)', () => {
    const generated = buildAgentJsonSchemas();
    const onDisk = readdirSync(schemasDir).filter((f) => f.endsWith('.schema.json'));
    expect(onDisk.sort()).toEqual(names.map((n) => `${n}.schema.json`).sort());
    for (const name of names) {
      const file = readFileSync(join(schemasDir, `${name}.schema.json`), 'utf8');
      expect(file, name).toBe(serializeAgentJsonSchema(generated[name]));
    }
  });

  it('nenhum pattern usa lookahead/lookbehind (o Go valida com RE2)', () => {
    const text = JSON.stringify(buildAgentJsonSchemas());
    expect(text).not.toMatch(/\(\?[=!<]/);
  });

  it('rótulos reservados aparecem como not.enum no JSON Schema', () => {
    const text = JSON.stringify(buildAgentJsonSchemas()['telemetry-batch']);
    expect(text).toContain('"not":{"enum":["organization_id"');
    expect(text).toContain('"maxProperties":16');
  });
});

describe('contrato do agente — fixtures compartilhadas', () => {
  for (const name of names) {
    it(`${name}: toda fixture válida passa`, () => {
      const list = fixtures('valid', name);
      expect(list.length).toBeGreaterThan(0);
      for (const [file, data] of list) {
        const result = agentMessageSchemas[name].safeParse(data);
        expect(result.success, `${name}/${file}: ${JSON.stringify(result.error?.issues)}`).toBe(
          true,
        );
      }
    });

    it(`${name}: toda fixture inválida é recusada`, () => {
      const list = fixtures('invalid', name);
      expect(list.length).toBeGreaterThan(0);
      for (const [file, data] of list) {
        expect(agentMessageSchemas[name].safeParse(data).success, `${name}/${file}`).toBe(false);
      }
    });
  }

  it('next: lotes com a lista host e config com hostMetrics passam (T-121)', () => {
    for (const name of ['telemetry-batch', 'config-response'] as const) {
      const list = fixtures('next', name);
      expect(list.length, name).toBeGreaterThan(0);
      for (const [file, data] of list) {
        const r = agentMessageSchemas[name].safeParse(data);
        expect(r.success, `${name}/${file}: ${JSON.stringify(r.error?.issues)}`).toBe(true);
      }
    }
  });

  it('next: toda amostra host das fixtures cumpre o catálogo (escopo host)', () => {
    for (const [file, data] of fixtures('next', 'telemetry-batch')) {
      const batch = telemetryBatchSchema.parse(data);
      for (const item of batch.host ?? []) {
        expect(validateMetricCardinality(item.metrics), file).toEqual([]);
        for (const m of item.metrics)
          expect(validateMetricSample(m, 'host'), `${file} ${m.name}`).toEqual([]);
      }
    }
  });

  it('o total de itens soma items e host; o de amostras também', () => {
    const [, data] = fixtures('next', 'telemetry-batch').find(
      ([f]) => f === 'banco-e-servidor.json',
    )!;
    const batch = telemetryBatchSchema.parse(data);
    expect(countSamples(batch)).toBe(1 + 4);
    const item = batch.host![0]!;
    const many = { ...batch, items: [], host: Array.from({ length: 501 }, () => item) };
    expect(telemetryBatchSchema.safeParse(many).success).toBe(false);
    const split = {
      ...batch,
      items: Array.from({ length: 250 }, () => batch.items[0]!),
      host: Array.from({ length: 251 }, () => item),
    };
    expect(telemetryBatchSchema.safeParse(split).success).toBe(false);
    expect(telemetryBatchSchema.safeParse({ ...split, host: split.host.slice(1) }).success).toBe(
      true,
    );
  });

  it('conta as amostras do lote (limite aplicado pelo servidor)', () => {
    const batch = fixtures('valid', 'telemetry-batch').find(
      ([f]) => f === 'sqlserver-sessoes.json',
    )![1];
    expect(countSamples(telemetryBatchSchema.parse(batch))).toBe(2);
  });
});

interface Vector {
  name: string;
  method: string;
  target: string;
  timestamp: string;
  nonce: string;
  bodyBase64: string;
  bodySha256Hex: string;
  canonical: string;
  signature: string;
  authorization: string;
}

describe('assinatura ADV1-HMAC-SHA256 — vetores compartilhados com o Go', () => {
  const file = JSON.parse(readFileSync(join(fixturesDir, 'hmac', 'v1-vectors.json'), 'utf8')) as {
    agentId: string;
    secret: string;
    vectors: Vector[];
  };
  const key = Buffer.from(file.secret, 'base64url');

  for (const v of file.vectors) {
    it(v.name, () => {
      const body = Buffer.from(v.bodyBase64, 'base64');
      const bodySha256Hex = createHash('sha256').update(body).digest('hex');
      expect(bodySha256Hex).toBe(v.bodySha256Hex);
      const canonical = agentCanonicalString({ ...v, bodySha256Hex });
      expect(canonical).toBe(v.canonical);
      const signature = createHmac('sha256', key).update(canonical).digest('base64url');
      expect(signature).toBe(v.signature);
      expect(formatAgentAuthorization(file.agentId, signature)).toBe(v.authorization);
      expect(parseAgentAuthorization(v.authorization)).toEqual({
        agentId: file.agentId,
        signature,
      });
    });
  }

  it('recusa cabeçalhos malformados', () => {
    expect(parseAgentAuthorization(undefined)).toBeNull();
    expect(parseAgentAuthorization('Bearer abc')).toBeNull();
    expect(parseAgentAuthorization('Agent não-uuid.' + 'a'.repeat(43))).toBeNull();
    expect(parseAgentAuthorization(`Agent ${file.agentId}.curta`)).toBeNull();
    expect(parseAgentAuthorization(`Agent ${file.agentId}`)).toBeNull();
  });
});
