-- 0017 — Avisos para empresas (E10-28 a E10-30, T-158 a T-162).
--
-- 1. maintenance_windows: período combinado em que o problema aparece nas telas, mas não gera aviso.
-- 2. alert_email_usage e a situação "held": limite diário de e-mails de aviso, sem perder nenhum.
-- 3. Canal Microsoft Teams: endereço do webhook cifrado (a chave fica fora do banco).
--
-- As tabelas novas são apagadas em cascata com a organização, o banco ou o servidor: a função do
-- expurgo (purge_closed_organizations) não precisa mudar. A política de expurgo existe mesmo assim,
-- como em toda tabela com organização.

-- ---------------------------------------------------------------------------
-- 1. Janela de manutenção
-- ---------------------------------------------------------------------------
CREATE TABLE advisor.maintenance_windows (
  id               uuid PRIMARY KEY,
  organization_id  uuid NOT NULL REFERENCES advisor.organizations (id) ON DELETE CASCADE,
  -- Um banco OU um servidor (que vale para a máquina e todos os bancos dela).
  instance_id      uuid NULL,
  agent_id         uuid NULL,
  name             text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80),
  kind             text NOT NULL CHECK (kind IN ('once', 'weekly')),
  -- Nome IANA. Fuso desconhecido faz esta conta falhar, e a linha não entra.
  timezone         text NOT NULL CHECK (char_length(timezone) <= 64
                     AND (timestamptz '2026-01-01 00:00+00' AT TIME ZONE timezone) IS NOT NULL),
  starts_at        timestamptz NULL,
  ends_at          timestamptz NULL,
  -- 0 = domingo. O dia é o do início; fim menor que o início termina no dia seguinte.
  weekdays         smallint[] NULL CHECK (weekdays <@ ARRAY[0, 1, 2, 3, 4, 5, 6]::smallint[]
                     AND cardinality(weekdays) BETWEEN 1 AND 7),
  start_time       time NULL,
  end_time         time NULL,
  created_by       uuid NOT NULL REFERENCES advisor.users (id),
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  CHECK (num_nonnulls(instance_id, agent_id) = 1),
  CHECK (CASE kind
    WHEN 'once' THEN num_nonnulls(starts_at, ends_at) = 2 AND ends_at > starts_at
      AND num_nonnulls(weekdays, start_time, end_time) = 0
    ELSE num_nonnulls(weekdays, start_time, end_time) = 3 AND start_time <> end_time
      AND num_nonnulls(starts_at, ends_at) = 0 END),
  FOREIGN KEY (organization_id, instance_id)
    REFERENCES advisor.database_instances (organization_id, id) ON DELETE CASCADE,
  FOREIGN KEY (organization_id, agent_id)
    REFERENCES advisor.agents (organization_id, id) ON DELETE CASCADE
);
CREATE INDEX maintenance_windows_by_org ON advisor.maintenance_windows (organization_id, created_at);

ALTER TABLE advisor.maintenance_windows ENABLE ROW LEVEL SECURITY;
ALTER TABLE advisor.maintenance_windows FORCE ROW LEVEL SECURITY;
CREATE POLICY maintenance_windows_tenant ON advisor.maintenance_windows
  USING (organization_id = advisor.current_org_id())
  WITH CHECK (organization_id = advisor.current_org_id());
CREATE POLICY maintenance_windows_purge_delete ON advisor.maintenance_windows FOR DELETE TO advisor_migrator
  USING (advisor.organization_purge_due(organization_id));
GRANT SELECT, INSERT, UPDATE, DELETE ON advisor.maintenance_windows TO advisor_app;

-- Fim da ocorrência em curso, ou NULL fora da janela. Regra única para o worker e para as telas.
-- Olha também a ocorrência que começou ontem e atravessa a meia-noite.
CREATE FUNCTION advisor.maintenance_until(w advisor.maintenance_windows, p_at timestamptz)
  RETURNS timestamptz
  LANGUAGE sql
  STABLE
  SET search_path = advisor, pg_temp
  AS $$
    SELECT CASE WHEN w.kind = 'once'
      THEN CASE WHEN p_at >= w.starts_at AND p_at < w.ends_at THEN w.ends_at END
      ELSE (
        SELECT max(o.ends)
          FROM (SELECT (d.day + w.start_time) AT TIME ZONE w.timezone AS starts,
                       (d.day + CASE WHEN w.end_time < w.start_time THEN 1 ELSE 0 END + w.end_time)
                         AT TIME ZONE w.timezone AS ends
                  FROM (SELECT (p_at AT TIME ZONE w.timezone)::date - n AS day
                          FROM generate_series(0, 1) AS n) d
                 WHERE extract(dow FROM d.day)::int = ANY (w.weekdays)) o
         WHERE p_at >= o.starts AND p_at < o.ends)
      END
  $$;

-- O mesmo para um problema: janela do servidor vale para tudo nele; janela de um banco não cala
-- problema da máquina (p_server), que fica gravado num banco só por conveniência (T-148).
CREATE FUNCTION advisor.finding_maintenance_until(
    p_org uuid, p_instance uuid, p_agent uuid, p_server boolean, p_at timestamptz)
  RETURNS timestamptz
  LANGUAGE sql
  STABLE
  SET search_path = advisor, pg_temp
  AS $$
    SELECT max(advisor.maintenance_until(w, p_at))
      FROM advisor.maintenance_windows w
     WHERE w.organization_id = p_org
       AND (w.agent_id = p_agent OR (w.instance_id = p_instance AND NOT p_server))
  $$;
REVOKE ALL ON FUNCTION advisor.maintenance_until(advisor.maintenance_windows, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION advisor.finding_maintenance_until(uuid, uuid, uuid, boolean, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION advisor.maintenance_until(advisor.maintenance_windows, timestamptz) TO advisor_app;
GRANT EXECUTE ON FUNCTION advisor.finding_maintenance_until(uuid, uuid, uuid, boolean, timestamptz) TO advisor_app;

-- Evento segurado: volta a ser olhado quando a janela acaba. Depois de solto o valor fica, porque
-- diz que o problema apareceu em manutenção.
ALTER TABLE advisor.alert_events ADD COLUMN held_until timestamptz NULL;

-- ---------------------------------------------------------------------------
-- 2. Limite diário de e-mails de aviso
-- ---------------------------------------------------------------------------
-- Contador próprio, e não a contagem das entregas: remover e recriar um destino não zera o dia.
CREATE TABLE advisor.alert_email_usage (
  organization_id  uuid NOT NULL REFERENCES advisor.organizations (id) ON DELETE CASCADE,
  day              date NOT NULL,
  user_id          uuid NOT NULL REFERENCES advisor.users (id),
  sent             int NOT NULL DEFAULT 0 CHECK (sent >= 0),
  -- Quando esta pessoa ficou sem e-mails até o fim do dia.
  limit_reached_at timestamptz NULL,
  PRIMARY KEY (organization_id, day, user_id)
);
ALTER TABLE advisor.alert_email_usage ENABLE ROW LEVEL SECURITY;
ALTER TABLE advisor.alert_email_usage FORCE ROW LEVEL SECURITY;
CREATE POLICY alert_email_usage_tenant ON advisor.alert_email_usage
  USING (organization_id = advisor.current_org_id())
  WITH CHECK (organization_id = advisor.current_org_id());
CREATE POLICY alert_email_usage_purge_delete ON advisor.alert_email_usage FOR DELETE TO advisor_migrator
  USING (advisor.organization_purge_due(organization_id));
GRANT SELECT, INSERT, UPDATE, DELETE ON advisor.alert_email_usage TO advisor_app;

-- held: espera o resumo do dia seguinte (next_attempt_at = começo desse dia).
ALTER TABLE advisor.alert_deliveries DROP CONSTRAINT alert_deliveries_status_check;
ALTER TABLE advisor.alert_deliveries ADD CONSTRAINT alert_deliveries_status_check
  CHECK (status IN ('pending', 'held', 'sent', 'failed'));
DROP INDEX advisor.alert_deliveries_pending;
CREATE INDEX alert_deliveries_pending ON advisor.alert_deliveries (organization_id, next_attempt_at)
  WHERE status IN ('pending', 'held');
DROP POLICY alert_deliveries_schedule_select ON advisor.alert_deliveries;
CREATE POLICY alert_deliveries_schedule_select ON advisor.alert_deliveries FOR SELECT TO advisor_migrator
  USING (status IN ('pending', 'held'));

CREATE OR REPLACE FUNCTION advisor.organizations_with_due_alerts(p_group_seconds integer)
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
                       AND e.created_at <= now() - make_interval(secs => p_group_seconds)
                       AND (e.held_until IS NULL OR e.held_until <= now()))
         OR EXISTS (SELECT 1 FROM advisor.alert_deliveries d
                     WHERE d.organization_id = o.id AND d.status IN ('pending', 'held')
                       AND d.next_attempt_at <= now()))
  $$;

-- ---------------------------------------------------------------------------
-- 3. Microsoft Teams
-- ---------------------------------------------------------------------------
ALTER TABLE advisor.alert_destinations DROP CONSTRAINT alert_destinations_kind_check;
ALTER TABLE advisor.alert_destinations ADD CONSTRAINT alert_destinations_kind_check
  CHECK (kind IN ('email', 'telegram', 'teams'));
-- Quem tem o endereço escreve no canal: só o texto cifrado (AES-256-GCM) entra aqui. O hash serve
-- para não cadastrar o mesmo canal duas vezes (o endereço tem segredo aleatório da Microsoft).
ALTER TABLE advisor.alert_destinations
  ADD COLUMN webhook_ciphertext bytea NULL CHECK (octet_length(webhook_ciphertext) <= 4096),
  ADD COLUMN webhook_hash text NULL CHECK (webhook_hash ~ '^[0-9a-f]{64}$'),
  ADD CONSTRAINT alert_destinations_webhook_check
    CHECK ((kind = 'teams') = (webhook_ciphertext IS NOT NULL)
       AND (kind = 'teams') = (webhook_hash IS NOT NULL));
CREATE UNIQUE INDEX alert_destinations_one_webhook
  ON advisor.alert_destinations (organization_id, webhook_hash) WHERE webhook_hash IS NOT NULL;
