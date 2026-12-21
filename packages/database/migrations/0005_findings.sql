-- 0005 — Diagnósticos (Sprint 6: E11-11): achados (findings) produzidos pelo rule engine
-- (packages/diagnostics) e as evidências que os sustentam. Referência: docs/DIAGNOSTICS.md §5 e
-- docs/DATABASE_MODEL.md §4.
--
-- Ciclo de vida: NEW → OPEN (detectado de novo numa avaliação posterior) → ACKNOWLEDGED/SUPPRESSED
-- (pelo usuário) → RESOLVED (só automático, com evidência de uma avaliação sem o problema).
-- No máximo um achado não resolvido por dedup_key e organização.

-- Alvo das FKs compostas: achado e banco sempre da mesma organização.
ALTER TABLE advisor.database_instances
  ADD CONSTRAINT database_instances_org_id_unique UNIQUE (organization_id, id);

CREATE TABLE advisor.findings (
  id                 uuid PRIMARY KEY,
  organization_id    uuid NOT NULL REFERENCES advisor.organizations (id),
  instance_id        uuid NOT NULL,
  rule_id            text NOT NULL CHECK (rule_id ~ '^DB-[0-9]{3}$'),
  rule_version       int  NOT NULL CHECK (rule_version >= 1),
  rule_set_version   int  NOT NULL CHECK (rule_set_version >= 1),
  dedup_key          text NOT NULL CHECK (char_length(dedup_key) BETWEEN 1 AND 300),
  subject            text NOT NULL CHECK (char_length(subject) BETWEEN 1 AND 200),
  severity           text NOT NULL CHECK (severity IN ('CRITICAL', 'HIGH', 'MEDIUM', 'LOW', 'INFO')),
  dimension          text NOT NULL CHECK (dimension IN
                       ('disponibilidade', 'performance', 'concorrencia', 'capacidade', 'saude_operacional')),
  status             text NOT NULL CHECK (status IN ('NEW', 'OPEN', 'ACKNOWLEDGED', 'RESOLVED', 'SUPPRESSED')),
  title              text NOT NULL,
  summary            text NOT NULL,
  recommendation     text NOT NULL,
  -- Parâmetros usados na última detecção: { nome: { value, provisional } }.
  params             jsonb NOT NULL,
  first_seen_at      timestamptz NOT NULL,
  last_seen_at       timestamptz NOT NULL,
  occurrences        int NOT NULL DEFAULT 1 CHECK (occurrences >= 1),
  resolved_at        timestamptz NULL,
  status_changed_at  timestamptz NOT NULL DEFAULT now(),
  -- NULL quando a mudança foi do sistema (detecção, resolução automática).
  status_changed_by  uuid NULL REFERENCES advisor.users (id),
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, id),
  FOREIGN KEY (organization_id, instance_id)
    REFERENCES advisor.database_instances (organization_id, id),
  CHECK ((status = 'RESOLVED') = (resolved_at IS NOT NULL)),
  CHECK (last_seen_at >= first_seen_at)
);
CREATE UNIQUE INDEX findings_one_unresolved ON advisor.findings (organization_id, dedup_key)
  WHERE status <> 'RESOLVED';
CREATE INDEX findings_by_org ON advisor.findings (organization_id, status, last_seen_at DESC);
CREATE INDEX findings_by_instance ON advisor.findings (instance_id, rule_id)
  WHERE status <> 'RESOLVED';

-- Evidências: só inserção (append-only). Guardadas na detecção, no agravamento de severidade e
-- na resolução — não a cada avaliação, para o volume não crescer com o tempo.
CREATE TABLE advisor.finding_evidences (
  id               uuid PRIMARY KEY,
  organization_id  uuid NOT NULL REFERENCES advisor.organizations (id),
  finding_id       uuid NOT NULL,
  role             text NOT NULL CHECK (role IN ('detected', 'escalated', 'resolved')),
  window_start     timestamptz NOT NULL,
  window_end       timestamptz NOT NULL,
  ref              text NOT NULL CHECK (ref ~ '^E[0-9]{1,3}$'),
  kind             text NOT NULL CHECK (kind IN ('series', 'absence', 'threshold', 'resolution')),
  description      text NOT NULL,
  metric           text NULL,
  labels           jsonb NULL,
  -- [{ t: epoch ms, v: número }], no máximo 120 pontos (MAX_EVIDENCE_POINTS).
  points           jsonb NULL,
  evidence_values  jsonb NULL,
  truncated        boolean NOT NULL DEFAULT false,
  created_at       timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (organization_id, finding_id) REFERENCES advisor.findings (organization_id, id),
  UNIQUE (finding_id, role, window_end, ref)
);
CREATE INDEX finding_evidences_by_finding ON advisor.finding_evidences (finding_id, window_end);

-- ---------------------------------------------------------------------------
-- RLS
-- ---------------------------------------------------------------------------
ALTER TABLE advisor.findings ENABLE ROW LEVEL SECURITY;
ALTER TABLE advisor.findings FORCE ROW LEVEL SECURITY;
CREATE POLICY findings_tenant ON advisor.findings
  USING (organization_id = advisor.current_org_id())
  WITH CHECK (organization_id = advisor.current_org_id());

ALTER TABLE advisor.finding_evidences ENABLE ROW LEVEL SECURITY;
ALTER TABLE advisor.finding_evidences FORCE ROW LEVEL SECURITY;
CREATE POLICY finding_evidences_select ON advisor.finding_evidences FOR SELECT
  USING (organization_id = advisor.current_org_id());
CREATE POLICY finding_evidences_insert ON advisor.finding_evidences FOR INSERT
  WITH CHECK (organization_id = advisor.current_org_id());

-- Expurgo de organização encerrada (D-12): mesmas regras da 0003/0004.
CREATE POLICY findings_purge_delete ON advisor.findings FOR DELETE TO advisor_migrator
  USING (advisor.organization_purge_due(organization_id));
CREATE POLICY finding_evidences_purge_delete ON advisor.finding_evidences
  FOR DELETE TO advisor_migrator USING (advisor.organization_purge_due(organization_id));

GRANT SELECT, INSERT, UPDATE ON advisor.findings TO advisor_app;
GRANT SELECT, INSERT ON advisor.finding_evidences TO advisor_app;

-- ---------------------------------------------------------------------------
-- Agenda das avaliações: o worker precisa saber, sem contexto de organização, quais bancos
-- avaliar. Devolve só identificadores (nada de nome, métrica ou achado) de bancos ativos,
-- de agentes não revogados, em organizações ativas.
-- ---------------------------------------------------------------------------
CREATE FUNCTION advisor.instances_due_for_evaluation(p_limit integer DEFAULT 1000)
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
     ORDER BY d.id
     LIMIT p_limit
  $$;
REVOKE ALL ON FUNCTION advisor.instances_due_for_evaluation(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION advisor.instances_due_for_evaluation(integer) TO advisor_app;

-- A função de expurgo passa a apagar também achados e evidências (filhas antes das mães).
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
      DELETE FROM advisor.finding_evidences e WHERE e.organization_id = org.id;
      DELETE FROM advisor.findings f WHERE f.organization_id = org.id;
      GET DIAGNOSTICS n_findings = ROW_COUNT;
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
        'agents', n_agents, 'instances', n_instances, 'findings', n_findings);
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
