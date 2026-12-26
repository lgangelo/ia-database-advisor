import { contractTerms } from '@advisor/billing';
import { withTenant } from '@advisor/database';
import type pg from 'pg';
import type { EntitlementPolicySource, Queryable } from './entitlements.service';
import {
  DEFAULT_PILOT_POLICY,
  type EntitlementPolicy,
  FEATURE_KEYS,
  type FeatureKey,
  LIMIT_KEYS,
  type LimitKey,
} from './policy';

/** Quantidades que ficam em zero no modo consulta: nada novo é cadastrado, nada existente some. */
const COUNT_LIMITS: ReadonlySet<LimitKey> = new Set([
  'agents.max',
  'instances.max',
  'panels.max',
  'alerts.max_destinations',
]);

/**
 * Termos do contrato → política. Chave que o contrato não tem (criada depois de ele ser publicado):
 * recurso fica desligado e limite usa o teto técnico padrão.
 */
export function policyFromTerms(terms: {
  name: string;
  features: Record<string, boolean>;
  limits: Record<string, number | null>;
  readOnly: boolean;
}): EntitlementPolicy {
  const { readOnly } = terms;
  const features = Object.fromEntries(
    FEATURE_KEYS.map((k) => [k, !readOnly && terms.features[k] === true]),
  ) as Record<FeatureKey, boolean>;
  const limits = Object.fromEntries(
    LIMIT_KEYS.map((k) => {
      if (readOnly && COUNT_LIMITS.has(k)) return [k, 0];
      const value = terms.limits[k];
      return [k, value === undefined ? DEFAULT_PILOT_POLICY.limits[k] : value];
    }),
  ) as Record<LimitKey, number | null>;
  return { name: terms.name, readOnly, features, limits };
}

/**
 * Recalcula o que a organização pode usar (E06-02). Ligado ao billing por quem monta a aplicação
 * (`onChanged`), roda na transação da mudança: acesso e assinatura nunca divergem.
 */
export async function recalculateEntitlements(
  client: Queryable,
  orgId: string,
  now: Date,
): Promise<void> {
  const terms = await contractTerms(client, orgId);
  // Piloto (ou piloto que começou a contratar): sem fotografia, vale a política piloto.
  if (!terms || terms.access === 'pilot') return;
  const policy = policyFromTerms({ ...terms, readOnly: terms.access === 'read_only' });
  await client.query(
    `INSERT INTO entitlement_snapshots
       (organization_id, plan_version_id, policy_name, read_only, features, limits, collects, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     ON CONFLICT (organization_id) DO UPDATE
       SET plan_version_id = EXCLUDED.plan_version_id, policy_name = EXCLUDED.policy_name,
           read_only = EXCLUDED.read_only, features = EXCLUDED.features, limits = EXCLUDED.limits,
           collects = EXCLUDED.collects, updated_at = EXCLUDED.updated_at`,
    [
      orgId,
      terms.planVersionId,
      policy.name,
      policy.readOnly,
      policy.features,
      policy.limits,
      policy.features['telemetry.ingest'],
      now,
    ],
  );
}

/** Política da assinatura; organização sem fotografia é piloto e usa a política de configuração. */
export class SubscriptionPolicySource implements EntitlementPolicySource {
  constructor(
    private readonly pool: pg.Pool,
    private readonly pilot: EntitlementPolicy,
  ) {}

  async policyFor(orgId: string, tx?: Queryable): Promise<EntitlementPolicy> {
    const read = async (client: Queryable) => {
      const { rows } = await client.query<{
        policy_name: string;
        read_only: boolean;
        features: Record<string, boolean>;
        limits: Record<string, number | null>;
      }>(
        `SELECT policy_name, read_only, features, limits FROM entitlement_snapshots
          WHERE organization_id = $1`,
        [orgId],
      );
      const r = rows[0];
      return r
        ? policyFromTerms({
            name: r.policy_name,
            readOnly: r.read_only,
            features: r.features,
            limits: r.limits,
          })
        : this.pilot;
    };
    return tx ? read(tx) : withTenant(this.pool, { orgId }, ({ client }) => read(client));
  }
}
