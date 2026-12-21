/**
 * Telemetria → achado → resolução, com PostgreSQL real (papel advisor_app, RLS FORCE) e um
 * VictoriaMetrics em memória atrás do MetricsQueryService. Roda na VM (pnpm test:integration).
 */
import { createLogger, newId } from '@advisor/core';
import { runMigrations, withTenant } from '@advisor/database';
import { resetSchema, testPools } from '@advisor/database/testing';
import { MemoryMetricsReader, MetricsQueryService, type VmExportLine } from '@advisor/telemetry';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DiagnosticsEvaluator } from './evaluator';
import { FindingsService } from './findings.service';
import { DEFAULT_RULE_SET } from './rules';

const { migrator, app } = testPools();
const user = newId();
const orgA = newId();
const orgB = newId();
const agentA = newId();
const instA = newId();
const MIN = 60_000;
const T0 = Date.UTC(2026, 11, 20, 12, 0, 0);

async function seedOrg(orgId: string, slug: string, agentId?: string, instanceId?: string) {
  await withTenant(app, { orgId, userId: user }, async ({ client }) => {
    await client.query(
      'INSERT INTO organizations (id, name, slug, created_by) VALUES ($1, $2, $2, $3)',
      [orgId, slug, user],
    );
    if (!agentId || !instanceId) return;
    await client.query(
      `INSERT INTO agents (id, organization_id, name, os, created_by, enrolled_at, last_heartbeat)
       VALUES ($1, $2, 'Servidor', 'linux', $3, now(), $4)`,
      [
        agentId,
        orgId,
        user,
        JSON.stringify({
          collectors: [{ id: 'postgresql.sessions', instanceRef: instanceId, state: 'ok' }],
        }),
      ],
    );
    await client.query(
      `INSERT INTO database_instances (id, organization_id, agent_id, name, engine, environment,
         collection_interval_seconds, created_by)
       VALUES ($1, $2, $3, 'Banco A', 'postgresql', 'production', 60, $4)`,
      [instanceId, orgId, agentId, user],
    );
  });
}

/** Série de db_up a cada minuto, de `from` até `to` (inclusive), no valor dado. */
function upSeries(orgId: string, instanceId: string, from: number, to: number, v: number) {
  const timestamps: number[] = [];
  for (let t = from; t <= to; t += MIN) timestamps.push(t);
  const labels = {
    __name__: 'db_up',
    organization_id: orgId,
    agent_id: agentA,
    instance_id: instanceId,
    collector: 'postgresql.sessions',
  };
  return { metric: labels, timestamps, values: timestamps.map(() => v) } as VmExportLine;
}

const reader = new MemoryMetricsReader();
let evaluator: DiagnosticsEvaluator;
const findings = () => new FindingsService({ pool: app });

beforeAll(async () => {
  await resetSchema(migrator);
  await runMigrations(migrator);
  await app.query("INSERT INTO users (id, email, name, password_hash) VALUES ($1, $2, 'U', 'x')", [
    user,
    'diag@exemplo.test',
  ]);
  await seedOrg(orgA, 'org-a', agentA, instA);
  await seedOrg(orgB, 'org-b');
  evaluator = new DiagnosticsEvaluator({
    pool: app,
    metrics: new MetricsQueryService({ pool: app, reader }),
    ruleSet: DEFAULT_RULE_SET,
    logger: createLogger({ name: 'teste', level: 'silent' }),
  });
});

afterAll(async () => {
  await app.end();
  await migrator.end();
});

describe('avaliação com PostgreSQL real', () => {
  it('banco fora do ar vira achado NEW com evidências; repetir a janela não conta de novo', async () => {
    reader.lines = [
      upSeries(orgA, instA, T0 - 15 * MIN, T0 - 5 * MIN, 1),
      upSeries(orgA, instA, T0 - 4 * MIN, T0, 0),
    ];
    const out = await evaluator.evaluateInstance(orgA, instA, T0);
    expect(out).toMatchObject({ status: 'evaluated', opened: 1 });
    await evaluator.evaluateInstance(orgA, instA, T0);

    const list = await findings().list(orgA, { state: 'open', limit: 50, offset: 0 });
    expect(list.total).toBe(1);
    const f = list.items[0]!;
    expect(f).toMatchObject({
      ruleId: 'DB-001',
      status: 'NEW',
      severity: 'CRITICAL',
      occurrences: 1,
    });
    const detail = await findings().get(orgA, f.id);
    expect(detail.evidence.map((e) => [e.role, e.ref, e.kind])).toEqual([
      ['detected', 'E1', 'series'],
      ['detected', 'E2', 'threshold'],
    ]);
    expect(detail.params.minDownMs).toEqual({ value: 60_000, provisional: true });
  });

  it('detectado de novo na janela seguinte → OPEN; outra organização não enxerga', async () => {
    reader.lines = [
      upSeries(orgA, instA, T0 - 15 * MIN, T0 - 5 * MIN, 1),
      upSeries(orgA, instA, T0 - 4 * MIN, T0 + MIN, 0),
    ];
    await evaluator.evaluateInstance(orgA, instA, T0 + MIN);
    const [f] = (await findings().list(orgA, { state: 'open', limit: 50, offset: 0 })).items;
    expect(f).toMatchObject({ status: 'OPEN', occurrences: 2 });

    expect((await findings().list(orgB, { state: 'all', limit: 50, offset: 0 })).total).toBe(0);
    await expect(findings().get(orgB, f!.id)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    // O escopo de métricas também barra: banco de A pedido pela organização B.
    await expect(evaluator.evaluateInstance(orgB, instA, T0)).resolves.toMatchObject({
      status: 'skipped',
    });
  });

  it('janela inteira com db_up = 1 resolve com evidência de resolução', async () => {
    const end = T0 + 30 * MIN;
    reader.lines = [upSeries(orgA, instA, end - 15 * MIN, end, 1)];
    const out = await evaluator.evaluateInstance(orgA, instA, end);
    expect(out).toMatchObject({ resolved: 1 });
    const resolved = await findings().list(orgA, { state: 'resolved', limit: 50, offset: 0 });
    const detail = await findings().get(orgA, resolved.items[0]!.id);
    expect(detail.status).toBe('RESOLVED');
    expect(detail.evidence.at(-1)).toMatchObject({ role: 'resolved', kind: 'resolution' });
    expect(detail.evidence.at(-1)?.description).toContain('db_up = 1 em todas as amostras');
  });

  it('sem dados não resolve nada', async () => {
    reader.lines = [
      upSeries(orgA, instA, T0 + 40 * MIN, T0 + 44 * MIN, 0),
      upSeries(orgA, instA, T0 + 45 * MIN, T0 + 45 * MIN, 0),
    ];
    await evaluator.evaluateInstance(orgA, instA, T0 + 45 * MIN);
    reader.lines = [];
    const out = await evaluator.evaluateInstance(orgA, instA, T0 + 46 * MIN);
    expect(out).toMatchObject({ resolved: 0 });
    expect((await findings().counts(orgA)).open).toBeGreaterThan(0);
  });

  it('status manual: reconhecer é auditado; resolvido não volta', async () => {
    const [open] = (await findings().list(orgA, { state: 'open', limit: 50, offset: 0 })).items;
    const done = await findings().updateStatus({ orgId: orgA, userId: user }, open!.id, {
      status: 'ACKNOWLEDGED',
    });
    expect(done.status).toBe('ACKNOWLEDGED');
    const { rows } = await withTenant(app, { orgId: orgA }, ({ client }) =>
      client.query("SELECT metadata FROM audit_logs WHERE action = 'finding.status_changed'"),
    );
    expect(rows[0].metadata).toMatchObject({ from: 'NEW', to: 'ACKNOWLEDGED' });
    const [resolved] = (await findings().list(orgA, { state: 'resolved', limit: 50, offset: 0 }))
      .items;
    await expect(
      findings().updateStatus({ orgId: orgA, userId: user }, resolved!.id, { status: 'OPEN' }),
    ).rejects.toMatchObject({ code: 'FINDING_STATUS_INVALID' });
  });

  it('o papel da aplicação não altera nem apaga evidências', async () => {
    await expect(
      withTenant(app, { orgId: orgA }, ({ client }) =>
        client.query("UPDATE finding_evidences SET description = 'x'"),
      ),
    ).rejects.toThrow();
    await expect(
      withTenant(app, { orgId: orgA }, ({ client }) =>
        client.query('DELETE FROM finding_evidences'),
      ),
    ).rejects.toThrow();
  });

  it('agenda: só bancos de agentes instalados em organizações ativas', async () => {
    const { rows } = await app.query(
      'SELECT organization_id, instance_id FROM advisor.instances_due_for_evaluation()',
    );
    expect(rows).toEqual([{ organization_id: orgA, instance_id: instA }]);
  });
});
