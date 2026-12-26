-- 0016 — Vida comercial do cliente (E03, E04, E05, E07; T-140 a T-146).
--
-- Catálogo (sem tenant): plans, plan_versions, plan_features, plan_limits, plan_prices.
-- Billing: subscriptions, subscription_history, invoices, checkout_sessions, billing_notices.
-- Payments: payments, billing_events, provider_customers.
-- Entitlements: entitlement_snapshots.
--
-- Organização sem linha em subscriptions é PILOTO e segue com a política piloto: esta migration não
-- cria assinatura para ninguém. Nenhum preço, limite ou prazo é gravado aqui: tudo é dado do catálogo.

-- ---------------------------------------------------------------------------
-- Catálogo. A aplicação só lê; quem escreve é o papel de migração (importação do catálogo, P-23).
-- ---------------------------------------------------------------------------
CREATE TABLE advisor.plans (
  id          uuid PRIMARY KEY,
  code        text NOT NULL UNIQUE,
  name        text NOT NULL,
  description text NOT NULL DEFAULT '',
  -- Plano do teste gratuito (ARCHITECTURE I-14): não aparece à venda. No máximo um.
  is_trial    boolean NOT NULL DEFAULT false,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX plans_one_trial ON advisor.plans (is_trial) WHERE is_trial;

CREATE TABLE advisor.plan_versions (
  id                uuid PRIMARY KEY,
  plan_id           uuid NOT NULL REFERENCES advisor.plans (id),
  version           int NOT NULL CHECK (version > 0),
  status            text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published')),
  valid_from        timestamptz NULL,
  valid_to          timestamptz NULL,
  trial_days        int NULL CHECK (trial_days BETWEEN 1 AND 90),
  -- Dias em atraso antes de suspender. NULL = prazo não definido: nunca suspende sozinho (P-06).
  grace_days        int NULL CHECK (grace_days BETWEEN 0 AND 90),
  invoice_lead_days int NOT NULL DEFAULT 0 CHECK (invoice_lead_days BETWEEN 0 AND 27),
  created_at        timestamptz NOT NULL DEFAULT now(),
  UNIQUE (plan_id, version),
  CHECK (status = 'draft' OR valid_from IS NOT NULL),
  CHECK (valid_to IS NULL OR valid_to >= valid_from)
);
-- Uma versão à venda por plano.
CREATE UNIQUE INDEX plan_versions_one_current ON advisor.plan_versions (plan_id)
  WHERE status = 'published' AND valid_to IS NULL;
CREATE INDEX plan_versions_by_status ON advisor.plan_versions (status, valid_from);

CREATE TABLE advisor.plan_features (
  plan_version_id uuid NOT NULL REFERENCES advisor.plan_versions (id),
  feature_key     text NOT NULL,
  enabled         boolean NOT NULL,
  PRIMARY KEY (plan_version_id, feature_key)
);
CREATE TABLE advisor.plan_limits (
  plan_version_id uuid NOT NULL REFERENCES advisor.plan_versions (id),
  limit_key       text NOT NULL,
  value           bigint NULL CHECK (value >= 0), -- NULL = sem limite
  PRIMARY KEY (plan_version_id, limit_key)
);
CREATE TABLE advisor.plan_prices (
  id              uuid PRIMARY KEY,
  plan_version_id uuid NOT NULL REFERENCES advisor.plan_versions (id),
  "interval"      text NOT NULL CHECK ("interval" IN ('month', 'year')),
  amount_cents    bigint NOT NULL CHECK (amount_cents > 0),
  currency        char(3) NOT NULL,
  UNIQUE (plan_version_id, "interval", currency)
);

-- Versão publicada é imutável, inclusive para o dono das tabelas: só dá para encerrar a venda.
CREATE FUNCTION advisor.plan_version_guard() RETURNS trigger
  LANGUAGE plpgsql AS $$
  BEGIN
    IF OLD.status = 'published' THEN
      IF TG_OP = 'DELETE' OR (to_jsonb(NEW) - 'valid_to') IS DISTINCT FROM (to_jsonb(OLD) - 'valid_to')
         OR OLD.valid_to IS NOT NULL THEN
        RAISE EXCEPTION 'versão de plano publicada não muda: publique outra versão'
          USING ERRCODE = 'integrity_constraint_violation';
      END IF;
    END IF;
    RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
  END $$;
CREATE TRIGGER plan_version_guard BEFORE UPDATE OR DELETE ON advisor.plan_versions
  FOR EACH ROW EXECUTE FUNCTION advisor.plan_version_guard();

CREATE FUNCTION advisor.plan_version_child_guard() RETURNS trigger
  LANGUAGE plpgsql AS $$
  DECLARE
    v uuid := CASE WHEN TG_OP = 'INSERT' THEN NEW.plan_version_id ELSE OLD.plan_version_id END;
  BEGIN
    IF EXISTS (SELECT 1 FROM advisor.plan_versions p WHERE p.status = 'published'
                AND (p.id = v OR (TG_OP = 'UPDATE' AND p.id = NEW.plan_version_id))) THEN
      RAISE EXCEPTION 'versão de plano publicada não muda: publique outra versão'
        USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
  END $$;
CREATE TRIGGER plan_features_guard BEFORE INSERT OR UPDATE OR DELETE ON advisor.plan_features
  FOR EACH ROW EXECUTE FUNCTION advisor.plan_version_child_guard();
CREATE TRIGGER plan_limits_guard BEFORE INSERT OR UPDATE OR DELETE ON advisor.plan_limits
  FOR EACH ROW EXECUTE FUNCTION advisor.plan_version_child_guard();
CREATE TRIGGER plan_prices_guard BEFORE INSERT OR UPDATE OR DELETE ON advisor.plan_prices
  FOR EACH ROW EXECUTE FUNCTION advisor.plan_version_child_guard();

GRANT SELECT ON advisor.plans, advisor.plan_versions, advisor.plan_features, advisor.plan_limits,
  advisor.plan_prices TO advisor_app;

-- ---------------------------------------------------------------------------
-- Billing
-- ---------------------------------------------------------------------------
-- Uma linha por organização, para sempre: contratar de novo depois do fim volta a MESMA linha para
-- ACTIVE, e o caminho todo fica em subscription_history. Também garante um só teste por organização.
CREATE TABLE advisor.subscriptions (
  id                   uuid PRIMARY KEY,
  organization_id      uuid NOT NULL UNIQUE REFERENCES advisor.organizations (id),
  status               text NOT NULL CHECK (status IN
                         ('PENDING', 'TRIALING', 'ACTIVE', 'PAST_DUE', 'SUSPENDED', 'CANCELLED', 'EXPIRED')),
  plan_version_id      uuid NULL REFERENCES advisor.plan_versions (id),
  price_id             uuid NULL REFERENCES advisor.plan_prices (id),
  -- Troca de plano agendada: entra na próxima fatura.
  pending_price_id     uuid NULL REFERENCES advisor.plan_prices (id),
  trial_ends_at        timestamptz NULL,
  -- Último aviso de fim de teste já enviado (dias restantes).
  trial_notice_days    int NULL,
  current_period_start timestamptz NULL,
  current_period_end   timestamptz NULL,
  -- Dia do mês do ciclo: 31/jan → 28/fev → 31/mar.
  anchor_day           int NULL CHECK (anchor_day BETWEEN 1 AND 31),
  cancel_at_period_end boolean NOT NULL DEFAULT false,
  past_due_at          timestamptz NULL,
  ended_at             timestamptz NULL,
  simulated            boolean NOT NULL DEFAULT false,
  -- Próxima passagem que depende só do tempo. NULL = nada agendado.
  next_action_at       timestamptz NULL,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, id),
  CHECK (status = 'PENDING' OR plan_version_id IS NOT NULL),
  CHECK (status <> 'TRIALING' OR trial_ends_at IS NOT NULL),
  CHECK (status NOT IN ('ACTIVE', 'PAST_DUE', 'SUSPENDED')
         OR (price_id IS NOT NULL AND current_period_end IS NOT NULL AND anchor_day IS NOT NULL)),
  CHECK (status <> 'PAST_DUE' OR past_due_at IS NOT NULL)
);
CREATE INDEX subscriptions_due ON advisor.subscriptions (next_action_at) WHERE next_action_at IS NOT NULL;
CREATE INDEX subscriptions_by_version ON advisor.subscriptions (plan_version_id);
CREATE INDEX subscriptions_by_price ON advisor.subscriptions (price_id);
CREATE INDEX subscriptions_by_pending_price ON advisor.subscriptions (pending_price_id);

CREATE TABLE advisor.subscription_history (
  id              uuid PRIMARY KEY,
  organization_id uuid NOT NULL REFERENCES advisor.organizations (id),
  subscription_id uuid NOT NULL,
  event           text NOT NULL,
  from_status     text NULL,
  to_status       text NOT NULL,
  actor_type      text NOT NULL CHECK (actor_type IN ('user', 'system', 'provider')),
  actor_id        uuid NULL,
  plan_version_id uuid NULL REFERENCES advisor.plan_versions (id),
  price_id        uuid NULL REFERENCES advisor.plan_prices (id),
  occurred_at     timestamptz NOT NULL,
  FOREIGN KEY (organization_id, subscription_id) REFERENCES advisor.subscriptions (organization_id, id)
);
CREATE INDEX subscription_history_by_org ON advisor.subscription_history (organization_id, occurred_at);
CREATE INDEX subscription_history_by_version ON advisor.subscription_history (plan_version_id);
CREATE INDEX subscription_history_by_price ON advisor.subscription_history (price_id);

-- Fatura do produto (não é documento fiscal, P-16).
CREATE TABLE advisor.invoices (
  id              uuid PRIMARY KEY,
  organization_id uuid NOT NULL REFERENCES advisor.organizations (id),
  subscription_id uuid NOT NULL,
  status          text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'paid', 'void')),
  price_id        uuid NOT NULL REFERENCES advisor.plan_prices (id),
  description     text NOT NULL,
  amount_cents    bigint NOT NULL CHECK (amount_cents > 0),
  currency        char(3) NOT NULL,
  -- NULL na contratação: o período começa quando o pagamento é confirmado.
  period_start    timestamptz NULL,
  period_end      timestamptz NULL,
  due_at          timestamptz NOT NULL,
  paid_at         timestamptz NULL,
  paid_by         uuid NULL, -- payments.id
  simulated       boolean NOT NULL DEFAULT false,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, id),
  FOREIGN KEY (organization_id, subscription_id) REFERENCES advisor.subscriptions (organization_id, id),
  CHECK ((status = 'paid') = (paid_at IS NOT NULL))
);
-- No máximo uma fatura em aberto: renovação repetida ou contratação dupla não cobra duas vezes.
CREATE UNIQUE INDEX invoices_one_open ON advisor.invoices (organization_id) WHERE status = 'open';
CREATE INDEX invoices_by_org ON advisor.invoices (organization_id, created_at);
CREATE INDEX invoices_by_price ON advisor.invoices (price_id);

CREATE TABLE advisor.checkout_sessions (
  id                   uuid PRIMARY KEY,
  organization_id      uuid NOT NULL REFERENCES advisor.organizations (id),
  invoice_id           uuid NOT NULL,
  status               text NOT NULL DEFAULT 'open'
                         CHECK (status IN ('open', 'completed', 'expired', 'cancelled')),
  provider             text NOT NULL,
  provider_checkout_id text NULL,
  url                  text NULL,
  expires_at           timestamptz NULL,
  idempotency_key      text NOT NULL,
  simulated            boolean NOT NULL DEFAULT false,
  created_by           uuid NOT NULL REFERENCES advisor.users (id),
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, idempotency_key),
  FOREIGN KEY (organization_id, invoice_id) REFERENCES advisor.invoices (organization_id, id)
);
CREATE UNIQUE INDEX checkout_sessions_one_open ON advisor.checkout_sessions (organization_id)
  WHERE status = 'open';

-- Avisos por e-mail da assinatura, gravados na mesma transação da passagem (outbox).
CREATE TABLE advisor.billing_notices (
  id              uuid PRIMARY KEY,
  organization_id uuid NOT NULL REFERENCES advisor.organizations (id),
  kind            text NOT NULL,
  dedup_key       text NOT NULL,
  data            jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at      timestamptz NOT NULL,
  processed_at    timestamptz NULL,
  UNIQUE (organization_id, dedup_key)
);
CREATE INDEX billing_notices_pending ON advisor.billing_notices (organization_id, created_at)
  WHERE processed_at IS NULL;

-- ---------------------------------------------------------------------------
-- Payments
-- ---------------------------------------------------------------------------
CREATE TABLE advisor.provider_customers (
  organization_id      uuid NOT NULL REFERENCES advisor.organizations (id),
  provider             text NOT NULL,
  provider_customer_id text NOT NULL,
  created_at           timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, provider)
);

-- Evento recebido do provedor, já normalizado: o corpo cru não é guardado (pode ter dado pessoal).
-- organization_id NULL = referência que não é nossa; fica para conferência manual.
CREATE TABLE advisor.billing_events (
  id                uuid PRIMARY KEY,
  organization_id   uuid NULL REFERENCES advisor.organizations (id),
  provider          text NOT NULL,
  provider_event_id text NOT NULL,
  type              text NOT NULL,
  payload           jsonb NOT NULL,
  status            text NOT NULL DEFAULT 'received'
                      CHECK (status IN ('received', 'processed', 'ignored', 'review', 'failed')),
  reason            text NULL,
  attempts          int NOT NULL DEFAULT 0,
  next_attempt_at   timestamptz NOT NULL,
  received_at       timestamptz NOT NULL,
  processed_at      timestamptz NULL,
  UNIQUE (provider, provider_event_id)
);
CREATE INDEX billing_events_by_org ON advisor.billing_events (organization_id, received_at);
CREATE INDEX billing_events_pending ON advisor.billing_events (next_attempt_at) WHERE status = 'received';

CREATE TABLE advisor.payments (
  id                  uuid PRIMARY KEY,
  organization_id     uuid NOT NULL REFERENCES advisor.organizations (id),
  invoice_id          uuid NOT NULL,
  provider            text NOT NULL,
  provider_payment_id text NOT NULL,
  status              text NOT NULL
                        CHECK (status IN ('pending', 'failed', 'expired', 'confirmed', 'refunded', 'charged_back')),
  method              text NULL CHECK (method IN ('pix', 'card')),
  amount_cents        bigint NOT NULL,
  currency            char(3) NOT NULL,
  simulated           boolean NOT NULL,
  created_at          timestamptz NOT NULL,
  updated_at          timestamptz NOT NULL,
  UNIQUE (provider, provider_payment_id),
  FOREIGN KEY (organization_id, invoice_id) REFERENCES advisor.invoices (organization_id, id)
);
CREATE INDEX payments_by_invoice ON advisor.payments (organization_id, invoice_id);

-- ---------------------------------------------------------------------------
-- Entitlements: o que a organização pode usar agora, recalculado na transação da passagem.
-- ---------------------------------------------------------------------------
CREATE TABLE advisor.entitlement_snapshots (
  organization_id uuid PRIMARY KEY REFERENCES advisor.organizations (id),
  plan_version_id uuid NOT NULL REFERENCES advisor.plan_versions (id),
  policy_name     text NOT NULL,
  read_only       boolean NOT NULL,
  features        jsonb NOT NULL,
  limits          jsonb NOT NULL,
  -- Falso: o worker não avalia os bancos (sem coleta, todo banco pareceria parado).
  collects        boolean NOT NULL,
  updated_at      timestamptz NOT NULL
);
CREATE INDEX entitlement_snapshots_by_version ON advisor.entitlement_snapshots (plan_version_id);

-- ---------------------------------------------------------------------------
-- RLS, expurgo e permissões
-- ---------------------------------------------------------------------------
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['subscriptions', 'subscription_history', 'invoices', 'checkout_sessions',
    'billing_notices', 'provider_customers', 'billing_events', 'payments', 'entitlement_snapshots']
  LOOP
    EXECUTE format('ALTER TABLE advisor.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE advisor.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY %I ON advisor.%I USING (organization_id = advisor.current_org_id())
                      WITH CHECK (organization_id = advisor.current_org_id())', t || '_tenant', t);
    EXECUTE format('CREATE POLICY %I ON advisor.%I FOR DELETE TO advisor_migrator
                      USING (advisor.organization_purge_due(organization_id))', t || '_purge_delete', t);
  END LOOP;
END $$;

-- Sem DELETE em nada. Histórico e pagamento não se reescrevem; valor de fatura não muda.
GRANT SELECT, INSERT, UPDATE ON advisor.subscriptions, advisor.checkout_sessions,
  advisor.entitlement_snapshots TO advisor_app;
GRANT SELECT, INSERT ON advisor.subscription_history, advisor.invoices, advisor.billing_notices,
  advisor.provider_customers, advisor.payments TO advisor_app;
GRANT UPDATE (status, period_start, period_end, paid_at, paid_by, simulated, updated_at)
  ON advisor.invoices TO advisor_app;
GRANT UPDATE (processed_at) ON advisor.billing_notices TO advisor_app;
GRANT UPDATE (status, method, updated_at) ON advisor.payments TO advisor_app;
-- Evento só entra pela função abaixo.
GRANT SELECT ON advisor.billing_events TO advisor_app;
GRANT UPDATE (status, reason, attempts, next_attempt_at, processed_at) ON advisor.billing_events TO advisor_app;

-- ---------------------------------------------------------------------------
-- Funções sem organização no contexto (mesmo caso da 0006 e da 0012): políticas estreitas, só para a
-- dona das tabelas; devolvem só ids.
-- ---------------------------------------------------------------------------
CREATE POLICY checkout_sessions_event_select ON advisor.checkout_sessions FOR SELECT TO advisor_migrator
  USING (true);
CREATE POLICY billing_events_store_select ON advisor.billing_events FOR SELECT TO advisor_migrator
  USING (true);
CREATE POLICY billing_events_store_insert ON advisor.billing_events FOR INSERT TO advisor_migrator
  WITH CHECK (true);
CREATE POLICY subscriptions_schedule_select ON advisor.subscriptions FOR SELECT TO advisor_migrator
  USING (next_action_at IS NOT NULL);
CREATE POLICY billing_notices_schedule_select ON advisor.billing_notices FOR SELECT TO advisor_migrator
  USING (processed_at IS NULL);
CREATE POLICY entitlement_snapshots_schedule_select ON advisor.entitlement_snapshots
  FOR SELECT TO advisor_migrator USING (NOT collects);

-- Guarda um evento já autenticado. A organização vem da NOSSA contratação (p_reference), nunca do
-- que o provedor diz. Repetido: nada muda.
CREATE FUNCTION advisor.store_billing_event(
    p_id uuid, p_provider text, p_event_id text, p_type text, p_reference uuid, p_payload jsonb,
    p_now timestamptz)
  RETURNS text
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = advisor, pg_temp
  AS $$
  DECLARE
    org uuid;
  BEGIN
    SELECT c.organization_id INTO org FROM advisor.checkout_sessions c
     WHERE c.id = p_reference AND c.provider = p_provider;
    INSERT INTO advisor.billing_events
      (id, organization_id, provider, provider_event_id, type, payload, status, reason,
       next_attempt_at, received_at)
    VALUES (p_id, org, p_provider, p_event_id, p_type, p_payload,
            CASE WHEN org IS NULL THEN 'review' ELSE 'received' END,
            CASE WHEN org IS NULL THEN 'unknown_reference' END, p_now, p_now)
    ON CONFLICT (provider, provider_event_id) DO NOTHING;
    IF NOT FOUND THEN RETURN 'duplicate'; END IF;
    RETURN CASE WHEN org IS NULL THEN 'unmatched' ELSE 'stored' END;
  END $$;
REVOKE ALL ON FUNCTION advisor.store_billing_event(uuid, text, text, text, uuid, jsonb, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION advisor.store_billing_event(uuid, text, text, text, uuid, jsonb, timestamptz) TO advisor_app;

-- Inclui organização encerrada: dinheiro que chegou precisa ser registrado.
CREATE FUNCTION advisor.billing_events_due(p_now timestamptz, p_limit integer DEFAULT 200)
  RETURNS TABLE (organization_id uuid, event_id uuid)
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = advisor, pg_temp
  AS $$
    SELECT e.organization_id, e.id FROM advisor.billing_events e
     WHERE e.status = 'received' AND e.next_attempt_at <= p_now
     ORDER BY e.next_attempt_at, e.id LIMIT p_limit
  $$;
REVOKE ALL ON FUNCTION advisor.billing_events_due(timestamptz, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION advisor.billing_events_due(timestamptz, integer) TO advisor_app;

CREATE FUNCTION advisor.organizations_with_due_billing(p_now timestamptz, p_limit integer DEFAULT 200)
  RETURNS TABLE (organization_id uuid)
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = advisor, pg_temp
  AS $$
    SELECT s.organization_id FROM advisor.subscriptions s
      JOIN advisor.organizations o ON o.id = s.organization_id AND o.status = 'active'
     WHERE s.next_action_at <= p_now
     ORDER BY s.next_action_at LIMIT p_limit
  $$;
REVOKE ALL ON FUNCTION advisor.organizations_with_due_billing(timestamptz, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION advisor.organizations_with_due_billing(timestamptz, integer) TO advisor_app;

CREATE FUNCTION advisor.organizations_with_billing_notices(p_limit integer DEFAULT 200)
  RETURNS TABLE (organization_id uuid)
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = advisor, pg_temp
  AS $$
    SELECT o.id FROM advisor.organizations o
     WHERE o.status = 'active'
       AND EXISTS (SELECT 1 FROM advisor.billing_notices n
                    WHERE n.organization_id = o.id AND n.processed_at IS NULL)
     LIMIT p_limit
  $$;
REVOKE ALL ON FUNCTION advisor.organizations_with_billing_notices(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION advisor.organizations_with_billing_notices(integer) TO advisor_app;

-- Sem coleta por suspensão ou fim da assinatura, avaliar geraria achados e avisos falsos de "banco
-- parado". Mesma função da 0014, mais o último filtro.
CREATE OR REPLACE FUNCTION advisor.instances_due_for_evaluation(p_limit integer DEFAULT 1000, p_after uuid DEFAULT NULL)
  RETURNS TABLE (organization_id uuid, instance_id uuid)
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = advisor, pg_temp
  AS $$
    SELECT d.organization_id, d.id
      FROM advisor.database_instances d
      JOIN advisor.agents a ON a.id = d.agent_id AND a.organization_id = d.organization_id
      JOIN advisor.organizations o ON o.id = d.organization_id
     WHERE d.deleted_at IS NULL
       AND a.revoked_at IS NULL
       AND a.enrolled_at IS NOT NULL
       AND o.status = 'active'
       AND d.id > COALESCE(p_after, '00000000-0000-0000-0000-000000000000'::uuid)
       AND NOT EXISTS (SELECT 1 FROM advisor.entitlement_snapshots s
                        WHERE s.organization_id = d.organization_id AND NOT s.collects)
     ORDER BY d.id
     LIMIT p_limit
  $$;

-- O expurgo de organização encerrada passa a apagar também a parte comercial.
CREATE OR REPLACE FUNCTION advisor.purge_closed_organizations(p_limit integer DEFAULT 100)
  RETURNS TABLE (organization_id uuid)
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = advisor, pg_temp
  AS $$
  DECLARE
    org record;
    counts jsonb;
    n_members integer;
    n_invitations integer;
    n_audit integer;
    n_agents integer;
    n_instances integer;
    n_findings integer;
    n_panels integer;
    n_invoices integer;
  BEGIN
    IF NOT pg_try_advisory_xact_lock(hashtext('advisor.purge_closed_organizations')) THEN
      RETURN;
    END IF;
    FOR org IN
      SELECT o.id FROM advisor.organizations o
       WHERE o.status = 'closed' AND o.purge_after <= now()
       ORDER BY o.purge_after
       LIMIT p_limit
    LOOP
      PERFORM set_config('app.org_id', org.id::text, true);
      DELETE FROM advisor.panels p WHERE p.organization_id = org.id;
      GET DIAGNOSTICS n_panels = ROW_COUNT;
      DELETE FROM advisor.alert_deliveries x WHERE x.organization_id = org.id;
      DELETE FROM advisor.alert_events v WHERE v.organization_id = org.id;
      DELETE FROM advisor.alert_destinations t WHERE t.organization_id = org.id;
      DELETE FROM advisor.finding_evidences e WHERE e.organization_id = org.id;
      DELETE FROM advisor.findings f WHERE f.organization_id = org.id;
      GET DIAGNOSTICS n_findings = ROW_COUNT;
      DELETE FROM advisor.ingestion_batches b WHERE b.organization_id = org.id;
      DELETE FROM advisor.blocking_snapshots s WHERE s.organization_id = org.id;
      DELETE FROM advisor.database_instances d WHERE d.organization_id = org.id;
      GET DIAGNOSTICS n_instances = ROW_COUNT;
      DELETE FROM advisor.agent_credentials c WHERE c.organization_id = org.id;
      DELETE FROM advisor.agent_enrollment_tokens t WHERE t.organization_id = org.id;
      DELETE FROM advisor.agents g WHERE g.organization_id = org.id;
      GET DIAGNOSTICS n_agents = ROW_COUNT;
      DELETE FROM advisor.entitlement_snapshots s WHERE s.organization_id = org.id;
      DELETE FROM advisor.billing_notices n WHERE n.organization_id = org.id;
      DELETE FROM advisor.payments y WHERE y.organization_id = org.id;
      DELETE FROM advisor.billing_events v WHERE v.organization_id = org.id;
      DELETE FROM advisor.provider_customers c WHERE c.organization_id = org.id;
      DELETE FROM advisor.checkout_sessions c WHERE c.organization_id = org.id;
      DELETE FROM advisor.invoices i WHERE i.organization_id = org.id;
      GET DIAGNOSTICS n_invoices = ROW_COUNT;
      DELETE FROM advisor.subscription_history h WHERE h.organization_id = org.id;
      DELETE FROM advisor.subscriptions s WHERE s.organization_id = org.id;
      DELETE FROM advisor.audit_logs a WHERE a.organization_id = org.id;
      GET DIAGNOSTICS n_audit = ROW_COUNT;
      DELETE FROM advisor.invitations i WHERE i.organization_id = org.id;
      GET DIAGNOSTICS n_invitations = ROW_COUNT;
      DELETE FROM advisor.memberships m WHERE m.organization_id = org.id;
      GET DIAGNOSTICS n_members = ROW_COUNT;
      DELETE FROM advisor.organizations o WHERE o.id = org.id;
      counts := jsonb_build_object(
        'memberships', n_members, 'invitations', n_invitations, 'auditLogs', n_audit,
        'agents', n_agents, 'instances', n_instances, 'findings', n_findings,
        'panels', n_panels, 'invoices', n_invoices);
      INSERT INTO advisor.audit_logs
        (id, organization_id, actor_type, actor_id, action, target_type, target_id, metadata)
      VALUES
        (gen_random_uuid(), NULL, 'system', NULL, 'organization.purged', 'organization', org.id, counts);
      organization_id := org.id;
      RETURN NEXT;
    END LOOP;
    PERFORM set_config('app.org_id', '', true);
  END
  $$;
