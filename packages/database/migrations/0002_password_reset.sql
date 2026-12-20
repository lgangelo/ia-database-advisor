-- 0002 — Redefinição de senha (E01-21). Mesma forma dos tokens de verificação de e-mail:
-- o token só existe em claro no link enviado; aqui fica apenas o SHA-256.
-- Identidade é global (sem tenant): sem RLS, acesso restrito ao módulo auth.

CREATE TABLE advisor.password_reset_tokens (
  id          uuid PRIMARY KEY,
  user_id     uuid NOT NULL REFERENCES advisor.users (id),
  token_hash  text NOT NULL UNIQUE,
  expires_at  timestamptz NOT NULL,
  used_at     timestamptz NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX password_reset_tokens_open_by_user
  ON advisor.password_reset_tokens (user_id, created_at DESC) WHERE used_at IS NULL;

GRANT SELECT, INSERT, UPDATE ON advisor.password_reset_tokens TO advisor_app;
