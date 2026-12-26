import { addMonths } from '@advisor/contracts';
import { type Clock, isAppError, type Logger } from '@advisor/core';
import { withTenant } from '@advisor/database';
import type { MetricsQueryService } from '@advisor/telemetry';
import type pg from 'pg';
import { measurableUntil } from './build';
import { dayOf, daysBetween, dayStart, monthOf, monthStart, nextDay } from './calendar';
import { readDay } from './day';
import { banksOf, type BankRef, computeMonth, type MonthSource } from './store';

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
/** Espera depois do fim do dia: o agente que ficou sem rede reenvia o que guardou. */
export const DAY_SETTLE_MS = DAY;
/** Retenção do VictoriaMetrics (infrastructure/docker): dia mais velho já perdeu parte das séries. */
export const METRICS_RETENTION_MS = 30 * DAY;
/** Com leitura faltando, espera até aqui; depois fecha e diz quantos dias faltaram. */
export const CLOSE_GRACE_MS = 5 * DAY;
const READ_CONCURRENCY = 2;
const PAGE = 500;

export interface SummaryEmail {
  orgId: string;
  organizationName: string;
  month: string;
  userId: string;
  to: string;
}

export interface MonthlySummaryCollectorDeps extends MonthSource {
  metrics: Pick<MetricsQueryService, 'rawSeries'>;
  clock: Clock;
  logger: Logger;
  /** Põe um e-mail na fila. O mesmo mês e a mesma pessoa podem se repetir se o processo cair. */
  sendEmail(email: SummaryEmail): Promise<unknown>;
}

export interface CollectResult {
  days: number;
  failedDays: number;
  closed: string[];
  emails: number;
}

/**
 * Trabalho do worker (T-167): guarda a leitura dos dias encerrados, fecha os meses prontos e avisa
 * quem pediu. Pode repetir, parar no meio e rodar em vários workers: cada linha entra uma vez só.
 */
export class MonthlySummaryCollector {
  constructor(private readonly deps: MonthlySummaryCollectorDeps) {}

  async runOnce(): Promise<CollectResult> {
    const total: CollectResult = { days: 0, failedDays: 0, closed: [], emails: 0 };
    let after: string | null = null;
    for (;;) {
      const { rows }: pg.QueryResult<{ organization_id: string }> = await this.deps.pool.query(
        'SELECT organization_id FROM advisor.organizations_for_monthly_summary($1, $2)',
        [PAGE, after],
      );
      for (const { organization_id: orgId } of rows) {
        try {
          const r = await this.collect(orgId);
          total.days += r.days;
          total.failedDays += r.failedDays;
          total.closed.push(...r.closed);
          total.emails += r.emails;
        } catch (err) {
          // Uma organização com erro não segura o resumo das outras.
          this.deps.logger.error(
            { orgId, err: { message: err instanceof Error ? err.message : String(err) } },
            'falha ao montar o resumo mensal da organização',
          );
        }
      }
      if (rows.length < PAGE) return total;
      after = rows.at(-1)!.organization_id;
    }
  }

  async collect(orgId: string): Promise<CollectResult> {
    const nowMs = this.deps.clock.now().getTime();
    const until = measurableUntil(nowMs, DAY_SETTLE_MS);
    const { read, failed } = await this.captureDays(orgId, nowMs, until);
    const closed = await this.closeMonths(orgId, nowMs, failed);
    return {
      days: read,
      failedDays: failed.length,
      closed,
      emails: await this.notify(orgId, monthOf(nowMs)),
    };
  }

  /** Lê os dias que faltam, do mais antigo (que vence antes) ao mais novo. */
  private async captureDays(
    orgId: string,
    nowMs: number,
    until: number,
  ): Promise<{ read: number; failed: string[] }> {
    // Só dias inteiros dentro da retenção, e no máximo desde o começo do mês passado.
    const oldest = nextDay(dayOf(nowMs - METRICS_RETENTION_MS));
    const previous = `${addMonths(monthOf(nowMs), -1)}-01`;
    const from = oldest > previous ? oldest : previous;
    const pending = await withTenant(this.deps.pool, { orgId }, async ({ client }) => {
      const banks = await banksOf(client, orgId, dayStart(from), until);
      const { rows } = await client.query<{ key: string }>(
        `SELECT instance_id || ' ' || day AS key FROM monthly_summary_days
          WHERE organization_id = $1 AND day >= $2::date`,
        [orgId, from],
      );
      const have = new Set(rows.map((r) => r.key));
      return daysBetween(from, dayOf(until)).flatMap((day) =>
        banks
          .filter((b) => b.createdMs < dayStart(nextDay(day)) && !have.has(`${b.id} ${day}`))
          .map((bank) => ({ bank, day })),
      );
    });
    let read = 0;
    const failed: string[] = [];
    let next = 0;
    const work = async () => {
      while (next < pending.length) {
        const { bank, day } = pending[next++]!;
        try {
          await this.captureDay(orgId, bank, day);
          read++;
        } catch (err) {
          failed.push(day);
          // Escopo ou consulta inválidos são erro nosso; o resto (métricas fora do ar) tenta de novo.
          this.deps.logger[isAppError(err) ? 'error' : 'warn'](
            { orgId, instanceId: bank.id, day, err: { message: String(err) } },
            'dia do resumo mensal não foi lido; nova tentativa na próxima rodada',
          );
        }
      }
    };
    await Promise.all(Array.from({ length: READ_CONCURRENCY }, work));
    return { read, failed };
  }

  private async captureDay(orgId: string, bank: BankRef, day: string): Promise<void> {
    const reading = await readDay(
      (metrics, startMs, endMs) =>
        this.deps.metrics.rawSeries({ orgId, instanceId: bank.id }, { metrics, startMs, endMs }),
      {
        fromMs: Math.max(dayStart(day), bank.createdMs),
        endMs: dayStart(nextDay(day)),
        intervalSeconds: bank.intervalSeconds,
      },
    );
    await withTenant(this.deps.pool, { orgId }, ({ client }) =>
      client.query(
        `INSERT INTO monthly_summary_days (organization_id, instance_id, day, data)
         VALUES ($1, $2, $3::date, $4) ON CONFLICT DO NOTHING`,
        [orgId, bank.id, day, JSON.stringify(reading)],
      ),
    );
  }

  /** Fecha todo mês encerrado que tem leitura e ainda não tem retrato, do mais antigo ao mais novo. */
  private async closeMonths(
    orgId: string,
    nowMs: number,
    failed: readonly string[],
  ): Promise<string[]> {
    const current = monthOf(nowMs);
    const { rows } = await withTenant(this.deps.pool, { orgId }, ({ client }) =>
      client.query<{ month: string }>(
        `SELECT DISTINCT to_char(d.day, 'YYYY-MM') AS month FROM monthly_summary_days d
          WHERE d.organization_id = $1 AND d.day < $2::date
            AND NOT EXISTS (SELECT 1 FROM monthly_summaries s
                             WHERE s.organization_id = $1
                               AND s.month = date_trunc('month', d.day)::date)
          ORDER BY 1`,
        [orgId, `${current}-01`],
      ),
    );
    const closed: string[] = [];
    for (const { month } of rows) {
      const endMs = monthStart(addMonths(month, 1));
      if (nowMs < endMs + DAY_SETTLE_MS) continue;
      const missing = failed.some((day) => day.startsWith(month));
      if (missing && nowMs < endMs + CLOSE_GRACE_MS) continue;
      const summary = await computeMonth(this.deps, orgId, month, {
        closed: true,
        now: new Date(nowMs),
        measuredUntilMs: endMs,
      });
      const inserted = await withTenant(this.deps.pool, { orgId }, async ({ client }) => {
        const r = await client.query(
          `INSERT INTO monthly_summaries (organization_id, month, version, data, closed_at)
           VALUES ($1, $2::date, $3, $4, $5) ON CONFLICT DO NOTHING`,
          [orgId, `${month}-01`, summary.version, JSON.stringify(summary), new Date(nowMs)],
        );
        // As leituras do mês passado ficam mais um mês, para conferência; as anteriores saem.
        await client.query(
          `DELETE FROM monthly_summary_days d
            WHERE d.organization_id = $1 AND d.day < $2::date
              AND EXISTS (SELECT 1 FROM monthly_summaries s
                           WHERE s.organization_id = $1
                             AND s.month = date_trunc('month', d.day)::date)`,
          [orgId, `${addMonths(current, -1)}-01`],
        );
        return (r.rowCount ?? 0) > 0;
      });
      if (inserted) closed.push(month);
    }
    return closed;
  }

  /**
   * E-mail de "resumo pronto" para quem pediu. Só o mês passado: fechar com atraso um mês antigo não
   * manda mensagem velha. Mês sem nenhuma coleta também não avisa ninguém.
   */
  private async notify(orgId: string, current: string): Promise<number> {
    const pending = await withTenant(this.deps.pool, { orgId }, async ({ client }) => {
      const { rows: months } = await client.query<{
        month: string;
        name: string;
        has_data: boolean;
      }>(
        `SELECT to_char(s.month, 'YYYY-MM') AS month, s.data->>'organizationName' AS name,
                EXISTS (SELECT 1 FROM jsonb_array_elements(s.data->'banks') b
                         WHERE (b->'coverage'->>'observedMs')::float8 > 0) AS has_data
           FROM monthly_summaries s
          WHERE s.organization_id = $1 AND s.notified_at IS NULL`,
        [orgId],
      );
      if (!months.length) return { months, people: [] };
      // Membro ativo que lê a organização, com conta ativa e e-mail confirmado (como nos avisos).
      const { rows: people } = await client.query<{ user_id: string; email: string }>(
        `SELECT u.id AS user_id, u.email::text AS email
           FROM monthly_summary_subscribers r
           JOIN memberships m ON m.organization_id = r.organization_id AND m.user_id = r.user_id
           JOIN users u ON u.id = r.user_id
          WHERE r.organization_id = $1 AND m.status = 'active' AND m.role <> 'billing'
            AND u.status = 'active' AND u.email_verified_at IS NOT NULL`,
        [orgId],
      );
      return { months, people };
    });
    let sent = 0;
    for (const { month, name, has_data: hasData } of pending.months) {
      if (hasData && month === addMonths(current, -1)) {
        for (const p of pending.people) {
          await this.deps.sendEmail({
            orgId,
            organizationName: name,
            month,
            userId: p.user_id,
            to: p.email,
          });
          sent++;
        }
      }
      // Só depois de tudo na fila: se cair antes, repete, e o id do job descarta a repetição.
      await withTenant(this.deps.pool, { orgId }, ({ client }) =>
        client.query(
          `UPDATE monthly_summaries SET notified_at = $3
            WHERE organization_id = $1 AND month = $2::date`,
          [orgId, `${month}-01`, this.deps.clock.now()],
        ),
      );
    }
    return sent;
  }
}
