import { addMonths, type MonthlySummary } from '@advisor/contracts';
import { withTenant } from '@advisor/database';
import type pg from 'pg';
import type { FindingsService } from '../findings.service';
import { buildMonthlySummary, type SummaryBank } from './build';
import { dayOf, monthStart } from './calendar';
import type { DayReading } from './day';

export interface MonthSource {
  pool: pg.Pool;
  findings: Pick<FindingsService, 'monthProblems' | 'openAt'>;
}

interface BankRow {
  id: string;
  name: string;
  engine: SummaryBank['engine'];
  environment: SummaryBank['environment'];
  created_at: Date;
  collection_interval_seconds: number | null;
}

export interface BankRef extends Omit<SummaryBank, 'days'> {
  intervalSeconds: number;
}

/** Mesmo padrão do laudo quando o banco não define intervalo próprio. */
const DEFAULT_INTERVAL_SEC = 60;

/**
 * Bancos do período: cadastrados antes do fim e não removidos. O banco de um agente revogado antes
 * do começo fica de fora (ninguém mais o acompanha). Banco removido some do resumo como some das
 * outras telas (T-111).
 */
export async function banksOf(
  client: Pick<pg.PoolClient, 'query'>,
  orgId: string,
  fromMs: number,
  toMs: number,
): Promise<BankRef[]> {
  const { rows } = await client.query<BankRow>(
    `SELECT d.id, d.name, d.engine, d.environment, d.created_at, d.collection_interval_seconds
       FROM database_instances d
       JOIN agents a ON a.id = d.agent_id AND a.organization_id = d.organization_id
      WHERE d.organization_id = $1 AND d.deleted_at IS NULL AND d.created_at < $3
        AND (a.revoked_at IS NULL OR a.revoked_at >= $2)
      ORDER BY d.id`,
    [orgId, new Date(fromMs), new Date(toMs)],
  );
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    engine: r.engine,
    environment: r.environment,
    createdMs: r.created_at.getTime(),
    intervalSeconds: r.collection_interval_seconds ?? DEFAULT_INTERVAL_SEC,
  }));
}

export async function storedSummary(
  client: Pick<pg.PoolClient, 'query'>,
  orgId: string,
  month: string,
): Promise<MonthlySummary | null> {
  const { rows } = await client.query<{ data: MonthlySummary }>(
    'SELECT data FROM monthly_summaries WHERE organization_id = $1 AND month = $2::date',
    [orgId, `${month}-01`],
  );
  return rows[0]?.data ?? null;
}

/** Junta leituras diárias, achados e o retrato do mês anterior. Só lê o PostgreSQL. */
export async function computeMonth(
  src: MonthSource,
  orgId: string,
  month: string,
  opts: { closed: boolean; now: Date; measuredUntilMs: number },
): Promise<MonthlySummary> {
  const startMs = monthStart(month);
  const endMs = monthStart(addMonths(month, 1));
  const measuredUntilMs = Math.min(endMs, Math.max(startMs, opts.measuredUntilMs));
  const problemsUntil = opts.closed ? endMs : Math.min(endMs, opts.now.getTime());
  const base = await withTenant(src.pool, { orgId }, async ({ client }) => {
    const { rows: org } = await client.query<{ name: string }>(
      'SELECT name FROM organizations WHERE id = $1',
      [orgId],
    );
    const banks = await banksOf(client, orgId, startMs, problemsUntil);
    const { rows: days } = await client.query<{
      instance_id: string;
      day: string;
      data: DayReading;
    }>(
      `SELECT instance_id, day::text AS day, data FROM monthly_summary_days
        WHERE organization_id = $1 AND day >= $2::date AND day < $3::date ORDER BY day`,
      [orgId, dayOf(startMs), dayOf(endMs)],
    );
    return {
      name: org[0]?.name ?? '',
      banks,
      days,
      previous: opts.closed ? await storedSummary(client, orgId, addMonths(month, -1)) : null,
    };
  });
  const byBank = new Map<string, Map<string, DayReading>>();
  for (const d of base.days) {
    const m = byBank.get(d.instance_id) ?? new Map<string, DayReading>();
    m.set(d.day, d.data);
    byBank.set(d.instance_id, m);
  }
  // Uma consulta por vez: com poucas conexões no pool, abrir outra dentro da transação trava.
  const problems = await src.findings.monthProblems(orgId, startMs, problemsUntil);
  const open = await src.findings.openAt(orgId, problemsUntil);
  return buildMonthlySummary({
    month,
    organizationName: base.name,
    closed: opts.closed,
    generatedAt: opts.now,
    startMs,
    endMs,
    measuredUntilMs,
    banks: base.banks.map((b) => ({ ...b, days: byBank.get(b.id) ?? new Map() })),
    problems,
    open,
    previous: base.previous,
  });
}
