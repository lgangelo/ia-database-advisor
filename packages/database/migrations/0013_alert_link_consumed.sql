-- Conexão do Telegram (E14, T-128): o código é de uso único em qualquer resultado, também quando a
-- conversa já recebe os avisos da organização. A função passa a devolver a organização e o destino,
-- para o worker registrar a conexão na auditoria.
DROP FUNCTION advisor.link_telegram_destination(text, text, text);
CREATE FUNCTION advisor.link_telegram_destination(p_token_hash text, p_chat_id text, p_chat text)
  RETURNS TABLE (result text, organization_name text, organization_id uuid, destination_id uuid)
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = advisor, pg_temp
  AS $$
  #variable_conflict use_column
  DECLARE
    dest record;
    taken boolean;
  BEGIN
    SELECT d.id, d.organization_id AS org_id, o.name INTO dest
      FROM advisor.alert_destinations d
      JOIN advisor.organizations o ON o.id = d.organization_id AND o.status = 'active'
     WHERE d.link_token_hash = p_token_hash AND d.link_expires_at > now()
       FOR UPDATE OF d;
    IF NOT FOUND THEN
      RETURN QUERY SELECT 'invalid'::text, NULL::text, NULL::uuid, NULL::uuid;
      RETURN;
    END IF;
    taken := EXISTS (SELECT 1 FROM advisor.alert_destinations x
                      WHERE x.organization_id = dest.org_id AND x.telegram_chat_id = p_chat_id
                        AND x.id <> dest.id);
    IF taken THEN
      UPDATE advisor.alert_destinations d
         SET link_token_hash = NULL, link_expires_at = NULL, updated_at = now()
       WHERE d.id = dest.id;
      RETURN QUERY SELECT 'already_linked'::text, dest.name::text, dest.org_id, dest.id;
      RETURN;
    END IF;
    UPDATE advisor.alert_destinations d
       SET telegram_chat_id = p_chat_id, telegram_chat = left(p_chat, 128), link_token_hash = NULL,
           link_expires_at = NULL, last_error = NULL, last_error_at = NULL, updated_at = now()
     WHERE d.id = dest.id;
    RETURN QUERY SELECT 'linked'::text, dest.name::text, dest.org_id, dest.id;
  END
  $$;
REVOKE ALL ON FUNCTION advisor.link_telegram_destination(text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION advisor.link_telegram_destination(text, text, text) TO advisor_app;
