/** Tokens de injeção explícitos: não dependemos de emitDecoratorMetadata (funciona igual em testes). */
export const CONFIG = Symbol('CONFIG');
export const LOGGER = Symbol('LOGGER');
export const PG_POOL = Symbol('PG_POOL');
export const REDIS = Symbol('REDIS');
export const CLOCK = Symbol('CLOCK');
export const RATE_LIMIT_STORE = Symbol('RATE_LIMIT_STORE');

/** O mínimo de Redis que a API usa diretamente (facilita testes sem Redis). */
export interface RedisLike {
  ping(): Promise<string>;
  quit?(): Promise<unknown>;
}
export const AUTH_SERVICE = Symbol('AUTH_SERVICE');
export const ORGS_SERVICE = Symbol('ORGS_SERVICE');
export const AGENTS_SERVICE = Symbol('AGENTS_SERVICE');
export const INSTANCES_SERVICE = Symbol('INSTANCES_SERVICE');
export const FINDINGS_SERVICE = Symbol('FINDINGS_SERVICE');
export const INGESTION_SERVICE = Symbol('INGESTION_SERVICE');
export const BLOCKING_SERVICE = Symbol('BLOCKING_SERVICE');
export const QUERY_TEXTS_SERVICE = Symbol('QUERY_TEXTS_SERVICE');
export const DASHBOARD_SERVICE = Symbol('DASHBOARD_SERVICE');
export const GLOBAL_DASHBOARD_SERVICE = Symbol('GLOBAL_DASHBOARD_SERVICE');
export const MANAGEMENT_SERVICE = Symbol('MANAGEMENT_SERVICE');
export const ONBOARDING_SERVICE = Symbol('ONBOARDING_SERVICE');
export const REPORT_SERVICE = Symbol('REPORT_SERVICE');
export const MONTHLY_SUMMARY_SERVICE = Symbol('MONTHLY_SUMMARY_SERVICE');
export const HOST_DASHBOARD_SERVICE = Symbol('HOST_DASHBOARD_SERVICE');
export const ALERTS_SERVICE = Symbol('ALERTS_SERVICE');
export const MAINTENANCE_SERVICE = Symbol('MAINTENANCE_SERVICE');
export const BILLING_SERVICE = Symbol('BILLING_SERVICE');
export const ENTITLEMENTS_SERVICE = Symbol('ENTITLEMENTS_SERVICE');
/** Provedor de pagamento, ou `null` com a contratação desligada. */
export const PAYMENT_PROVIDER = Symbol('PAYMENT_PROVIDER');
export const PANELS_SERVICE = Symbol('PANELS_SERVICE');
export const LATEST_DATA_SERVICE = Symbol('LATEST_DATA_SERVICE');
