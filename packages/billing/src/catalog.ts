import {
  type BillingInterval,
  type CatalogFile,
  catalogFileSchema,
  type Plan,
} from '@advisor/contracts';
import { newId } from '@advisor/core';
import type pg from 'pg';

type Queryable = Pick<pg.PoolClient, 'query'>;

/** Versões publicadas e à venda, com recursos, limites e preços. O plano de teste não entra. */
export async function currentPlans(client: Queryable, now: Date): Promise<Plan[]> {
  const { rows: versions } = await client.query<{
    id: string;
    version: number;
    code: string;
    name: string;
    description: string;
  }>(
    `SELECT v.id, v.version, p.code, p.name, p.description
       FROM plan_versions v JOIN plans p ON p.id = v.plan_id
      WHERE v.status = 'published' AND v.valid_from <= $1
        AND (v.valid_to IS NULL OR v.valid_to > $1) AND NOT p.is_trial
      ORDER BY p.created_at, p.code`,
    [now],
  );
  if (!versions.length) return [];
  const ids = versions.map((v) => v.id);
  const { features, limits } = await versionTerms(client, ids);
  const { rows: prices } = await client.query<{
    id: string;
    plan_version_id: string;
    interval: BillingInterval;
    amount_cents: string;
    currency: string;
  }>(
    `SELECT id, plan_version_id, "interval", amount_cents, currency FROM plan_prices
      WHERE plan_version_id = ANY($1::uuid[]) ORDER BY "interval", currency`,
    [ids],
  );
  return versions.map((v) => ({
    code: v.code,
    name: v.name,
    description: v.description,
    versionId: v.id,
    version: v.version,
    features: features.get(v.id) ?? {},
    limits: limits.get(v.id) ?? {},
    prices: prices
      .filter((p) => p.plan_version_id === v.id)
      .map((p) => ({
        id: p.id,
        interval: p.interval,
        amountCents: Number(p.amount_cents),
        currency: p.currency,
      })),
  }));
}

/** Recursos e limites das versões pedidas (vigentes ou não: contrato antigo continua valendo). */
export async function versionTerms(client: Queryable, versionIds: string[]) {
  const features = new Map<string, Record<string, boolean>>();
  const limits = new Map<string, Record<string, number | null>>();
  const f = await client.query<{ v: string; k: string; enabled: boolean }>(
    `SELECT plan_version_id AS v, feature_key AS k, enabled FROM plan_features
      WHERE plan_version_id = ANY($1::uuid[])`,
    [versionIds],
  );
  for (const r of f.rows) features.set(r.v, { ...features.get(r.v), [r.k]: r.enabled });
  const l = await client.query<{ v: string; k: string; value: string | null }>(
    `SELECT plan_version_id AS v, limit_key AS k, value FROM plan_limits
      WHERE plan_version_id = ANY($1::uuid[])`,
    [versionIds],
  );
  for (const r of l.rows) {
    limits.set(r.v, { ...limits.get(r.v), [r.k]: r.value === null ? null : Number(r.value) });
  }
  return { features, limits };
}

/** Plano de teste vigente, ou `null` se nenhum foi publicado. */
export async function currentTrial(
  client: Queryable,
  now: Date,
): Promise<{ versionId: string; name: string; days: number } | null> {
  const { rows } = await client.query<{ id: string; name: string; trial_days: number }>(
    `SELECT v.id, p.name, v.trial_days
       FROM plan_versions v JOIN plans p ON p.id = v.plan_id
      WHERE v.status = 'published' AND v.valid_from <= $1
        AND (v.valid_to IS NULL OR v.valid_to > $1) AND p.is_trial AND v.trial_days IS NOT NULL
      LIMIT 1`,
    [now],
  );
  return rows[0] ? { versionId: rows[0].id, name: rows[0].name, days: rows[0].trial_days } : null;
}

/**
 * Publica as versões novas do arquivo e encerra a venda das anteriores (E03-02). Versão que já
 * existe é ignorada: nunca muda. Roda com o papel de migração; a aplicação não escreve no catálogo.
 */
export async function importCatalog(
  pool: Pick<pg.Pool, 'connect'>,
  file: unknown,
  now: Date,
): Promise<{ published: string[]; skipped: string[] }> {
  const catalog: CatalogFile = catalogFileSchema.parse(file);
  const published: string[] = [];
  const skipped: string[] = [];
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SELECT pg_advisory_xact_lock(hashtext('advisor.catalog'))`);
    for (const p of catalog.plans) {
      const label = `${p.code} v${p.version}`;
      const isTrial = p.trialDays !== undefined;
      await client.query(
        `INSERT INTO plans (id, code, name, description, is_trial) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (code) DO NOTHING`,
        [newId(), p.code, p.name, p.description, isTrial],
      );
      const { rows } = await client.query<{ id: string; is_trial: boolean; last: number | null }>(
        `SELECT p.id, p.is_trial, (SELECT max(version) FROM plan_versions v WHERE v.plan_id = p.id) AS last
           FROM plans p WHERE p.code = $1`,
        [p.code],
      );
      const plan = rows[0]!;
      if (plan.is_trial !== isTrial) {
        throw new Error(`${p.code}: um plano de teste não vira plano pago (nem o contrário)`);
      }
      if (plan.last !== null && p.version <= plan.last) {
        skipped.push(label);
        continue;
      }
      const versionId = newId();
      await client.query(
        `INSERT INTO plan_versions (id, plan_id, version, trial_days, grace_days, invoice_lead_days)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [
          versionId,
          plan.id,
          p.version,
          p.trialDays ?? null,
          p.graceDays ?? null,
          p.invoiceLeadDays,
        ],
      );
      for (const [k, v] of Object.entries(p.features)) {
        await client.query('INSERT INTO plan_features VALUES ($1, $2, $3)', [versionId, k, v]);
      }
      for (const [k, v] of Object.entries(p.limits)) {
        await client.query('INSERT INTO plan_limits VALUES ($1, $2, $3)', [versionId, k, v]);
      }
      for (const price of p.prices) {
        await client.query(
          `INSERT INTO plan_prices (id, plan_version_id, "interval", amount_cents, currency)
           VALUES ($1, $2, $3, $4, $5)`,
          [newId(), versionId, price.interval, price.amountCents, price.currency],
        );
      }
      await client.query(
        `UPDATE plan_versions SET valid_to = $2
          WHERE plan_id = $1 AND status = 'published' AND valid_to IS NULL`,
        [plan.id, now],
      );
      await client.query(
        `UPDATE plan_versions SET status = 'published', valid_from = $2 WHERE id = $1`,
        [versionId, now],
      );
      // Nome e descrição são só apresentação; o que foi contratado está na versão.
      await client.query('UPDATE plans SET name = $2, description = $3 WHERE id = $1', [
        plan.id,
        p.name,
        p.description,
      ]);
      published.push(label);
    }
    await client.query('COMMIT');
    return { published, skipped };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}
