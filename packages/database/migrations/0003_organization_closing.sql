-- 0003 — Encerramento de organização (E01-23).
-- Decisão do produto (DECISIONS D-12): encerrada, a organização fica bloqueada na hora e os dados
-- são apagados 30 dias depois. Até lá o owner pode reabrir.
--
-- O papel da aplicação (advisor_app) continua SEM DELETE. A exclusão acontece só dentro da função
-- advisor.purge_closed_organizations(), que roda como dona das tabelas (SECURITY DEFINER) e ainda
-- assim passa pelo RLS: as políticas de DELETE abaixo só deixam apagar o que pertence a uma
-- organização encerrada cujo prazo venceu. Um bug na aplicação não consegue apagar dados ativos.

ALTER TABLE advisor.organizations
  ADD COLUMN closed_at   timestamptz NULL,
  ADD COLUMN closed_by   uuid NULL REFERENCES advisor.users (id),
  ADD COLUMN purge_after timestamptz NULL,
  ADD CONSTRAINT organizations_closed_has_dates
    CHECK (status <> 'closed' OR (closed_at IS NOT NULL AND purge_after IS NOT NULL));

CREATE INDEX organizations_purge_due ON advisor.organizations (purge_after) WHERE status = 'closed';

-- Organização encerrada e com prazo vencido (usada pelas políticas de expurgo).
CREATE FUNCTION advisor.organization_purge_due(org uuid) RETURNS boolean
  LANGUAGE sql STABLE
  AS $$
    SELECT EXISTS (
      SELECT 1 FROM advisor.organizations o
       WHERE o.id = org AND o.status = 'closed' AND o.purge_after <= now()
    )
  $$;

-- Políticas de expurgo: valem só para a dona das tabelas (a função abaixo). advisor_app não tem
-- DELETE nem enxerga organizações de outros tenants por elas.
CREATE POLICY organizations_purge_select ON advisor.organizations FOR SELECT TO advisor_migrator
  USING (status = 'closed' AND purge_after <= now());
CREATE POLICY organizations_purge_delete ON advisor.organizations FOR DELETE TO advisor_migrator
  USING (status = 'closed' AND purge_after <= now());
CREATE POLICY memberships_purge_delete ON advisor.memberships FOR DELETE TO advisor_migrator
  USING (advisor.organization_purge_due(organization_id));
CREATE POLICY invitations_purge_delete ON advisor.invitations FOR DELETE TO advisor_migrator
  USING (advisor.organization_purge_due(organization_id));
CREATE POLICY audit_logs_purge_delete ON advisor.audit_logs FOR DELETE TO advisor_migrator
  USING (advisor.organization_purge_due(organization_id));

-- Apaga as organizações vencidas (no máximo p_limit por chamada) e devolve os ids apagados.
-- Fica um registro global de auditoria (organization_id NULL) por organização apagada, sem nome
-- nem dados dela. Tabelas novas com organization_id precisam entrar aqui E ganhar política de
-- expurgo (checado por teste de integração).
CREATE FUNCTION advisor.purge_closed_organizations(p_limit integer DEFAULT 100)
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
  BEGIN
    -- Uma execução por vez (vários workers): os demais saem sem fazer nada.
    IF NOT pg_try_advisory_xact_lock(hashtext('advisor.purge_closed_organizations')) THEN
      RETURN;
    END IF;
    FOR org IN
      SELECT o.id FROM advisor.organizations o
       WHERE o.status = 'closed' AND o.purge_after <= now()
       ORDER BY o.purge_after
       LIMIT p_limit
    LOOP
      -- As políticas de leitura dos filhos exigem o contexto do tenant (como na aplicação).
      PERFORM set_config('app.org_id', org.id::text, true);
      DELETE FROM advisor.audit_logs a WHERE a.organization_id = org.id;
      GET DIAGNOSTICS n_audit = ROW_COUNT;
      DELETE FROM advisor.invitations i WHERE i.organization_id = org.id;
      GET DIAGNOSTICS n_invitations = ROW_COUNT;
      DELETE FROM advisor.memberships m WHERE m.organization_id = org.id;
      GET DIAGNOSTICS n_members = ROW_COUNT;
      DELETE FROM advisor.organizations o WHERE o.id = org.id;
      counts := jsonb_build_object(
        'memberships', n_members, 'invitations', n_invitations, 'auditLogs', n_audit);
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

REVOKE ALL ON FUNCTION advisor.purge_closed_organizations(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION advisor.purge_closed_organizations(integer) TO advisor_app;
