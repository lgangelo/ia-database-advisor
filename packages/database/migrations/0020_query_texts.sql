-- 0020 — Texto das consultas, opcional e desligado por padrão (D-25, T-176, T-179).
--
-- query_text_consents: o consentimento nasce no servidor do cliente (comando do agente) e chega pelo
-- heartbeat. Aqui só se registra e se desliga. Banco que nunca ligou não tem linha.
-- query_texts: o comando já sem valores, um por identificador. NULL = o agente não garantiu a
-- limpeza e mandou só o identificador.
--
-- Expurgo da organização (D-12): as duas tabelas saem em cascata com o banco monitorado. A função
-- purge_closed_organizations não é redefinida de propósito: outra migration pode tê-la mudado, e
-- recriá-la aqui apagaria essa mudança. A cascata roda como dona das tabelas, sem depender do RLS.
CREATE TABLE advisor.query_text_consents (
  instance_id      uuid PRIMARY KEY,
  organization_id  uuid NOT NULL REFERENCES advisor.organizations (id),
  -- Id aleatório criado no servidor do cliente. O agente só envia se este for o dele.
  consent_id       uuid NOT NULL,
  enabled_at       timestamptz NOT NULL,
  disabled_at      timestamptz,
  FOREIGN KEY (organization_id, instance_id)
    REFERENCES advisor.database_instances (organization_id, id) ON DELETE CASCADE
);
CREATE INDEX query_text_consents_by_org ON advisor.query_text_consents (organization_id);

CREATE TABLE advisor.query_texts (
  instance_id      uuid NOT NULL REFERENCES advisor.query_text_consents (instance_id) ON DELETE CASCADE,
  organization_id  uuid NOT NULL REFERENCES advisor.organizations (id),
  database_name    text NOT NULL CHECK (char_length(database_name) BETWEEN 1 AND 256),
  query_id         text NOT NULL CHECK (query_id ~ '^[A-Za-z0-9-]{1,32}$'),
  sql_text         text CHECK (char_length(sql_text) BETWEEN 1 AND 4000),
  received_at      timestamptz NOT NULL DEFAULT now(),
  -- Última vez que a consulta apareceu nas estatísticas: o prazo conta daqui.
  last_seen_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (instance_id, database_name, query_id),
  FOREIGN KEY (organization_id, instance_id)
    REFERENCES advisor.database_instances (organization_id, id) ON DELETE CASCADE
);
CREATE INDEX query_texts_by_org ON advisor.query_texts (organization_id);
CREATE INDEX query_texts_by_last_seen ON advisor.query_texts (last_seen_at);

ALTER TABLE advisor.query_text_consents ENABLE ROW LEVEL SECURITY;
ALTER TABLE advisor.query_text_consents FORCE ROW LEVEL SECURITY;
CREATE POLICY query_text_consents_tenant ON advisor.query_text_consents
  USING (organization_id = advisor.current_org_id())
  WITH CHECK (organization_id = advisor.current_org_id());
CREATE POLICY query_text_consents_purge_delete ON advisor.query_text_consents FOR DELETE TO advisor_migrator
  USING (advisor.organization_purge_due(organization_id));

ALTER TABLE advisor.query_texts ENABLE ROW LEVEL SECURITY;
ALTER TABLE advisor.query_texts FORCE ROW LEVEL SECURITY;
CREATE POLICY query_texts_tenant ON advisor.query_texts
  USING (organization_id = advisor.current_org_id())
  WITH CHECK (organization_id = advisor.current_org_id());
-- O expurgo por prazo (função abaixo) apaga de qualquer organização, mas só o que já venceu.
CREATE POLICY query_texts_purge_delete ON advisor.query_texts FOR DELETE TO advisor_migrator
  USING (last_seen_at < now() - interval '1 day');
CREATE POLICY query_texts_purge_select ON advisor.query_texts FOR SELECT TO advisor_migrator
  USING (last_seen_at < now() - interval '1 day');

GRANT SELECT, INSERT, UPDATE, DELETE ON advisor.query_text_consents, advisor.query_texts TO advisor_app;

-- Prazo igual ao das estatísticas (VM_RETENTION, 30 dias por padrão), contado da última vez que a
-- consulta apareceu. O mínimo de 1 dia vale mesmo que alguém peça menos.
CREATE FUNCTION advisor.purge_expired_query_texts(p_days integer DEFAULT 30, p_limit integer DEFAULT 10000)
  RETURNS integer
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = advisor, pg_temp
  AS $$
  DECLARE
    n integer;
  BEGIN
    DELETE FROM advisor.query_texts x
     WHERE (x.instance_id, x.database_name, x.query_id) IN (
       SELECT t.instance_id, t.database_name, t.query_id FROM advisor.query_texts t
        WHERE t.last_seen_at < now() - make_interval(days => GREATEST(p_days, 1))
        LIMIT p_limit);
    GET DIAGNOSTICS n = ROW_COUNT;
    RETURN n;
  END
  $$;
REVOKE ALL ON FUNCTION advisor.purge_expired_query_texts(integer, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION advisor.purge_expired_query_texts(integer, integer) TO advisor_app;
