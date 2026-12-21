-- 0004 — Agent Gateway (Sprint 3: E09-02..06, E09-18): agentes, tokens de enrollment, credenciais,
-- instâncias de banco (mínimo para config remota e ingestão) e recibos de lotes de telemetria.
-- Referência: docs/DATABASE_MODEL.md §4 e docs/SECURITY.md §9.
--
-- Contexto RLS novo:
--   app.enrollment_token_hash — no POST /agent/v1/enroll o agente ainda não tem organização: o acesso
--                               vem de conhecer o token (mesmo padrão do aceite de convite).
--   app.agent_id              — na autenticação HMAC, o backend só sabe o agentId do cabeçalho:
--                               enxerga a linha do agente e a credencial dele, nada mais. Depois de
--                               validar a assinatura passa a usar app.org_id da linha do agente.

CREATE FUNCTION advisor.current_agent_id() RETURNS uuid
  LANGUAGE sql STABLE
  AS $$ SELECT NULLIF(current_setting('app.agent_id', true), '')::uuid $$;

CREATE FUNCTION advisor.current_enrollment_token_hash() RETURNS text
  LANGUAGE sql STABLE
  AS $$ SELECT NULLIF(current_setting('app.enrollment_token_hash', true), '') $$;

-- ---------------------------------------------------------------------------
-- Agentes (pré-cadastrados no app; o status é derivado das datas)
-- ---------------------------------------------------------------------------
CREATE TABLE advisor.agents (
  id                 uuid PRIMARY KEY,
  organization_id    uuid NOT NULL REFERENCES advisor.organizations (id),
  name               text NOT NULL CHECK (char_length(name) BETWEEN 2 AND 80),
  os                 text NOT NULL CHECK (os IN ('linux', 'windows')),
  -- Preenchidos pelo agente no enrollment/heartbeat (informativos, nunca autoridade).
  hostname           text NULL,
  arch               text NULL CHECK (arch IN ('amd64', 'arm64')),
  os_version         text NULL,
  agent_version      text NULL,
  enrolled_at        timestamptz NULL,
  last_heartbeat_at  timestamptz NULL,
  last_seen_ip       inet NULL,
  -- Último heartbeat (buffer, coletores). Sem segredos: o contrato só tem códigos e mensagens curtas.
  last_heartbeat     jsonb NULL,
  config_version     text NULL,
  revoked_at         timestamptz NULL,
  revoked_by         uuid NULL REFERENCES advisor.users (id),
  created_by         uuid NOT NULL REFERENCES advisor.users (id),
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  -- Alvo das FKs compostas: filho e agente sempre da mesma organização, mesmo que a aplicação erre
  -- (a checagem de FK não passa pelo RLS).
  UNIQUE (organization_id, id)
);
CREATE UNIQUE INDEX agents_unique_name ON advisor.agents (organization_id, lower(name))
  WHERE revoked_at IS NULL;
CREATE INDEX agents_by_org ON advisor.agents (organization_id, created_at DESC);

-- Token de uso único do comando de instalação (só o SHA-256 fica no banco).
CREATE TABLE advisor.agent_enrollment_tokens (
  id               uuid PRIMARY KEY,
  organization_id  uuid NOT NULL REFERENCES advisor.organizations (id),
  agent_id         uuid NOT NULL,
  token_hash       text NOT NULL UNIQUE,
  expires_at       timestamptz NOT NULL,
  used_at          timestamptz NULL,
  revoked_at       timestamptz NULL,
  created_by       uuid NOT NULL REFERENCES advisor.users (id),
  created_at       timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (organization_id, agent_id) REFERENCES advisor.agents (organization_id, id)
);
-- Gerar um comando novo revoga o anterior: no máximo um token pendente por agente.
CREATE UNIQUE INDEX agent_enrollment_tokens_one_pending
  ON advisor.agent_enrollment_tokens (agent_id) WHERE used_at IS NULL AND revoked_at IS NULL;

-- Credencial individual (segredo HMAC). Guardada cifrada (AES-256-GCM, chave fora do banco):
-- o servidor precisa do segredo para verificar a assinatura, então hash não serve.
CREATE TABLE advisor.agent_credentials (
  id                 uuid PRIMARY KEY,
  organization_id    uuid NOT NULL REFERENCES advisor.organizations (id),
  agent_id           uuid NOT NULL,
  secret_ciphertext  bytea NOT NULL,
  key_version        smallint NOT NULL,
  fingerprint        text NOT NULL,
  created_at         timestamptz NOT NULL DEFAULT now(),
  revoked_at         timestamptz NULL,
  FOREIGN KEY (organization_id, agent_id) REFERENCES advisor.agents (organization_id, id)
);
CREATE UNIQUE INDEX agent_credentials_one_active
  ON advisor.agent_credentials (agent_id) WHERE revoked_at IS NULL;

-- ---------------------------------------------------------------------------
-- Instâncias de banco (sem credencial do banco do cliente: ela fica só no agente)
-- ---------------------------------------------------------------------------
CREATE TABLE advisor.database_instances (
  id                           uuid PRIMARY KEY,
  organization_id              uuid NOT NULL REFERENCES advisor.organizations (id),
  agent_id                     uuid NOT NULL,
  name                         text NOT NULL CHECK (char_length(name) BETWEEN 2 AND 120),
  engine                       text NOT NULL CHECK (engine IN ('sqlserver', 'oracle', 'postgresql')),
  environment                  text NOT NULL
                               CHECK (environment IN ('production', 'staging', 'development', 'other')),
  collection_interval_seconds  int NULL CHECK (collection_interval_seconds BETWEEN 15 AND 3600),
  created_by                   uuid NOT NULL REFERENCES advisor.users (id),
  created_at                   timestamptz NOT NULL DEFAULT now(),
  updated_at                   timestamptz NOT NULL DEFAULT now(),
  deleted_at                   timestamptz NULL,
  FOREIGN KEY (organization_id, agent_id) REFERENCES advisor.agents (organization_id, id)
);
CREATE UNIQUE INDEX database_instances_unique_name
  ON advisor.database_instances (organization_id, lower(name)) WHERE deleted_at IS NULL;
CREATE INDEX database_instances_by_agent ON advisor.database_instances (agent_id)
  WHERE deleted_at IS NULL;

-- ---------------------------------------------------------------------------
-- Recibos de lotes de telemetria (idempotência por agente; retenção de 7 dias)
-- ---------------------------------------------------------------------------
CREATE TABLE advisor.ingestion_batches (
  agent_id         uuid NOT NULL,
  batch_id         uuid NOT NULL,
  organization_id  uuid NOT NULL REFERENCES advisor.organizations (id),
  samples          int  NOT NULL CHECK (samples >= 0),
  -- received: recibo gravado, escrita no VictoriaMetrics pendente (um reenvio tenta de novo);
  -- stored: amostras gravadas.
  status           text NOT NULL CHECK (status IN ('received', 'stored')),
  received_at      timestamptz NOT NULL DEFAULT now(),
  stored_at        timestamptz NULL,
  PRIMARY KEY (agent_id, batch_id),
  FOREIGN KEY (organization_id, agent_id) REFERENCES advisor.agents (organization_id, id)
);
CREATE INDEX ingestion_batches_by_received ON advisor.ingestion_batches (received_at);

-- ---------------------------------------------------------------------------
-- RLS
-- ---------------------------------------------------------------------------
ALTER TABLE advisor.agents ENABLE ROW LEVEL SECURITY;
ALTER TABLE advisor.agents FORCE ROW LEVEL SECURITY;
CREATE POLICY agents_select ON advisor.agents FOR SELECT
  USING (organization_id = advisor.current_org_id() OR id = advisor.current_agent_id());
CREATE POLICY agents_insert ON advisor.agents FOR INSERT
  WITH CHECK (organization_id = advisor.current_org_id());
CREATE POLICY agents_update ON advisor.agents FOR UPDATE
  USING (organization_id = advisor.current_org_id())
  WITH CHECK (organization_id = advisor.current_org_id());

ALTER TABLE advisor.agent_enrollment_tokens ENABLE ROW LEVEL SECURITY;
ALTER TABLE advisor.agent_enrollment_tokens FORCE ROW LEVEL SECURITY;
CREATE POLICY agent_enrollment_tokens_select ON advisor.agent_enrollment_tokens FOR SELECT
  USING (
    organization_id = advisor.current_org_id()
    OR token_hash = advisor.current_enrollment_token_hash()
  );
CREATE POLICY agent_enrollment_tokens_insert ON advisor.agent_enrollment_tokens FOR INSERT
  WITH CHECK (organization_id = advisor.current_org_id());
CREATE POLICY agent_enrollment_tokens_update ON advisor.agent_enrollment_tokens FOR UPDATE
  USING (organization_id = advisor.current_org_id())
  WITH CHECK (organization_id = advisor.current_org_id());

ALTER TABLE advisor.agent_credentials ENABLE ROW LEVEL SECURITY;
ALTER TABLE advisor.agent_credentials FORCE ROW LEVEL SECURITY;
CREATE POLICY agent_credentials_select ON advisor.agent_credentials FOR SELECT
  USING (organization_id = advisor.current_org_id() OR agent_id = advisor.current_agent_id());
CREATE POLICY agent_credentials_insert ON advisor.agent_credentials FOR INSERT
  WITH CHECK (organization_id = advisor.current_org_id());
CREATE POLICY agent_credentials_update ON advisor.agent_credentials FOR UPDATE
  USING (organization_id = advisor.current_org_id())
  WITH CHECK (organization_id = advisor.current_org_id());

ALTER TABLE advisor.database_instances ENABLE ROW LEVEL SECURITY;
ALTER TABLE advisor.database_instances FORCE ROW LEVEL SECURITY;
CREATE POLICY database_instances_tenant ON advisor.database_instances
  USING (organization_id = advisor.current_org_id())
  WITH CHECK (organization_id = advisor.current_org_id());

ALTER TABLE advisor.ingestion_batches ENABLE ROW LEVEL SECURITY;
ALTER TABLE advisor.ingestion_batches FORCE ROW LEVEL SECURITY;
CREATE POLICY ingestion_batches_tenant ON advisor.ingestion_batches
  USING (organization_id = advisor.current_org_id())
  WITH CHECK (organization_id = advisor.current_org_id());

-- Expurgo de organização encerrada (D-12): mesmas regras da 0003.
CREATE POLICY agents_purge_delete ON advisor.agents FOR DELETE TO advisor_migrator
  USING (advisor.organization_purge_due(organization_id));
CREATE POLICY agent_enrollment_tokens_purge_delete ON advisor.agent_enrollment_tokens
  FOR DELETE TO advisor_migrator USING (advisor.organization_purge_due(organization_id));
CREATE POLICY agent_credentials_purge_delete ON advisor.agent_credentials
  FOR DELETE TO advisor_migrator USING (advisor.organization_purge_due(organization_id));
CREATE POLICY database_instances_purge_delete ON advisor.database_instances
  FOR DELETE TO advisor_migrator USING (advisor.organization_purge_due(organization_id));
-- Recibos: além do expurgo da organização, vencem em 7 dias (só servem para idempotência).
CREATE POLICY ingestion_batches_retention_select ON advisor.ingestion_batches
  FOR SELECT TO advisor_migrator USING (received_at < now() - interval '7 days');
CREATE POLICY ingestion_batches_purge_delete ON advisor.ingestion_batches
  FOR DELETE TO advisor_migrator
  USING (
    advisor.organization_purge_due(organization_id)
    OR received_at < now() - interval '7 days'
  );

-- Recibos com mais de 7 dias (no máximo p_limit por chamada). Devolve quantos apagou.
CREATE FUNCTION advisor.purge_expired_ingestion_batches(p_limit integer DEFAULT 10000)
  RETURNS integer
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = advisor, pg_temp
  AS $$
  DECLARE
    n integer;
  BEGIN
    DELETE FROM advisor.ingestion_batches b
     WHERE (b.agent_id, b.batch_id) IN (
       SELECT x.agent_id, x.batch_id FROM advisor.ingestion_batches x
        WHERE x.received_at < now() - interval '7 days'
        LIMIT p_limit);
    GET DIAGNOSTICS n = ROW_COUNT;
    RETURN n;
  END
  $$;
REVOKE ALL ON FUNCTION advisor.purge_expired_ingestion_batches(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION advisor.purge_expired_ingestion_batches(integer) TO advisor_app;

-- A função de expurgo da 0003 passa a apagar também as tabelas novas (filhas antes das mães).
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
      DELETE FROM advisor.ingestion_batches b WHERE b.organization_id = org.id;
      DELETE FROM advisor.database_instances d WHERE d.organization_id = org.id;
      GET DIAGNOSTICS n_instances = ROW_COUNT;
      DELETE FROM advisor.agent_credentials c WHERE c.organization_id = org.id;
      DELETE FROM advisor.agent_enrollment_tokens t WHERE t.organization_id = org.id;
      DELETE FROM advisor.agents g WHERE g.organization_id = org.id;
      GET DIAGNOSTICS n_agents = ROW_COUNT;
      DELETE FROM advisor.audit_logs a WHERE a.organization_id = org.id;
      GET DIAGNOSTICS n_audit = ROW_COUNT;
      DELETE FROM advisor.invitations i WHERE i.organization_id = org.id;
      GET DIAGNOSTICS n_invitations = ROW_COUNT;
      DELETE FROM advisor.memberships m WHERE m.organization_id = org.id;
      GET DIAGNOSTICS n_members = ROW_COUNT;
      DELETE FROM advisor.organizations o WHERE o.id = org.id;
      counts := jsonb_build_object(
        'memberships', n_members, 'invitations', n_invitations, 'auditLogs', n_audit,
        'agents', n_agents, 'instances', n_instances);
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

-- ---------------------------------------------------------------------------
-- Permissões do papel da aplicação (sem DELETE)
-- ---------------------------------------------------------------------------
GRANT SELECT, INSERT, UPDATE ON
  advisor.agents,
  advisor.agent_enrollment_tokens,
  advisor.agent_credentials,
  advisor.database_instances,
  advisor.ingestion_batches
  TO advisor_app;
