-- 0012 — Avisos de problema por e-mail e Telegram (E14, D-23, T-127).
--
-- alert_destinations: para onde avisar (um membro por e-mail ou uma conversa do Telegram).
-- alert_events: o que aconteceu com um achado (abriu, agravou, resolveu), gravado na MESMA
--   transação do ciclo de vida (outbox): nenhum aviso se perde se o worker cair.
-- alert_deliveries: uma mensagem por destino, já agrupada, com tentativas e resultado.
-- Nada aqui guarda consulta, evidência ou credencial. O token do bot fica só no ambiente.
CREATE TABLE advisor.alert_destinations (
  id                uuid PRIMARY KEY,
  organization_id   uuid NOT NULL REFERENCES advisor.organizations (id),
  kind              text NOT NULL CHECK (kind IN ('email', 'telegram')),
  name              text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80),
  -- E-mail: sempre um membro (o endereço vem do cadastro, na hora do envio).
  user_id           uuid NULL REFERENCES advisor.users (id),
  -- Telegram: preenchidos quando a pessoa abre o link de conexão.
  telegram_chat_id  text NULL CHECK (telegram_chat_id ~ '^-?[0-9]{1,20}$'),
  telegram_chat     text NULL CHECK (char_length(telegram_chat) <= 128),
  link_token_hash   text NULL UNIQUE,
  link_expires_at   timestamptz NULL,
  min_severity      text NOT NULL DEFAULT 'HIGH'
                      CHECK (min_severity IN ('CRITICAL', 'HIGH', 'MEDIUM', 'LOW', 'INFO')),
  notify_resolved   boolean NOT NULL DEFAULT true,
  enabled           boolean NOT NULL DEFAULT true,
  last_sent_at      timestamptz NULL,
  -- Código do último erro (texto nosso, nunca a resposta crua do serviço).
  last_error        text NULL CHECK (char_length(last_error) <= 60),
  last_error_at     timestamptz NULL,
  created_by        uuid NOT NULL REFERENCES advisor.users (id),
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  CHECK ((kind = 'email') = (user_id IS NOT NULL)),
  CHECK (kind = 'telegram' OR (telegram_chat_id IS NULL AND link_token_hash IS NULL)),
  UNIQUE (organization_id, id)
);
CREATE UNIQUE INDEX alert_destinations_one_email ON advisor.alert_destinations (organization_id, user_id)
  WHERE kind = 'email';
CREATE UNIQUE INDEX alert_destinations_one_chat
  ON advisor.alert_destinations (organization_id, telegram_chat_id) WHERE telegram_chat_id IS NOT NULL;

CREATE TABLE advisor.alert_events (
  id               uuid PRIMARY KEY,
  organization_id  uuid NOT NULL REFERENCES advisor.organizations (id),
  finding_id       uuid NOT NULL,
  kind             text NOT NULL CHECK (kind IN ('opened', 'escalated', 'resolved')),
  severity         text NOT NULL CHECK (severity IN ('CRITICAL', 'HIGH', 'MEDIUM', 'LOW', 'INFO')),
  created_at       timestamptz NOT NULL DEFAULT now(),
  processed_at     timestamptz NULL,
  FOREIGN KEY (organization_id, finding_id) REFERENCES advisor.findings (organization_id, id)
);
CREATE INDEX alert_events_pending ON advisor.alert_events (organization_id, created_at)
  WHERE processed_at IS NULL;

CREATE TABLE advisor.alert_deliveries (
  id               uuid PRIMARY KEY,
  organization_id  uuid NOT NULL REFERENCES advisor.organizations (id),
  destination_id   uuid NOT NULL,
  status           text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sent', 'failed')),
  -- Achados anunciados como abertos nesta mensagem: só quem recebeu a abertura recebe a resolução.
  announced        uuid[] NOT NULL DEFAULT '{}',
  message          jsonb NOT NULL
                     CHECK (jsonb_typeof(message) = 'object' AND octet_length(message::text) <= 65536),
  attempts         int NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at  timestamptz NOT NULL DEFAULT now(),
  error            text NULL CHECK (char_length(error) <= 60),
  created_at       timestamptz NOT NULL DEFAULT now(),
  sent_at          timestamptz NULL,
  FOREIGN KEY (organization_id, destination_id)
    REFERENCES advisor.alert_destinations (organization_id, id) ON DELETE CASCADE
);
CREATE INDEX alert_deliveries_pending ON advisor.alert_deliveries (organization_id, next_attempt_at)
  WHERE status = 'pending';
CREATE INDEX alert_deliveries_by_destination ON advisor.alert_deliveries (destination_id, created_at);

ALTER TABLE advisor.alert_destinations ENABLE ROW LEVEL SECURITY;
ALTER TABLE advisor.alert_destinations FORCE ROW LEVEL SECURITY;
CREATE POLICY alert_destinations_tenant ON advisor.alert_destinations
  USING (organization_id = advisor.current_org_id())
  WITH CHECK (organization_id = advisor.current_org_id());
CREATE POLICY alert_destinations_purge_delete ON advisor.alert_destinations FOR DELETE TO advisor_migrator
  USING (advisor.organization_purge_due(organization_id));
GRANT SELECT, INSERT, UPDATE, DELETE ON advisor.alert_destinations TO advisor_app;

ALTER TABLE advisor.alert_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE advisor.alert_events FORCE ROW LEVEL SECURITY;
CREATE POLICY alert_events_tenant ON advisor.alert_events
  USING (organization_id = advisor.current_org_id())
  WITH CHECK (organization_id = advisor.current_org_id());
CREATE POLICY alert_events_purge_delete ON advisor.alert_events FOR DELETE TO advisor_migrator
  USING (advisor.organization_purge_due(organization_id));
GRANT SELECT, INSERT, UPDATE, DELETE ON advisor.alert_events TO advisor_app;

ALTER TABLE advisor.alert_deliveries ENABLE ROW LEVEL SECURITY;
ALTER TABLE advisor.alert_deliveries FORCE ROW LEVEL SECURITY;
CREATE POLICY alert_deliveries_tenant ON advisor.alert_deliveries
  USING (organization_id = advisor.current_org_id())
  WITH CHECK (organization_id = advisor.current_org_id());
CREATE POLICY alert_deliveries_purge_delete ON advisor.alert_deliveries FOR DELETE TO advisor_migrator
  USING (advisor.organization_purge_due(organization_id));
GRANT SELECT, INSERT, UPDATE, DELETE ON advisor.alert_deliveries TO advisor_app;

-- Agenda do envio: roda sem organização no contexto, então precisa de políticas de leitura próprias,
-- estreitas e só para a dona das tabelas (mesmo caso da 0006). Devolve só ids.
CREATE POLICY alert_events_schedule_select ON advisor.alert_events FOR SELECT TO advisor_migrator
  USING (processed_at IS NULL);
CREATE POLICY alert_deliveries_schedule_select ON advisor.alert_deliveries FOR SELECT TO advisor_migrator
  USING (status = 'pending');
CREATE FUNCTION advisor.organizations_with_due_alerts(p_group_seconds integer)
  RETURNS TABLE (organization_id uuid)
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = advisor, pg_temp
  AS $$
    SELECT o.id FROM advisor.organizations o
     WHERE o.status = 'active'
       AND (EXISTS (SELECT 1 FROM advisor.alert_events e
                     WHERE e.organization_id = o.id AND e.processed_at IS NULL
                       AND e.created_at <= now() - make_interval(secs => p_group_seconds))
         OR EXISTS (SELECT 1 FROM advisor.alert_deliveries d
                     WHERE d.organization_id = o.id AND d.status = 'pending'
                       AND d.next_attempt_at <= now()))
  $$;
REVOKE ALL ON FUNCTION advisor.organizations_with_due_alerts(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION advisor.organizations_with_due_alerts(integer) TO advisor_app;

-- Conexão do Telegram: o bot recebe "/start <código>" e só tem o código. Quem apresenta o código
-- válido (uso único, com prazo) liga a conversa ao destino; o resto do destino não muda.
CREATE POLICY alert_destinations_link_select ON advisor.alert_destinations
  FOR SELECT TO advisor_migrator USING (kind = 'telegram');
CREATE POLICY alert_destinations_link_update ON advisor.alert_destinations
  FOR UPDATE TO advisor_migrator USING (link_token_hash IS NOT NULL)
  WITH CHECK (kind = 'telegram' AND link_token_hash IS NULL);
CREATE FUNCTION advisor.link_telegram_destination(p_token_hash text, p_chat_id text, p_chat text)
  RETURNS TABLE (result text, organization_name text)
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = advisor, pg_temp
  AS $$
  DECLARE
    dest record;
  BEGIN
    SELECT d.id, d.organization_id, o.name INTO dest
      FROM advisor.alert_destinations d
      JOIN advisor.organizations o ON o.id = d.organization_id AND o.status = 'active'
     WHERE d.link_token_hash = p_token_hash AND d.link_expires_at > now()
       FOR UPDATE OF d;
    IF NOT FOUND THEN
      RETURN QUERY SELECT 'invalid'::text, NULL::text;
      RETURN;
    END IF;
    IF EXISTS (SELECT 1 FROM advisor.alert_destinations x
                WHERE x.organization_id = dest.organization_id AND x.telegram_chat_id = p_chat_id
                  AND x.id <> dest.id) THEN
      RETURN QUERY SELECT 'already_linked'::text, dest.name::text;
      RETURN;
    END IF;
    UPDATE advisor.alert_destinations d
       SET telegram_chat_id = p_chat_id, telegram_chat = left(p_chat, 128), link_token_hash = NULL,
           link_expires_at = NULL, last_error = NULL, last_error_at = NULL, updated_at = now()
     WHERE d.id = dest.id;
    RETURN QUERY SELECT 'linked'::text, dest.name::text;
  END
  $$;
REVOKE ALL ON FUNCTION advisor.link_telegram_destination(text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION advisor.link_telegram_destination(text, text, text) TO advisor_app;

-- O expurgo de organização encerrada passa a apagar também os avisos, antes dos achados.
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
      DELETE FROM advisor.alert_deliveries x WHERE x.organization_id = org.id;
      DELETE FROM advisor.alert_events v WHERE v.organization_id = org.id;
      DELETE FROM advisor.alert_destinations t WHERE t.organization_id = org.id;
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
