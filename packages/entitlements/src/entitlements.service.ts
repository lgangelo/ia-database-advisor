import { ErrorCodes } from '@advisor/contracts';
import { AppError } from '@advisor/core';
import type { EntitlementPolicy, FeatureKey, LimitKey } from './policy';

/** De onde vem a política de cada organização. Hoje: configuração. Depois: snapshot do billing. */
export interface EntitlementPolicySource {
  policyFor(orgId: string): Promise<EntitlementPolicy>;
}

/** A mesma política para todas as organizações (fase piloto, D-01). */
export class StaticPolicySource implements EntitlementPolicySource {
  constructor(private readonly policy: EntitlementPolicy) {}

  async policyFor(): Promise<EntitlementPolicy> {
    return this.policy;
  }
}

/**
 * Porta única de limites e features. Quem precisa de limite pergunta aqui; ninguém lê
 * configuração de plano por conta própria.
 *
 * A checagem de quantidade (`assertWithinLimit`) recebe o uso atual contado pelo chamador dentro
 * da transação dele, com a organização travada (`SELECT … FOR UPDATE`): duas criações simultâneas
 * não passam juntas do limite. O consumo atômico com contadores (E06-03) chega com o billing.
 */
export class EntitlementService {
  constructor(private readonly source: EntitlementPolicySource) {}

  policyFor(orgId: string): Promise<EntitlementPolicy> {
    return this.source.policyFor(orgId);
  }

  async isEnabled(orgId: string, feature: FeatureKey): Promise<boolean> {
    return (await this.source.policyFor(orgId)).features[feature];
  }

  async assertFeature(orgId: string, feature: FeatureKey): Promise<void> {
    if (!(await this.isEnabled(orgId, feature))) {
      throw new AppError(
        'forbidden',
        ErrorCodes.ENTITLEMENT_FEATURE_LOCKED,
        'Este recurso não está habilitado para a organização.',
        { feature },
      );
    }
  }

  /** `null` = sem limite. */
  async limit(orgId: string, key: LimitKey): Promise<number | null> {
    return (await this.source.policyFor(orgId)).limits[key];
  }

  async assertWithinLimit(orgId: string, key: LimitKey, used: number, adding = 1): Promise<void> {
    const max = await this.limit(orgId, key);
    if (max !== null && used + adding > max) {
      throw new AppError(
        'forbidden',
        ErrorCodes.ENTITLEMENT_LIMIT_EXCEEDED,
        `Limite da organização atingido (${key}: ${max}).`,
        { limit: key, max },
      );
    }
  }
}
