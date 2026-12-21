-- 0007 — Aceite de convite: quem só tem o token não altera o convite.
--
-- A política invitations_update (0001) libera o UPDATE por dois caminhos: o contexto da
-- organização (app.org_id) ou o hash do token (app.invitation_token_hash). No segundo, o WITH CHECK
-- só exige que o token_hash continue igual ao do contexto, então nada impedia mudar
-- organization_id, role, email ou expires_at do convite. O backend de hoje só grava accepted_at,
-- e já com o contexto da organização; isto é defesa em profundidade.
--
-- Regra: quando o UPDATE vem apenas pelo token (sem app.org_id da organização do convite), a
-- única mudança permitida é marcar o aceite (accepted_at de NULL para uma data).
CREATE FUNCTION advisor.invitations_token_update_guard() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, advisor
  AS $$
BEGIN
  IF advisor.current_org_id() IS DISTINCT FROM OLD.organization_id
     AND OLD.token_hash = advisor.current_invitation_token_hash() THEN
    IF NEW.id IS DISTINCT FROM OLD.id
       OR NEW.organization_id IS DISTINCT FROM OLD.organization_id
       OR NEW.email IS DISTINCT FROM OLD.email
       OR NEW.role IS DISTINCT FROM OLD.role
       OR NEW.token_hash IS DISTINCT FROM OLD.token_hash
       OR NEW.invited_by IS DISTINCT FROM OLD.invited_by
       OR NEW.expires_at IS DISTINCT FROM OLD.expires_at
       OR NEW.revoked_at IS DISTINCT FROM OLD.revoked_at
       OR NEW.created_at IS DISTINCT FROM OLD.created_at
       OR OLD.accepted_at IS NOT NULL
       OR NEW.accepted_at IS NULL THEN
      RAISE EXCEPTION 'convite: pelo token só é permitido registrar o aceite'
        USING ERRCODE = '42501';
    END IF;
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER invitations_token_update_guard
  BEFORE UPDATE ON advisor.invitations
  FOR EACH ROW EXECUTE FUNCTION advisor.invitations_token_update_guard();
