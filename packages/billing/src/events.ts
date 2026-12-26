import type { Clock, Logger } from '@advisor/core';
import { withTenant } from '@advisor/database';
import { dueEvents, retryEvent } from '@advisor/payments';
import type pg from 'pg';
import type { BillingService } from './billing.service';

/** Processa os eventos de pagamento guardados. A falha de um não segura os outros. */
export async function processDueEvents(deps: {
  pool: pg.Pool;
  clock: Clock;
  logger: Logger;
  billing: BillingService;
}): Promise<number> {
  const due = await dueEvents(deps.pool, deps.clock.now());
  for (const { orgId, eventId } of due) {
    try {
      const r = await deps.billing.processEvent(orgId, eventId);
      if (r?.status === 'review') {
        deps.logger.warn({ orgId, eventId, reason: r.reason }, 'pagamento precisa de conferência');
      }
    } catch (err) {
      const again = await withTenant(deps.pool, { orgId }, ({ client }) =>
        retryEvent(client, eventId, deps.clock.now()),
      );
      deps.logger.error(
        { orgId, eventId, again, err: { message: (err as Error).message } },
        'falha ao processar evento de pagamento',
      );
    }
  }
  return due.length;
}
