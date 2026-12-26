/**
 * Resumo mensal com PostgreSQL real (papel advisor_app, RLS FORCE) e VictoriaMetrics em memória:
 * retenção, virada de mês, repetição, métricas fora do ar, e-mail, isolamento e expurgo.
 */
import { createLogger, FixedClock, newId } from '@advisor/core';
import { purgeClosedOrganizations, runMigrations, withTenant } from '@advisor/database';
import { resetSchema, testPools, watchPlans } from '@advisor/database/testing';
import { MemoryMetricsReader, MetricsQueryService, type VmExportLine } from '@advisor/telemetry';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FindingsService } from '../findings.service';
import { dayStart } from './calendar';
import { MonthlySummaryCollector, type SummaryEmail } from './collector';
import { MonthlySummaryService } from './service';

const { migrator, app } = testPools();
const plans = watchPlans(app);
const H = 60 * 60_000;
const DAY = 24 * H;
/** Uma amostra a cada 5 min: o mesmo resultado de 1 em 1 min, com menos linhas no teste. */
const STEP = 5 * 60_000;
const [user, viewer, finance, orgA, orgB, bankA, newA, bankB] = Array.from(
  { length: 8 },
  newId,
) as [string, string, string, string, string, string, string, string];
const at = (s: string) => Date.parse(`${s}-03:00`);

const clock = new FixedClock();
const reader = new MemoryMetricsReader();
const sent: SummaryEmail[] = [];
const findings = new FindingsService({ pool: plans.pool });
const collector = new MonthlySummaryCollector({
  pool: plans.pool,
  metrics: new MetricsQueryService({ pool: plans.pool, reader }),
  findings,
  clock,
  logger: createLogger({ name: 'teste', level: 'silent' }),
  sendEmail: async (e) => void sent.push(e),
});
const service = new MonthlySummaryService({
  pool: plans.pool,
  findings,
  clock,
  emailAvailable: true,
});

/** Séries de um banco entre dois instantes, com a queda pedida e 1 byte a mais por hora. */
function series(
  org: string,
  bank: string,
  from: number,
  to: number,
  isDown: (t: number) => boolean = () => false,
): VmExportLine[] {
  const timestamps: number[] = [];
  for (let t = from; t < to; t += STEP) timestamps.push(t);
  const line = (name: string, v: (t: number) => number, labels: Record<string, string> = {}) => ({
    metric: { __name__: name, organization_id: org, instance_id: bank, ...labels },
    timestamps,
    values: timestamps.map(v),
  });
  return [
    line('db_up', (t) => (isDown(t) ? 0 : 1)),
    line('db_collector_up', () => 1, { collector: 'postgresql.sessions' }),
    line('db_database_size_bytes', (t) => Math.floor((t - at('2026-11-01T00:00:00')) / H), {
      database: 'erp',
    }),
  ];
}

/** O VictoriaMetrics já apagou o que passou de 30 dias. */
const expire = (lines: VmExportLine[]) => {
  const limit = clock.now().getTime() - 30 * DAY;
  return lines.map((l) => {
    const keep = l.timestamps.map((t, i) => [t, l.values[i]!] as const).filter(([t]) => t >= limit);
    return { ...l, timestamps: keep.map(([t]) => t), values: keep.map(([, v]) => v) };
  });
};

async function finding(
  org: string,
  bank: string,
  first: string,
  resolved: string | null,
  over: { severity?: string; status?: string; rule?: string } = {},
) {
  const id = newId();
  await withTenant(app, { orgId: org }, ({ client }) =>
    client.query(
      `INSERT INTO findings (id, organization_id, instance_id, rule_id, rule_version,
         rule_set_version, dedup_key, subject, severity, dimension, status, title, summary,
         recommendation, params, first_seen_at, last_seen_at, resolved_at)
       VALUES ($1, $2, $3, $4, 1, 4, $5, 'instance', $6, 'disponibilidade', $7, 'Título', 'Resumo',
         'Faça isto primeiro.', '{}', $8, $8, $9)`,
      [
        id,
        org,
        bank,
        over.rule ?? 'DB-001',
        `k:${id}`,
        over.severity ?? 'HIGH',
        over.status ?? (resolved ? 'RESOLVED' : 'OPEN'),
        new Date(at(first)),
        resolved && new Date(at(resolved)),
      ],
    ),
  );
  return id;
}

async function countAsOwner(table: string, org: string): Promise<number> {
  const c = await migrator.connect();
  try {
    await c.query('BEGIN');
    await c.query(`ALTER TABLE advisor.${table} NO FORCE ROW LEVEL SECURITY`);
    const { rows } = await c.query<{ n: string }>(
      `SELECT count(*) AS n FROM advisor.${table} WHERE organization_id = $1`,
      [org],
    );
    return Number(rows[0]!.n);
  } finally {
    await c.query('ROLLBACK');
    c.release();
  }
}

const downOnTenth = (t: number) => t >= at('2026-12-10T02:00:00') && t < at('2026-12-10T04:00:00');
let everything: VmExportLine[];

beforeAll(async () => {
  await resetSchema(migrator);
  await runMigrations(migrator);
  for (const [id, email] of [
    [user, 'dona@exemplo.test'],
    [viewer, 'gestor@exemplo.test'],
    [finance, 'financeiro@exemplo.test'],
  ]) {
    await app.query(
      `INSERT INTO users (id, email, name, password_hash, email_verified_at)
       VALUES ($1, $2, 'Pessoa', 'x', now())`,
      [id, email],
    );
  }
  const created = new Date(at('2026-10-01T00:00:00'));
  for (const [org, slug, banks] of [
    [
      orgA,
      'org-a',
      [
        [bankA, 'ERP', created],
        [newA, 'Novo', new Date(at('2026-12-22T12:00:00'))],
      ],
    ],
    [orgB, 'org-b', [[bankB, 'Segredo de B', created]]],
  ] as const) {
    const agent = newId();
    await withTenant(app, { orgId: org, userId: user }, async ({ client }) => {
      await client.query(
        'INSERT INTO organizations (id, name, slug, created_by) VALUES ($1, $2, $3, $4)',
        [org, slug, slug, user],
      );
      for (const [u, role] of [
        [user, 'owner'],
        [viewer, 'viewer'],
        [finance, 'billing'],
      ]) {
        await client.query(
          `INSERT INTO memberships (id, organization_id, user_id, role) VALUES ($1, $2, $3, $4)`,
          [newId(), org, u, role],
        );
      }
      await client.query(
        `INSERT INTO agents (id, organization_id, name, os, created_by, enrolled_at)
         VALUES ($1, $2, 'Servidor', 'linux', $3, now())`,
        [agent, org, user],
      );
      for (const [id, name, createdAt] of banks) {
        await client.query(
          `INSERT INTO database_instances (id, organization_id, agent_id, name, engine, environment,
             created_by, created_at) VALUES ($1, $2, $3, $4, 'postgresql', 'production', $5, $6)`,
          [id, org, agent, name, user, createdAt],
        );
      }
    });
  }
  everything = [
    ...series(orgA, bankA, at('2026-11-01T00:00:00'), at('2027-02-05T00:00:00'), downOnTenth),
    ...series(orgA, newA, at('2026-12-22T12:00:00'), at('2027-02-05T00:00:00')),
    ...series(orgB, bankB, at('2026-12-01T00:00:00'), at('2026-12-15T00:00:00')),
  ];
  // Novembro: um que se resolveu. Dezembro: vindo de novembro, novo, e dois na virada do mês.
  await finding(orgA, bankA, '2026-11-10T00:00:00', '2026-11-10T06:00:00');
  await finding(orgA, bankA, '2026-11-20T00:00:00', '2026-12-01T00:00:00');
  await finding(orgA, bankA, '2026-12-10T02:00:00', '2026-12-10T04:00:00');
  await finding(orgA, bankA, '2026-12-31T23:30:00', '2027-01-01T00:30:00', { rule: 'DB-013' });
  await finding(orgA, bankA, '2027-01-01T00:00:00', null, { rule: 'DB-012' });
  await finding(orgA, bankA, '2026-12-15T00:00:00', null, { severity: 'LOW', rule: 'DB-008' });
  await finding(orgA, bankA, '2026-12-16T00:00:00', null, { status: 'SUPPRESSED', rule: 'DB-005' });
  await finding(orgB, bankB, '2026-12-02T00:00:00', null, { severity: 'CRITICAL' });
}, 60_000);

afterAll(async () => {
  await app.end();
  await migrator.end();
});

const run = async (when: string) => {
  clock.set(new Date(at(when)));
  reader.lines = expire(everything);
  return collector.runOnce();
};

describe('resumo mensal', () => {
  it('o worker guarda cada dia antes de as séries vencerem', async () => {
    // Primeira rodada em 5 de dezembro: novembro só até onde a retenção alcança (30 dias).
    const first = await run('2026-12-05T09:00:00');
    expect(first).toMatchObject({ failedDays: 0, closed: ['2026-11', '2026-11'], emails: 0 });
    const november = await service.get(orgA, '2026-11');
    expect(november.banks[0]!.coverage.unreadDays).toBe(5);
    expect(november.previous).toBeNull();
    // Repetir não lê nem grava nada.
    const reads = reader.selectors.length;
    expect(await run('2026-12-05T10:00:00')).toEqual({
      days: 0,
      failedDays: 0,
      closed: [],
      emails: 0,
    });
    expect(reader.selectors.length).toBe(reads);
    await run('2026-12-20T09:00:00');
  });

  it('mês em andamento: parcial, sem comparação, até o último dia lido', async () => {
    const s = await service.get(orgA, '2026-12');
    expect(s).toMatchObject({ closed: false, previous: null });
    expect(s.measuredUntilMs).toBe(dayStart('2026-12-19'));
    // O banco que só será cadastrado depois ainda não aparece.
    expect(s.banks.map((b) => b.name)).toEqual(['ERP']);
    expect(s.banks[0]!.coverage.level).toBe('good');
  });

  it('e-mail desligado por padrão; cada pessoa liga o próprio', async () => {
    const actor = { orgId: orgA, userId: viewer };
    expect((await service.list(actor)).email).toEqual({ available: true, enabled: false });
    await service.setEmail(actor, true);
    await service.setEmail(actor, true);
    expect((await service.list(actor)).email.enabled).toBe(true);
    expect((await service.list({ orgId: orgA, userId: user })).email.enabled).toBe(false);
    expect((await service.list({ orgId: orgB, userId: viewer })).email.enabled).toBe(false);
    // Sem SMTP na plataforma, ligar é recusado em vez de prometer o que não chega.
    const offline = new MonthlySummaryService({
      pool: plans.pool,
      findings,
      clock,
      emailAvailable: false,
    });
    await expect(offline.setEmail({ orgId: orgA, userId: user }, true)).rejects.toMatchObject({
      code: 'ALERT_CHANNEL_UNAVAILABLE',
    });
    // Papel que não lê a organização não recebe, mesmo com a linha gravada.
    await service.setEmail({ orgId: orgA, userId: finance }, true);
  });

  it('o mês fecha 24 h depois de acabar, no relógio de São Paulo', async () => {
    expect((await run('2027-01-01T23:59:00')).closed).toEqual([]);
    await expect(service.get(orgA, '2026-12')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    const r = await run('2027-01-02T00:00:00');
    expect(r).toMatchObject({ failedDays: 0, closed: ['2026-12', '2026-12'], emails: 1 });

    const s = await service.get(orgA, '2026-12');
    expect(s.closed).toBe(true);
    // Resolvidos: o que veio de novembro terminou no primeiro instante de dezembro.
    expect(s.totals).toMatchObject({ opened: 2, resolved: 2, openAtEnd: 1, banks: 2 });
    expect(s.suppressed).toBe(1);
    expect(s.totals.meanResolveMs).toBe((11 * DAY + 2 * H) / 2);
    expect(s.previous).toMatchObject({ month: '2026-11', opened: 2, resolved: 1 });
    // Só o que estava aberto à meia-noite do dia 1º, mesmo já resolvido quando o mês fechou.
    expect(s.attention.map((a) => a.title)).toEqual(['Backup atrasado ou ausente']);
    expect(s.attention[0]!.action).toBe('Faça isto primeiro.');

    const erp = s.banks.find((b) => b.name === 'ERP')!;
    // 31 dias inteiros, embora o começo de dezembro já tenha vencido nas métricas.
    expect(erp.coverage).toMatchObject({ level: 'good', unreadDays: 0 });
    expect(erp.uptime!.downMs).toBe(2 * H);
    expect(erp.size!.growthBytes).toBe(31 * 24 - 1);
    expect(erp.backups).toBeNull();
    const added = s.banks.find((b) => b.name === 'Novo')!;
    expect(added).toMatchObject({ addedOn: '2026-12-22', coverage: { level: 'good' } });
  });

  it('avisa quem pediu uma vez só, sem número nem nome de banco', async () => {
    expect(sent).toEqual([
      {
        orgId: orgA,
        organizationName: 'org-a',
        month: '2026-12',
        userId: viewer,
        to: 'gestor@exemplo.test',
      },
    ]);
    await run('2027-01-02T01:00:00');
    expect(sent).toHaveLength(1);
  });

  it('agente que parou no meio do mês: diz desde quando, sem inventar', async () => {
    const b = (await service.get(orgB, '2026-12')).banks[0]!;
    expect(b.coverage.level).toBe('low');
    expect(b.coverage.lastSampleAt).toBe(new Date(at('2026-12-14T23:55:00')).toISOString());
    expect(b.uptime).toEqual({ ratio: 1, downMs: 0 });
    expect(b.size!.day).toBe('2026-12-14');
  });

  it('o retrato não muda: nem por achado novo, nem pela aplicação', async () => {
    const before = await service.get(orgA, '2026-12');
    await finding(orgA, bankA, '2026-12-20T00:00:00', null, { severity: 'CRITICAL' });
    await run('2027-01-03T09:00:00');
    expect(await service.get(orgA, '2026-12')).toEqual(before);
    await expect(
      withTenant(app, { orgId: orgA }, ({ client }) =>
        client.query("UPDATE monthly_summaries SET data = '{}' WHERE organization_id = $1", [orgA]),
      ),
    ).rejects.toMatchObject({ code: '42501' });
  });

  it('isolamento: cada organização só enxerga e grava o que é seu', async () => {
    const [a, b] = [await service.get(orgA, '2026-12'), await service.get(orgB, '2026-12')];
    expect(JSON.stringify(a)).not.toContain('Segredo de B');
    expect(b.banks.map((x) => x.id)).toEqual([bankB]);
    expect(b.totals).toMatchObject({ opened: 1, openAtEnd: 1 });
    for (const s of reader.selectors) {
      const org = s.includes(bankB) ? orgB : orgA;
      expect(s).toContain(`organization_id="${org}"`);
    }
    for (const table of [
      'monthly_summaries',
      'monthly_summary_days',
      'monthly_summary_subscribers',
    ]) {
      const { rows } = await withTenant(app, { orgId: orgB }, ({ client }) =>
        client.query(`SELECT DISTINCT organization_id FROM ${table}`),
      );
      expect(rows.every((r: { organization_id: string }) => r.organization_id === orgB)).toBe(true);
      expect((await app.query(`SELECT 1 FROM advisor.${table}`)).rows).toEqual([]);
    }
    await expect(
      withTenant(app, { orgId: orgB }, ({ client }) =>
        client.query(
          `INSERT INTO monthly_summaries (organization_id, month, version, data)
           VALUES ($1, '2026-10-01', 1, '{}')`,
          [orgA],
        ),
      ),
    ).rejects.toMatchObject({ code: '42501' });
  });

  it('métricas fora do ar: tenta de novo e só fecha com buraco depois de 5 dias', async () => {
    await run('2027-01-30T09:00:00');
    clock.set(new Date(at('2027-02-02T09:00:00')));
    const down = new MonthlySummaryCollector({
      pool: plans.pool,
      metrics: { rawSeries: () => Promise.reject(new Error('fora do ar')) },
      findings,
      clock,
      logger: createLogger({ name: 'teste', level: 'silent' }),
      sendEmail: async (e) => void sent.push(e),
    });
    const r = await down.runOnce();
    expect(r.failedDays).toBeGreaterThan(0);
    expect(r).toMatchObject({ days: 0, closed: [], emails: 0 });
    clock.set(new Date(at('2027-02-06T09:00:00')));
    expect((await down.runOnce()).closed).toEqual(['2027-01', '2027-01']);
    const s = await service.get(orgA, '2027-01');
    // 29, 30 e 31 nunca foram lidos: o resumo conta os dias que faltam.
    expect(s.banks.map((b) => b.coverage.unreadDays)).toEqual([3, 3]);
    expect(s.previous!.month).toBe('2026-12');
    // As leituras de dezembro já estão no retrato e saem.
    const { rows } = await withTenant(app, { orgId: orgA }, ({ client }) =>
      client.query(`SELECT min(day)::text AS day FROM monthly_summary_days`),
    );
    expect(rows[0]).toEqual({ day: '2027-01-01' });
    // Mês de B sem nenhuma coleta: fecha dizendo isso.
    const b = await service.get(orgB, '2027-01');
    expect(b.banks[0]!.coverage.level).toBe('none');
  });

  it('expurgo (D-12): as três tabelas saem com a organização; a outra fica', async () => {
    await withTenant(app, { orgId: orgA, userId: user }, ({ client }) =>
      client.query(
        `UPDATE organizations SET status = 'closed', closed_at = now(), closed_by = $2,
            purge_after = now() - interval '1 minute' WHERE id = $1`,
        [orgA, user],
      ),
    );
    expect(await countAsOwner('monthly_summaries', orgA)).toBe(3);
    expect(await purgeClosedOrganizations(app)).toEqual([orgA]);
    for (const table of [
      'monthly_summaries',
      'monthly_summary_days',
      'monthly_summary_subscribers',
    ]) {
      expect(await countAsOwner(table, orgA)).toBe(0);
    }
    expect(await countAsOwner('monthly_summaries', orgB)).toBe(3);
  });
});

// Fica por último: cobra o plano de tudo o que os testes acima executaram.
describe('desempenho', () => {
  it('toda consulta dos serviços tem índice que a atenda (T-133)', async () => {
    expect(plans.seen()).toBeGreaterThan(10);
    expect(await plans.unindexed()).toEqual([]);
  });
});
