import type { BillingActor, BillingService } from '@advisor/billing';
import {
  type BillingEntitlements,
  type CancelSubscriptionRequest,
  cancelSubscriptionRequestSchema,
  type ChangePlanRequest,
  changePlanRequestSchema,
  ErrorCodes,
  idempotencyKeySchema,
  type SimulatePaymentRequest,
  simulatePaymentRequestSchema,
  type StartCheckoutRequest,
  startCheckoutRequestSchema,
} from '@advisor/contracts';
import { AppError, type Clock, type Logger, newId } from '@advisor/core';
import type { EntitlementService } from '@advisor/entitlements';
import { FakePaymentProvider, type PaymentProvider, storePaymentEvent } from '@advisor/payments';
import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  Inject,
  Param,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import type { Request } from 'express';
import type pg from 'pg';
import { requestMeta } from '../auth/auth.controller';
import { type AuthContext, CurrentAuth, Public, SkipCsrf } from '../auth/guards';
import { RateLimit } from '../http/rate-limit';
import { ZodPipe } from '../http/zod.pipe';
import { Can, CurrentTenant, type TenantContextHttp, TenantGuard } from '../orgs/tenant.guard';
import {
  BILLING_SERVICE,
  CLOCK,
  ENTITLEMENTS_SERVICE,
  LOGGER,
  PAYMENT_PROVIDER,
  PG_POOL,
} from '../tokens';

const actorOf = (auth: AuthContext, t: TenantContextHttp): BillingActor => ({
  orgId: t.orgId,
  userId: auth.userId,
});
const notFound = () => new AppError('not_found', ErrorCodes.NOT_FOUND, 'Não encontrado.');

/** Assinatura da organização (E03 a E07). Valores e ações: só `billing.manage`. */
@Controller('api/v1/orgs/:orgId/billing')
@UseGuards(TenantGuard)
export class BillingController {
  constructor(
    @Inject(BILLING_SERVICE) private readonly billing: BillingService,
    @Inject(ENTITLEMENTS_SERVICE) private readonly entitlements: EntitlementService,
    @Inject(PAYMENT_PROVIDER) private readonly provider: PaymentProvider | null,
    @Inject(PG_POOL) private readonly pool: pg.Pool,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  @Get('access')
  @Can('billing.access')
  access(@CurrentTenant() t: TenantContextHttp) {
    return this.billing.access(t.orgId);
  }

  @Get('entitlements')
  @Can('billing.access')
  async limits(@CurrentTenant() t: TenantContextHttp): Promise<BillingEntitlements> {
    const p = await this.entitlements.policyFor(t.orgId);
    return { readOnly: p.readOnly ?? false, features: { ...p.features }, limits: { ...p.limits } };
  }

  @Get('overview')
  @Can('billing.manage')
  overview(@CurrentTenant() t: TenantContextHttp) {
    return this.billing.overview(t.orgId);
  }

  @Get('plans')
  @Can('billing.manage')
  async plans() {
    return { items: await this.billing.plans() };
  }

  @Get('invoices')
  @Can('billing.manage')
  async invoices(@CurrentTenant() t: TenantContextHttp) {
    return { items: await this.billing.invoices(t.orgId) };
  }

  @Post('checkout')
  @HttpCode(200)
  @Can('billing.manage')
  @RateLimit({ name: 'billing-checkout', limit: 20, windowSec: 60 })
  checkout(
    @CurrentAuth() auth: AuthContext,
    @CurrentTenant() t: TenantContextHttp,
    @Body(new ZodPipe(startCheckoutRequestSchema)) body: StartCheckoutRequest,
    @Req() req: Request,
  ) {
    const key = idempotencyKeySchema.safeParse(req.get('idempotency-key'));
    if (!key.success) {
      throw new AppError(
        'validation',
        ErrorCodes.IDEMPOTENCY_KEY_INVALID,
        'Envie o cabeçalho Idempotency-Key (8 a 100 letras, números, - ou _).',
      );
    }
    return this.billing.startCheckout(actorOf(auth, t), body, key.data, requestMeta(req));
  }

  @Get('checkout/:checkoutId')
  @Can('billing.manage')
  getCheckout(@CurrentTenant() t: TenantContextHttp, @Param('checkoutId') id: string) {
    return this.billing.getCheckout(t.orgId, id);
  }

  @Post('checkout/:checkoutId/cancel')
  @HttpCode(200)
  @Can('billing.manage')
  cancelCheckout(
    @CurrentAuth() auth: AuthContext,
    @CurrentTenant() t: TenantContextHttp,
    @Param('checkoutId') id: string,
  ) {
    return this.billing.cancelCheckout(actorOf(auth, t), id);
  }

  /**
   * Faz o papel do gateway: assina um evento e o entrega pelo mesmo caminho do webhook. Com
   * qualquer outro provedor a rota não existe.
   */
  @Post('checkout/:checkoutId/simulate')
  @HttpCode(202)
  @Can('billing.manage')
  @RateLimit({ name: 'billing-simulate', limit: 20, windowSec: 60 })
  async simulate(
    @CurrentTenant() t: TenantContextHttp,
    @Param('checkoutId') id: string,
    @Body(new ZodPipe(simulatePaymentRequestSchema)) body: SimulatePaymentRequest,
  ) {
    const { provider } = this;
    if (!(provider instanceof FakePaymentProvider)) throw notFound();
    const checkout = await this.billing.getCheckout(t.orgId, id);
    if (checkout.status !== 'open' || !checkout.simulated) {
      throw new AppError(
        'conflict',
        ErrorCodes.BILLING_STATE_INVALID,
        'Esta contratação não está mais aberta. Comece de novo.',
      );
    }
    const signed = provider.sign({
      eventId: `fake_evt_${newId()}`,
      type: `payment.${body.outcome}`,
      reference: checkout.id,
      paymentId: `fake_pay_${newId()}`,
      method: 'pix',
      amountCents: checkout.amountCents,
      currency: checkout.currency,
    });
    const event = provider.verifyWebhook(signed.body, signed.headers);
    await storePaymentEvent(this.pool, this.clock, provider.name, event);
    return { received: true as const };
  }

  @Post('subscription/cancel')
  @HttpCode(200)
  @Can('billing.manage')
  @RateLimit({ name: 'billing-write', limit: 20, windowSec: 60 })
  async cancel(
    @CurrentAuth() auth: AuthContext,
    @CurrentTenant() t: TenantContextHttp,
    @Body(new ZodPipe(cancelSubscriptionRequestSchema)) body: CancelSubscriptionRequest,
    @Req() req: Request,
  ) {
    await this.billing.cancel(actorOf(auth, t), body.when, requestMeta(req));
    return this.billing.overview(t.orgId);
  }

  @Post('subscription/reactivate')
  @HttpCode(200)
  @Can('billing.manage')
  @RateLimit({ name: 'billing-write', limit: 20, windowSec: 60 })
  async reactivate(
    @CurrentAuth() auth: AuthContext,
    @CurrentTenant() t: TenantContextHttp,
    @Req() req: Request,
  ) {
    await this.billing.undoCancel(actorOf(auth, t), requestMeta(req));
    return this.billing.overview(t.orgId);
  }

  @Post('subscription/change-plan')
  @HttpCode(200)
  @Can('billing.manage')
  @RateLimit({ name: 'billing-write', limit: 20, windowSec: 60 })
  async changePlan(
    @CurrentAuth() auth: AuthContext,
    @CurrentTenant() t: TenantContextHttp,
    @Body(new ZodPipe(changePlanRequestSchema)) body: ChangePlanRequest,
    @Req() req: Request,
  ) {
    await this.billing.changePlan(actorOf(auth, t), body.priceId, requestMeta(req));
    return this.billing.overview(t.orgId);
  }
}

/** Catálogo publicado (E03-04). Publicar é importar o arquivo do catálogo; sem isso, lista vazia. */
@Controller('api/v1/public/plans')
export class PublicPlansController {
  constructor(@Inject(BILLING_SERVICE) private readonly billing: BillingService) {}

  @Get()
  @Public()
  @Header('Cache-Control', 'public, max-age=300')
  @RateLimit({ name: 'public-plans', limit: 60, windowSec: 60 })
  async list() {
    return { items: await this.billing.plans() };
  }
}

/**
 * Webhook do provedor (E05-03): confere a assinatura sobre os bytes recebidos, guarda o evento uma
 * única vez e responde. Quem aplica é o worker. Assinatura inválida: 401 e nada é gravado.
 */
@Controller('api/v1/webhooks')
export class PaymentWebhookController {
  constructor(
    @Inject(PAYMENT_PROVIDER) private readonly provider: PaymentProvider | null,
    @Inject(PG_POOL) private readonly pool: pg.Pool,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(LOGGER) private readonly logger: Logger,
  ) {}

  @Post(':provider')
  @Public()
  @SkipCsrf()
  @HttpCode(200)
  @RateLimit({ name: 'payment-webhook', limit: 600, windowSec: 60 })
  async receive(@Param('provider') name: string, @Req() req: Request) {
    const { provider } = this;
    if (!provider || provider.name !== name) throw notFound();
    const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    const event = provider.verifyWebhook(raw, req.headers);
    const result = await storePaymentEvent(this.pool, this.clock, provider.name, event);
    if (result === 'unmatched') {
      this.logger.warn(
        { provider: provider.name, eventId: event.eventId },
        'evento de pagamento sem contratação correspondente',
      );
    }
    return { received: true as const };
  }
}
