import { createLogger, FixedClock } from '@advisor/core';
import {
  EntitlementService,
  pilotPolicyFromConfig,
  StaticPolicySource,
} from '@advisor/entitlements';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import {
  IngestionService,
  MemoryCounterStore,
  MemoryMetricsWriter,
  MemorySeriesLimiter,
} from './index';

const ORG = '0193f6c2-0000-7000-8000-00000000000a';
const agent = { agentId: '0193f6c2-0000-7000-8000-0000000000a1', orgId: ORG };
const INSTANCE = '0193f6a0-1111-7222-8333-444455556666';
const OTHER = '0193f6a0-1111-7222-8333-999999999999';
const AT = '2026-12-20T14:00:00Z';
const CONSENT = '0193f6c2-7a1b-7c3d-8e4f-0000000000c1';

function setup(consentInForce = true) {
  const calls: { text: string; params: unknown[] }[] = [];
  const logs: string[] = [];
  const client = {
    query: async (text: string, params: unknown[] = []) => {
      calls.push({ text, params });
      if (/FROM query_text_consents/.test(text)) {
        return { rows: consentInForce && params[2] === CONSENT ? [{ instance_id: INSTANCE }] : [] };
      }
      if (/deleted_at IS NOT NULL/.test(text)) return { rows: [] };
      if (/INSERT INTO ingestion_batches/.test(text)) return { rows: [{ batch_id: params[1] }] };
      if (/^SELECT[^]*FROM database_instances/.test(text)) {
        return {
          rows: [
            {
              id: INSTANCE,
              engine: 'postgresql',
              environment: 'production',
              created_at: new Date(AT),
            },
          ],
        };
      }
      return { rows: [] };
    },
    release: () => undefined,
  };
  const clock = new FixedClock('2026-12-20T14:01:00Z');
  const service = new IngestionService({
    pool: { connect: async () => client } as unknown as pg.Pool,
    clock,
    logger: createLogger({
      name: 'teste',
      level: 'trace',
      destination: { write: (l: string) => void logs.push(l) },
    } as never),
    entitlements: new EntitlementService(new StaticPolicySource(pilotPolicyFromConfig(undefined))),
    writer: new MemoryMetricsWriter(),
    counters: new MemoryCounterStore(() => clock.now().getTime()),
    series: new MemorySeriesLimiter(),
  });
  const did = (re: RegExp) => calls.filter((c) => re.test(c.text));
  const stored = () => did(/INSERT INTO query_texts/);
  return { service, did, stored, logs, calls };
}

const text = (queryId: string, value: string | null, database = 'erp') => ({
  database,
  queryId,
  text: value,
});
const batch = (texts: unknown[], over = {}) => ({
  schemaVersion: 1,
  batchId: '0193f6c3-aaaa-7bbb-8ccc-dddddddddddd',
  sentAt: AT,
  agentVersion: '0.5.0',
  items: [],
  queryTexts: [{ instanceRef: INSTANCE, consentId: CONSENT, texts, ...over }],
});

describe('ingestão do texto das consultas (D-25, T-179)', () => {
  it('grava o texto limpo, com a organização da assinatura; não conta como amostra', async () => {
    const { service, stored, logs } = setup();
    const res = await service.ingest(
      agent,
      batch([text('42', 'SELECT nome FROM clientes WHERE id = ?'), text('43', null)]),
    );
    expect(res).toMatchObject({ samples: 0, droppedSamples: 0 });
    expect(stored()).toHaveLength(1);
    expect(stored()[0]!.params.slice(0, 5)).toEqual([
      INSTANCE,
      ORG,
      ['erp', 'erp'],
      ['42', '43'],
      ['SELECT nome FROM clientes WHERE id = ?', null],
    ]);
    expect(logs.join('')).not.toContain('clientes');
  });

  it('texto em que sobrou valor fica só com o identificador, e o valor não vai para lugar nenhum', async () => {
    const { service, calls, stored, logs } = setup();
    await service.ingest(
      agent,
      batch([
        text('1', "SELECT nome FROM clientes WHERE nome = 'Zulmira'"),
        text('2', 'SELECT nome FROM clientes WHERE cpf = 98765432100'),
        text('3', 'SELECT nome FROM clientes -- Zulmira'),
        text('4', 'SELECT 1 FROM Zulmira98765432100'),
        text('5', 'SELECT nome FROM clientes WHERE id = $1'),
      ]),
    );
    expect(stored()[0]!.params[4]).toEqual([
      null,
      null,
      null,
      null,
      'SELECT nome FROM clientes WHERE id = $1',
    ]);
    const everything = JSON.stringify(calls) + logs.join('');
    expect(everything).not.toMatch(/Zulmira|98765432100/);
    expect(logs.join('')).toContain('recusado na conferência');
  });

  it('sem consentimento em vigor, ou com o id de outro, o lote é aceito e nada é gravado', async () => {
    for (const [inForce, consentId] of [
      [false, CONSENT],
      [true, OTHER],
    ] as const) {
      const { service, stored, logs } = setup(inForce);
      await service.ingest(agent, batch([text('42', 'SELECT nome FROM clientes')], { consentId }));
      expect(stored()).toHaveLength(0);
      expect(logs.join('')).not.toContain('clientes');
    }
  });

  it('banco que não é do agente recusa o lote', async () => {
    const { service, stored } = setup();
    await expect(
      service.ingest(agent, batch([text('42', 'SELECT nome FROM t')], { instanceRef: OTHER })),
    ).rejects.toMatchObject({ code: 'TELEMETRY_UNKNOWN_INSTANCE' });
    expect(stored()).toHaveLength(0);
  });

  it('o erro de um lote fora do contrato não repete o texto', async () => {
    const { service, logs } = setup();
    const bad = batch([{ ...text('42', "SELECT 'Zulmira'"), user: 'joao' }]);
    const err = await service.ingest(agent, bad).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'TELEMETRY_INVALID' });
    expect(JSON.stringify(err) + String(err) + logs.join('')).not.toMatch(/Zulmira|joao/);
  });

  it('identificador repetido no lote e nome de banco com caractere de controle não derrubam', async () => {
    const { service, stored } = setup();
    await service.ingest(
      agent,
      batch([text('42', null), text('42', 'SELECT nome FROM t'), text('43', null, 'a\u0000b')]),
    );
    expect(stored()[0]!.params.slice(3, 5)).toEqual([['42'], ['SELECT nome FROM t']]);
  });

  it('consulta que volta nas estatísticas renova o prazo do texto', async () => {
    const { service, did } = setup();
    await service.ingest(agent, {
      ...batch([]),
      queryTexts: undefined,
      items: [
        {
          instanceRef: INSTANCE,
          collector: 'postgresql.query_stats',
          collectedAt: AT,
          metrics: [
            {
              name: 'db_statement_executions',
              type: 'gauge',
              value: 4,
              unit: 'count',
              labels: { database: 'erp', query_id: '42' },
            },
          ],
        },
      ],
    });
    const touched = did(/UPDATE query_texts/);
    expect(touched).toHaveLength(1);
    expect(touched[0]!.params.slice(0, 4)).toEqual([INSTANCE, ORG, ['erp'], ['42']]);
  });
});
