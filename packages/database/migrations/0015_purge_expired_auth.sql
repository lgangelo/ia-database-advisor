-- 0015 — Limpeza de sessões e códigos vencidos há mais de 30 dias (P-37, aprovada pelo responsável).
--
-- Cada renovação de login grava uma linha em sessions, e os códigos de e-mail e de senha nunca eram
-- apagados. A aplicação continua sem DELETE nessas tabelas: a regra e o prazo ficam nesta função.
-- A primeira sessão de uma família é mantida enquanto a família estiver viva: a tela de sessões
-- ativas mostra a data dela como início do login.
CREATE INDEX sessions_by_expiry ON advisor.sessions (expires_at);
CREATE INDEX email_verification_tokens_by_expiry ON advisor.email_verification_tokens (expires_at);
CREATE INDEX password_reset_tokens_by_expiry ON advisor.password_reset_tokens (expires_at);

CREATE FUNCTION advisor.purge_expired_auth(p_limit integer DEFAULT 10000)
  RETURNS TABLE (sessions integer, email_codes integer, password_codes integer)
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = advisor, pg_temp
  AS $$
  DECLARE
    cutoff constant timestamptz := now() - interval '30 days';
  BEGIN
    DELETE FROM advisor.sessions x
     WHERE x.id IN (
       SELECT s.id FROM advisor.sessions s
        WHERE s.expires_at < cutoff
          AND (EXISTS (SELECT 1 FROM advisor.sessions older
                        WHERE older.family_id = s.family_id
                          AND (older.created_at, older.id) < (s.created_at, s.id))
            OR NOT EXISTS (SELECT 1 FROM advisor.sessions alive
                            WHERE alive.family_id = s.family_id AND alive.expires_at >= cutoff))
        LIMIT p_limit);
    GET DIAGNOSTICS sessions = ROW_COUNT;
    DELETE FROM advisor.email_verification_tokens x
     WHERE x.id IN (SELECT t.id FROM advisor.email_verification_tokens t
                     WHERE t.expires_at < cutoff LIMIT p_limit);
    GET DIAGNOSTICS email_codes = ROW_COUNT;
    DELETE FROM advisor.password_reset_tokens x
     WHERE x.id IN (SELECT t.id FROM advisor.password_reset_tokens t
                     WHERE t.expires_at < cutoff LIMIT p_limit);
    GET DIAGNOSTICS password_codes = ROW_COUNT;
    RETURN NEXT;
  END
  $$;
REVOKE ALL ON FUNCTION advisor.purge_expired_auth(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION advisor.purge_expired_auth(integer) TO advisor_app;
