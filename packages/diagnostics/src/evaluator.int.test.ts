/**
 * Telemetria → achado → resolução, com PostgreSQL real (papel advisor_app, RLS FORCE) e um
 * VictoriaMetrics em memória atrás do MetricsQueryService. Roda na VM (pnpm test:integration).
 */
import { AppError, createLogger, newId } from '@advisor/core';
import { purgeClosedOrganizations, runMigrations, withTenant } from '@advisor/database';
import { resetSchema, testPools, watchPlans } from '@advisor/database/testing';
import { MemoryMetricsReader, MetricsQueryService, type VmExportLine } from '@advisor/telemetry';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DiagnosticsEvaluator } from './evaluator';
import { FindingsService } from './findings.service';
import { TechnicalReportService } from './report';
import { DEFAULT_RULE_SET } from './rules';

const { migrator, app } = testPools();
const plans = watchPlans(app);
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
      'INSERT INTO organizations (id, name, slug, created_by) VALUES ($1, $2, $3, $4)',
      [orgId, slug, slug, user],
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

/** Contagem como dona das tabelas, sem o FORCE do RLS, numa transação desfeita (só teste). */
async function countAsOwner(sql: string, params: unknown[]): Promise<number> {
  const c = await migrator.connect();
  try {
    await c.query('BEGIN');
    for (const t of ['findings', 'finding_evidences', 'audit_logs']) {
      await c.query(`ALTER TABLE advisor.${t} NO FORCE ROW LEVEL SECURITY`);
    }
    const { rows } = await c.query<{ n: string }>(sql, params);
    return Number(rows[0]!.n);
  } finally {
    await c.query('ROLLBACK');
    c.release();
  }
}

const reader = new MemoryMetricsReader();
let evaluator: DiagnosticsEvaluator;
const findings = () => new FindingsService({ pool: plans.pool });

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
    pool: plans.pool,
    metrics: new MetricsQueryService({ pool: plans.pool, reader }),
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
    expect(detail.params.minDownMs).toEqual({ value: 60_000, provisional: false });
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
    // Este usuário não é membro da organização no teste: o nome não aparece.
    expect((await findings().get(orgA, open!.id)).statusChangedBy).toBeNull();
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

  it('papéis advisor_* não são superusuários nem ignoram RLS (senão o FORCE não valeria)', async () => {
    const { rows } = await migrator.query<{
      rolname: string;
      rolsuper: boolean;
      rolbypassrls: boolean;
    }>(
      "SELECT rolname, rolsuper, rolbypassrls FROM pg_roles WHERE rolname IN ('advisor_app', 'advisor_migrator') ORDER BY rolname",
    );
    expect(rows).toEqual([
      { rolname: 'advisor_app', rolsuper: false, rolbypassrls: false },
      { rolname: 'advisor_migrator', rolsuper: false, rolbypassrls: false },
    ]);
  });

  it('agenda: só bancos de agentes instalados em organizações ativas', async () => {
    // Agente ainda não instalado e agente revogado, cada um com um banco: ficam de fora.
    await withTenant(app, { orgId: orgA, userId: user }, async ({ client }) => {
      for (const [name, extra] of [
        ['Pendente', ''],
        ['Revogado', ', enrolled_at = now(), revoked_at = now()'],
      ] as const) {
        const agentId = newId();
        await client.query(
          "INSERT INTO agents (id, organization_id, name, os, created_by) VALUES ($1, $2, $3, 'linux', $4)",
          [agentId, orgA, name, user],
        );
        if (extra)
          await client.query(`UPDATE agents SET ${extra.slice(2)} WHERE id = $1`, [agentId]);
        await client.query(
          `INSERT INTO database_instances (id, organization_id, agent_id, name, engine, environment, created_by)
           VALUES ($1, $2, $3, $4, 'postgresql', 'production', $5)`,
          [newId(), orgA, agentId, `Banco ${name}`, user],
        );
      }
    });
    const { rows } = await app.query(
      'SELECT organization_id, instance_id FROM advisor.instances_due_for_evaluation()',
    );
    expect(rows).toEqual([{ organization_id: orgA, instance_id: instA }]);
    // Próxima página: começa depois do último banco devolvido (0014).
    const next = await app.query('SELECT 1 FROM advisor.instances_due_for_evaluation(1000, $1)', [
      instA,
    ]);
    expect(next.rows).toEqual([]);
  });

  it('RLS: sem contexto ou em outra organização não vê nem grava achados de A', async () => {
    const countIn = (orgId: string | null, table: string) =>
      orgId
        ? withTenant(app, { orgId }, ({ client }) =>
            client.query<{ n: string }>(`SELECT count(*) AS n FROM ${table}`),
          ).then((r) => Number(r.rows[0]!.n))
        : app
            .query<{ n: string }>(`SELECT count(*) AS n FROM ${table}`)
            .then((r) => Number(r.rows[0]!.n));
    expect(await countIn(orgA, 'findings')).toBeGreaterThan(0);
    expect(await countIn(orgA, 'finding_evidences')).toBeGreaterThan(0);
    // Outbox dos avisos (E14): gravado na mesma transação do achado.
    expect(await countIn(orgA, 'alert_events')).toBeGreaterThan(0);
    for (const table of ['findings', 'finding_evidences']) {
      expect(await countIn(orgB, table)).toBe(0);
      expect(await countIn(null, table)).toBe(0);
    }
    // Gravar em nome de A estando no contexto de B: barrado pelo WITH CHECK.
    await expect(
      withTenant(app, { orgId: orgB }, ({ client }) =>
        client.query(
          `INSERT INTO findings (id, organization_id, instance_id, rule_id, rule_version,
             rule_set_version, dedup_key, subject, severity, dimension, status, title, summary,
             recommendation, params, first_seen_at, last_seen_at)
           VALUES ($1, $2, $3, 'DB-001', 1, 4, 'rls-teste', 'instance', 'CRITICAL', 'disponibilidade', 'NEW',
             't', 's', 'r', '{}', now(), now())`,
          [newId(), orgA, instA],
        ),
      ),
    ).rejects.toThrow(/row-level security/);
    // E nem mudar o status de achado de A.
    const upd = await withTenant(app, { orgId: orgB }, ({ client }) =>
      client.query("UPDATE findings SET status = 'SUPPRESSED' WHERE organization_id = $1", [orgA]),
    );
    expect(upd.rowCount).toBe(0);
  });

  it('disco do servidor (T-148): um problema só para dois bancos do mesmo agente, isolado por RLS', async () => {
    const inst2 = newId();
    await withTenant(app, { orgId: orgA, userId: user }, ({ client }) =>
      client.query(
        `INSERT INTO database_instances (id, organization_id, agent_id, name, engine, environment,
           created_by, created_at)
         VALUES ($1, $2, $3, 'Banco A2', 'postgresql', 'production', $4, now() + interval '1 minute')`,
        [inst2, orgA, agentA, user],
      ),
    );
    const end = T0 + 48 * MIN;
    const host = (name: string, orgId: string, v: number): VmExportLine => {
      const timestamps = Array.from({ length: 30 }, (_, i) => end - (29 - i) * MIN);
      return {
        metric: { __name__: name, organization_id: orgId, agent_id: agentA, mount: '/dados' },
        timestamps,
        values: timestamps.map(() => v),
      };
    };
    reader.lines = [
      host('host_filesystem_available_bytes', orgA, 2 * 1024 ** 3),
      host('host_filesystem_size_bytes', orgA, 100 * 1024 ** 3),
    ];
    await evaluator.evaluateInstance(orgA, instA, end);
    await evaluator.evaluateInstance(orgA, inst2, end);
    const page = { state: 'open', limit: 50, offset: 0 } as const;
    const disks = async (orgId: string, q: { instanceId?: string; agentId?: string }) =>
      (await findings().list(orgId, { ...page, ...q })).items.filter((f) => f.ruleId === 'DB-014');
    expect(await disks(orgA, {})).toMatchObject([
      { instanceId: instA, severity: 'HIGH', server: { agentId: agentA, name: 'Servidor' } },
    ]);
    // Aparece no filtro de qualquer banco do servidor e no do próprio servidor.
    expect(await disks(orgA, { instanceId: inst2 })).toHaveLength(1);
    expect(await disks(orgA, { agentId: agentA })).toHaveLength(1);
    expect((await findings().countsByServer(orgA)).get(agentA)?.bySeverity.HIGH).toBe(1);
    expect((await findings().forReport(orgA, inst2, 0)).totals.open).toBe(1);
    // A outra organização não vê nada, nem pedindo pelo id do agente ou do banco.
    expect(await disks(orgB, { instanceId: inst2 })).toEqual([]);
    expect(await disks(orgB, { agentId: agentA })).toEqual([]);
    expect((await findings().countsByServer(orgB)).size).toBe(0);
    await withTenant(app, { orgId: orgA }, ({ client }) =>
      client.query('UPDATE database_instances SET deleted_at = now() WHERE id = $1', [inst2]),
    );
  });

  it('laudo técnico (T-114): achados com evidência, auditoria e isolamento por RLS', async () => {
    const instances = {
      get: (orgId: string, id: string) =>
        withTenant(app, { orgId }, async ({ client }) => {
          const { rows } = await client.query<{ created_at: Date; engine: 'postgresql' }>(
            'SELECT created_at, engine FROM database_instances WHERE id = $1 AND deleted_at IS NULL',
            [id],
          );
          if (!rows[0]) throw new AppError('not_found', 'NOT_FOUND', 'Banco não encontrado.');
          return {
            id,
            agentId: agentA,
            name: 'Banco A',
            engine: rows[0].engine,
            environment: 'production' as const,
            collectionIntervalSeconds: 60,
            createdAt: rows[0].created_at.toISOString(),
          };
        }),
    };
    const reports = new TechnicalReportService({
      pool: plans.pool,
      instances,
      metrics: new MetricsQueryService({ pool: plans.pool, reader }),
      findings: findings(),
      clock: { now: () => new Date(T0 + 2 * MIN) },
    });
    const r = await reports.generate({ orgId: orgA, userId: user }, instA, '24h', {
      requestId: 'req-laudo',
    });
    const all = [...r.findings.open, ...r.findings.acknowledged, ...r.findings.resolved];
    expect(all.some((f) => f.ruleId === 'DB-001' && f.evidence.length > 0)).toBe(true);
    expect(all.every((f) => f.evidence.length <= 5)).toBe(true);
    expect(r.organizationName).toBe('org-a');
    expect(
      await countAsOwner(
        `SELECT count(*) AS n FROM advisor.audit_logs
          WHERE action = 'report.generated' AND organization_id = $1 AND target_id = $2`,
        [orgA, instA],
      ),
    ).toBe(1);
    // Outra organização: 404 e nada lido nem auditado em nome dela.
    await expect(
      reports.generate({ orgId: orgB, userId: user }, instA, '24h'),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    const other = await findings().forReport(orgB, instA, 0);
    expect(other.totals).toEqual({ open: 0, acknowledged: 0, suppressed: 0, resolved: 0 });
    expect(
      await countAsOwner(
        `SELECT count(*) AS n FROM advisor.audit_logs WHERE action = 'report.generated' AND organization_id = $1`,
        [orgB],
      ),
    ).toBe(0);
  });

  it('expurgo: organização encerrada e vencida perde achados e evidências', async () => {
    await withTenant(app, { orgId: orgA, userId: user }, ({ client }) =>
      client.query(
        `UPDATE organizations SET status = 'closed', closed_at = now(), closed_by = $2,
            purge_after = now() - interval '1 minute' WHERE id = $1`,
        [orgA, user],
      ),
    );
    // Job que já estava na fila: org encerrada não recebe achado novo.
    reader.lines = [upSeries(orgA, instA, T0 + 50 * MIN, T0 + 60 * MIN, 0)];
    await expect(evaluator.evaluateInstance(orgA, instA, T0 + 60 * MIN)).resolves.toEqual({
      status: 'skipped',
      reason: 'organização closed',
    });
    expect(await purgeClosedOrganizations(app)).toEqual([orgA]);
    expect(
      await countAsOwner('SELECT count(*) AS n FROM advisor.findings WHERE organization_id = $1', [
        orgA,
      ]),
    ).toBe(0);
    expect(
      await countAsOwner(
        'SELECT count(*) AS n FROM advisor.finding_evidences WHERE organization_id = $1',
        [orgA],
      ),
    ).toBe(0);
    expect(
      await countAsOwner(
        `SELECT count(*) AS n FROM advisor.audit_logs WHERE action = 'organization.purged'
            AND target_id = $1 AND (metadata->>'findings')::int > 0`,
        [orgA],
      ),
    ).toBe(1);
    // A agenda deixa de listar o banco expurgado.
    const due = await app.query('SELECT 1 FROM advisor.instances_due_for_evaluation()');
    expect(due.rowCount).toBe(0);
  });
});

// Fica por último: cobra o plano de tudo o que os testes acima executaram.
describe('desempenho', () => {
  it('toda consulta dos serviços tem índice que a atenda (T-133)', async () => {
    expect(plans.seen()).toBeGreaterThan(10);
    expect(await plans.unindexed()).toEqual([]);
  });
});
