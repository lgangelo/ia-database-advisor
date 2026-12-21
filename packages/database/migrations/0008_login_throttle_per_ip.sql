-- 0008 — Bloqueio de login por (conta, IP de origem), no lugar do bloqueio por conta.
--
-- Antes: 5 senhas erradas de qualquer lugar trancavam a conta por 15 min. Quem soubesse o
-- e-mail da vítima a mantinha trancada para sempre.
-- Agora:
--   * login_failures: falhas seguidas por (conta, IP); a partir da 5ª, atraso progressivo só
--     para aquele IP (IPv6 conta pelo /64). Esquecidas depois de 24 h sem novas falhas.
--   * login_known_ips: IPs (mesma chave) que já tiveram login bem-sucedido na conta.
--   * users.failed_login_count / failed_window_started_at / locked_until passam a ser o teto
--     global por conta (ex.: 50 falhas/h): gera alerta e bloqueia só IPs que nunca entraram
--     nessa conta.
-- Identidade é global (sem tenant): sem RLS, como users e password_reset_tokens.

ALTER TABLE advisor.users ADD COLUMN failed_window_started_at timestamptz NULL;
-- O contador antigo (falhas seguidas) muda de significado: começa zerado.
UPDATE advisor.users SET failed_login_count = 0, locked_until = NULL;

CREATE TABLE advisor.login_failures (
  user_id        uuid NOT NULL REFERENCES advisor.users (id),
  -- IPv4, ou prefixo /64 do IPv6 (ipRateLimitKey); '' quando o IP é desconhecido.
  ip_key         text NOT NULL,
  failed_count   int  NOT NULL,
  last_failed_at timestamptz NOT NULL,
  locked_until   timestamptz NULL,
  PRIMARY KEY (user_id, ip_key)
);

CREATE TABLE advisor.login_known_ips (
  user_id         uuid NOT NULL REFERENCES advisor.users (id),
  ip_key          text NOT NULL,
  last_success_at timestamptz NOT NULL,
  PRIMARY KEY (user_id, ip_key)
);

-- Sem DELETE (o advisor_app não apaga nada): o sucesso do login e a redefinição de senha zeram
-- as falhas com UPDATE.
GRANT SELECT, INSERT, UPDATE ON advisor.login_failures TO advisor_app;
GRANT SELECT, INSERT, UPDATE ON advisor.login_known_ips TO advisor_app;
