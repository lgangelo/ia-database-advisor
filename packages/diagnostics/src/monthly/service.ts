import { recordAudit } from '@advisor/audit';
import {
  addMonths,
  ErrorCodes,
  type MonthlySummary,
  type MonthlySummaryList,
  monthLabel,
} from '@advisor/contracts';
import { AppError, type Clock } from '@advisor/core';
import { withTenant } from '@advisor/database';
import type { ReportActor, ReportRequestMeta } from '../report/service';
import { measurableUntil } from './build';
import { monthOf } from './calendar';
import { DAY_SETTLE_MS } from './collector';
import { computeMonth, type MonthSource, storedSummary } from './store';

export interface MonthlySummaryServiceDeps extends MonthSource {
  clock: Clock;
  /** O envio de e-mail real está configurado? */
  emailAvailable: boolean;
}

/** Leitura do resumo mensal pela API (T-169). Só PostgreSQL, sob RLS; o papel é conferido na rota. */
export class MonthlySummaryService {
  constructor(private readonly deps: MonthlySummaryServiceDeps) {}

  async list(actor: ReportActor): Promise<MonthlySummaryList> {
    const current = monthOf(this.deps.clock.now().getTime());
    return withTenant(this.deps.pool, { orgId: actor.orgId }, async ({ client }) => {
      const { rows } = await client.query<{ month: string }>(
        `SELECT to_char(month, 'YYYY-MM') AS month FROM monthly_summaries
          WHERE organization_id = $1 ORDER BY monthly_summaries.month DESC`,
        [actor.orgId],
      );
      const { rows: mine } = await client.query(
        'SELECT 1 FROM monthly_summary_subscribers WHERE organization_id = $1 AND user_id = $2',
        [actor.orgId, actor.userId],
      );
      return {
        months: [
          { month: current, closed: false },
          ...rows.map((r) => ({ month: r.month, closed: true })),
        ],
        email: { available: this.deps.emailAvailable, enabled: mine.length > 0 },
      };
    });
  }

  async get(orgId: string, month: string): Promise<MonthlySummary> {
    const now = this.deps.clock.now();
    const current = monthOf(now.getTime());
    if (month === current) {
      return computeMonth(this.deps, orgId, month, {
        closed: false,
        now,
        measuredUntilMs: measurableUntil(now.getTime(), DAY_SETTLE_MS),
      });
    }
    const stored = await withTenant(this.deps.pool, { orgId }, ({ client }) =>
      storedSummary(client, orgId, month),
    );
    if (stored) return stored;
    throw new AppError(
      'not_found',
      ErrorCodes.NOT_FOUND,
      month === addMonths(current, -1)
        ? `O resumo de ${monthLabel(month)} ainda não está pronto. Ele fecha a partir do dia 2.`
        : `Não há resumo de ${monthLabel(month)}.`,
    );
  }

  /** Cada pessoa liga e desliga só o próprio e-mail. */
  async setEmail(
    actor: ReportActor,
    enabled: boolean,
    meta: ReportRequestMeta = {},
  ): Promise<MonthlySummaryList['email']> {
    if (enabled && !this.deps.emailAvailable) {
      throw new AppError(
        'unprocessable',
        ErrorCodes.ALERT_CHANNEL_UNAVAILABLE,
        'O envio de e-mail ainda não está configurado nesta plataforma.',
      );
    }
    await withTenant(this.deps.pool, { orgId: actor.orgId }, async ({ client }) => {
      const { rowCount } = await client.query(
        enabled
          ? `INSERT INTO monthly_summary_subscribers (organization_id, user_id)
             VALUES ($1, $2) ON CONFLICT DO NOTHING`
          : `DELETE FROM monthly_summary_subscribers WHERE organization_id = $1 AND user_id = $2`,
        [actor.orgId, actor.userId],
      );
      if (!rowCount) return;
      await recordAudit(client, {
        organizationId: actor.orgId,
        actorType: 'user',
        actorId: actor.userId,
        action: enabled ? 'monthly_summary.email_enabled' : 'monthly_summary.email_disabled',
        requestId: meta.requestId ?? null,
        ip: meta.ip ?? null,
      });
    });
    return { available: this.deps.emailAvailable, enabled };
  }
}
