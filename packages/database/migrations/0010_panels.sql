-- 0010 — Painéis personalizáveis (E10-08, T-115).
--
-- Um painel é um layout JSON versionado (formato em packages/contracts, panelLayoutSchema),
-- validado pela API antes de gravar. Cada painel tem um dono; "organization" o compartilha com os
-- membros da organização (só leitura para quem não é o dono). Removido = deleted_at (o papel da
-- aplicação não tem DELETE). Limites de quantidade vêm do EntitlementService (E10-10).
CREATE TABLE advisor.panels (
  id               uuid PRIMARY KEY,
  organization_id  uuid NOT NULL REFERENCES advisor.organizations (id),
  owner_user_id    uuid NOT NULL REFERENCES advisor.users (id),
  name             text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80),
  visibility       text NOT NULL DEFAULT 'private' CHECK (visibility IN ('private', 'organization')),
  layout_version   int NOT NULL CHECK (layout_version >= 1),
  -- Teto técnico de tamanho: o schema já limita widgets; isto barra JSON inflado por outro caminho.
  layout           jsonb NOT NULL CHECK (jsonb_typeof(layout) = 'object' AND octet_length(layout::text) <= 65536),
  -- Concorrência otimista: quem salva manda a revisão que leu (409 se outra aba salvou antes).
  revision         int NOT NULL DEFAULT 1 CHECK (revision >= 1),
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  deleted_at       timestamptz NULL
);
CREATE INDEX panels_by_org ON advisor.panels (organization_id, owner_user_id) WHERE deleted_at IS NULL;

ALTER TABLE advisor.panels ENABLE ROW LEVEL SECURITY;
ALTER TABLE advisor.panels FORCE ROW LEVEL SECURITY;
-- Lê: os próprios painéis e os compartilhados da organização do contexto.
CREATE POLICY panels_select ON advisor.panels FOR SELECT
  USING (
    organization_id = advisor.current_org_id()
    AND (owner_user_id = advisor.current_user_id() OR visibility = 'organization')
  );
-- Cria e altera: só o dono, só na organização do contexto.
CREATE POLICY panels_insert ON advisor.panels FOR INSERT
  WITH CHECK (
    organization_id = advisor.current_org_id() AND owner_user_id = advisor.current_user_id()
  );
CREATE POLICY panels_update ON advisor.panels FOR UPDATE
  USING (organization_id = advisor.current_org_id() AND owner_user_id = advisor.current_user_id())
  WITH CHECK (
    organization_id = advisor.current_org_id() AND owner_user_id = advisor.current_user_id()
  );
-- Expurgo de organização encerrada (D-12): mesma regra das outras tabelas. O DELETE com WHERE
-- também passa pela política de SELECT, e um painel privado só é visível ao dono: a função de
-- expurgo (sem usuário no contexto) precisa da própria política de leitura.
CREATE POLICY panels_purge_select ON advisor.panels FOR SELECT TO advisor_migrator
  USING (advisor.organization_purge_due(organization_id));
CREATE POLICY panels_purge_delete ON advisor.panels FOR DELETE TO advisor_migrator
  USING (advisor.organization_purge_due(organization_id));

GRANT SELECT, INSERT, UPDATE ON advisor.panels TO advisor_app;

-- Limite por organização (E10-10): a contagem inclui os painéis privados dos outros membros, que o
-- RLS esconde de quem pergunta. Só devolve o número, e só da organização do contexto.
CREATE POLICY panels_count_select ON advisor.panels FOR SELECT TO advisor_migrator
  USING (organization_id = advisor.current_org_id());
CREATE FUNCTION advisor.count_panels(p_org uuid) RETURNS integer
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = advisor, pg_temp
  AS $$
    SELECT count(*)::integer FROM advisor.panels
     WHERE organization_id = p_org AND p_org = advisor.current_org_id() AND deleted_at IS NULL
  $$;
REVOKE ALL ON FUNCTION advisor.count_panels(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION advisor.count_panels(uuid) TO advisor_app;

-- A função de expurgo passa a apagar também os painéis.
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
