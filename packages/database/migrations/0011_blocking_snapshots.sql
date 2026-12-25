-- 0011 — Quem causa o bloqueio (E10-14, T-123).
--
-- Só a última foto de cada banco (uma linha por banco), sem histórico: sessões que seguravam
-- outras, com usuário e programa informados pelo banco do cliente. O formato é validado pelo
-- contrato (packages/contracts, blockingSnapshotSchema) antes de gravar. A foto some com o banco
-- (a remoção no app é lógica, então o InstancesService a apaga na mesma transação) e com a
-- organização (expurgo).
CREATE TABLE advisor.blocking_snapshots (
  instance_id      uuid PRIMARY KEY,
  organization_id  uuid NOT NULL REFERENCES advisor.organizations (id),
  collected_at     timestamptz NOT NULL,
  -- Teto técnico: 10 sessões com textos de até 128 caracteres cabem com folga.
  sessions         jsonb NOT NULL CHECK (jsonb_typeof(sessions) = 'array' AND octet_length(sessions::text) <= 32768),
  received_at      timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (organization_id, instance_id) REFERENCES advisor.database_instances (organization_id, id)
);
CREATE INDEX blocking_snapshots_by_org ON advisor.blocking_snapshots (organization_id);

ALTER TABLE advisor.blocking_snapshots ENABLE ROW LEVEL SECURITY;
ALTER TABLE advisor.blocking_snapshots FORCE ROW LEVEL SECURITY;
CREATE POLICY blocking_snapshots_tenant ON advisor.blocking_snapshots
  USING (organization_id = advisor.current_org_id())
  WITH CHECK (organization_id = advisor.current_org_id());
CREATE POLICY blocking_snapshots_purge_delete ON advisor.blocking_snapshots FOR DELETE TO advisor_migrator
  USING (advisor.organization_purge_due(organization_id));

GRANT SELECT, INSERT, UPDATE, DELETE ON advisor.blocking_snapshots TO advisor_app;

-- A função de expurgo passa a apagar também a foto, antes dos bancos (chave estrangeira).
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
        'panels', n_panels);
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
