import { ErrorCodes } from '@advisor/contracts';
import { AppError } from '@advisor/core';
import type pg from 'pg';
import type { EntitlementPolicy, FeatureKey, LimitKey } from './policy';

export type Queryable = Pick<pg.PoolClient, 'query'>;

/**
 * De onde vem a política de cada organização: da assinatura ou, no piloto, da configuração.
 * Dentro de uma transação, passe o `tx` dela: pedir outra conexão ao pool com uma já presa pode
 * travar todas quando há muitas requisições ao mesmo tempo.
 */
export interface EntitlementPolicySource {
  policyFor(orgId: string, tx?: Queryable): Promise<EntitlementPolicy>;
}

/** A mesma política para todas as organizações (testes e política já lida). */
export class StaticPolicySource implements EntitlementPolicySource {
  constructor(private readonly policy: EntitlementPolicy) {}

  async policyFor(): Promise<EntitlementPolicy> {
    return this.policy;
  }
}

const readOnlyError = () =>
  new AppError(
    'forbidden',
    ErrorCodes.ENTITLEMENT_READ_ONLY,
    'A assinatura desta organização está suspensa ou encerrada: só é possível consultar.',
  );

/**
 * Porta única de limites e features. Quem precisa de limite pergunta aqui; ninguém lê
 * configuração de plano por conta própria.
 *
 * A checagem de quantidade (`assertWithinLimit`) recebe o uso atual contado pelo chamador dentro
 * da transação dele, com a organização travada (`SELECT … FOR UPDATE`): duas criações simultâneas
 * não passam juntas do limite. O consumo por período com contadores (E06-03) ainda não existe.
 */
export class EntitlementService {
  constructor(private readonly source: EntitlementPolicySource) {}

  policyFor(orgId: string, tx?: Queryable): Promise<EntitlementPolicy> {
    return this.source.policyFor(orgId, tx);
  }

  /** Lê a política uma vez e responde às próximas perguntas com ela (ex.: um lote de telemetria). */
  async pinned(orgId: string): Promise<EntitlementService> {
    return new EntitlementService(new StaticPolicySource(await this.policyFor(orgId)));
  }

  async isEnabled(orgId: string, feature: FeatureKey, tx?: Queryable): Promise<boolean> {
    return (await this.policyFor(orgId, tx)).features[feature];
  }

  async assertFeature(orgId: string, feature: FeatureKey, tx?: Queryable): Promise<void> {
    const policy = await this.policyFor(orgId, tx);
    if (policy.readOnly) throw readOnlyError();
    if (!policy.features[feature]) {
      throw new AppError(
        'forbidden',
        ErrorCodes.ENTITLEMENT_FEATURE_LOCKED,
        'Este recurso não está habilitado para a organização.',
        { feature },
      );
    }
  }

  /** `null` = sem limite. */
  async limit(orgId: string, key: LimitKey, tx?: Queryable): Promise<number | null> {
    return (await this.policyFor(orgId, tx)).limits[key];
  }

  async assertWithinLimit(
    orgId: string,
    key: LimitKey,
    used: number,
    adding = 1,
    tx?: Queryable,
  ): Promise<void> {
    const policy = await this.policyFor(orgId, tx);
    if (policy.readOnly) throw readOnlyError();
    const max = policy.limits[key];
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
