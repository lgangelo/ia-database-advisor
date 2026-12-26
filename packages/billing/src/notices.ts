import type { EmailJob } from '@advisor/contracts';
import type { Clock, Logger } from '@advisor/core';
import { withTenant } from '@advisor/database';
import type pg from 'pg';
import { billingScreenUrl } from './billing.service';
import { DAY_MS } from './schedule';

/** Aviso mais velho que isto não sai: com o worker parado por dias, a notícia já não vale. */
const STALE_MS = 2 * DAY_MS;

export interface NoticeDispatcherDeps {
  pool: pg.Pool;
  clock: Clock;
  logger: Logger;
  appUrl: string;
  /** Enfileira o e-mail; `jobId` igual não pode virar segundo envio. */
  enqueue: (job: EmailJob, jobId: string) => Promise<unknown>;
}

/** Transforma os avisos da assinatura em e-mails para proprietários e responsáveis financeiros. */
export class BillingNoticeDispatcher {
  constructor(private readonly deps: NoticeDispatcherDeps) {}

  async runOnce(): Promise<number> {
    const { rows } = await this.deps.pool.query<{ organization_id: string }>(
      'SELECT organization_id FROM advisor.organizations_with_billing_notices()',
    );
    let queued = 0;
    for (const { organization_id: orgId } of rows) {
      try {
        queued += await this.dispatch(orgId);
      } catch (err) {
        this.deps.logger.error(
          { orgId, err: { message: (err as Error).message } },
          'falha ao enfileirar avisos da assinatura',
        );
      }
    }
    return queued;
  }

  private dispatch(orgId: string): Promise<number> {
    const now = this.deps.clock.now();
    return withTenant(this.deps.pool, { orgId }, async ({ client }) => {
      const { rows: notices } = await client.query<{
        id: string;
        kind: string;
        data: { date: string | null; simulated: boolean };
        created_at: Date;
      }>(
        `SELECT id, kind, data, created_at FROM billing_notices
          WHERE organization_id = $1 AND processed_at IS NULL
          ORDER BY created_at FOR UPDATE SKIP LOCKED`,
        [orgId],
      );
      const { rows: people } = await client.query<{ id: string; email: string; org: string }>(
        `SELECT u.id, u.email, o.name AS org
           FROM memberships m JOIN users u ON u.id = m.user_id
           JOIN organizations o ON o.id = m.organization_id
          WHERE m.organization_id = $1 AND m.status = 'active' AND m.role IN ('owner', 'billing')
            AND u.status = 'active' AND u.email_verified_at IS NOT NULL`,
        [orgId],
      );
      let queued = 0;
      for (const n of notices) {
        if (now.getTime() - n.created_at.getTime() <= STALE_MS) {
          for (const p of people) {
            await this.deps.enqueue(
              {
                template: 'billing_notice',
                to: p.email,
                locale: 'pt-BR',
                orgId,
                data: {
                  kind: n.kind,
                  organizationName: p.org,
                  billingUrl: billingScreenUrl(this.deps.appUrl, orgId),
                  ...(n.data.date ? { date: n.data.date } : {}),
                  ...(n.data.simulated ? { simulated: 'true' } : {}),
                },
              },
              `billing-${n.id}-${p.id}`,
            );
            queued += 1;
          }
        }
        await client.query(
          'UPDATE billing_notices SET processed_at = $3 WHERE organization_id = $1 AND id = $2',
          [orgId, n.id, now],
        );
      }
      return queued;
    });
  }
}
