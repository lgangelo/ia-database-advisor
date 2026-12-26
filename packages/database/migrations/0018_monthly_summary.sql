-- 0018 — Resumo mensal para gestores (E10-33, E10-34, T-167 a T-170).
--
-- As séries do VictoriaMetrics duram 30 dias e um mês pode ter 31: esperar o fim do mês perderia o
-- começo dele. O worker guarda a leitura de cada dia (monthly_summary_days) e, no fim, fecha o mês
-- num retrato que não muda mais (monthly_summaries).
--
-- Expurgo de organização encerrada (D-12): as três tabelas saem junto por ON DELETE CASCADE, a
-- partir de organizations e de database_instances. Assim esta migration não precisa redefinir
-- advisor.purge_closed_organizations, que outras migrations também alteram.

-- Uma linha por banco e dia do calendário (fuso em SUMMARY_TIME_ZONE). Gravada uma vez só.
CREATE TABLE advisor.monthly_summary_days (
  organization_id  uuid NOT NULL REFERENCES advisor.organizations (id) ON DELETE CASCADE,
  instance_id      uuid NOT NULL,
  day              date NOT NULL,
  -- Formato em packages/diagnostics/src/monthly/day.ts (DayReading). Só números e nomes de bancos.
  data             jsonb NOT NULL
                     CHECK (jsonb_typeof(data) = 'object' AND octet_length(data::text) <= 1048576),
  captured_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, instance_id, day),
  FOREIGN KEY (organization_id, instance_id)
    REFERENCES advisor.database_instances (organization_id, id) ON DELETE CASCADE
);

CREATE TABLE advisor.monthly_summaries (
  organization_id  uuid NOT NULL REFERENCES advisor.organizations (id) ON DELETE CASCADE,
  month            date NOT NULL CHECK (extract(day FROM month) = 1),
  version          int NOT NULL CHECK (version >= 1),
  -- Formato em packages/contracts/src/http/monthly-summary.ts (monthlySummarySchema).
  data             jsonb NOT NULL
                     CHECK (jsonb_typeof(data) = 'object' AND octet_length(data::text) <= 8388608),
  closed_at        timestamptz NOT NULL DEFAULT now(),
  -- E-mails deste mês já entraram na fila (ou não havia o que enviar).
  notified_at      timestamptz NULL,
  PRIMARY KEY (organization_id, month)
);

-- Quem pediu o e-mail. Sem linha = desligado, que é o padrão.
CREATE TABLE advisor.monthly_summary_subscribers (
  organization_id  uuid NOT NULL REFERENCES advisor.organizations (id) ON DELETE CASCADE,
  user_id          uuid NOT NULL REFERENCES advisor.users (id),
  created_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, user_id)
);

ALTER TABLE advisor.monthly_summary_days ENABLE ROW LEVEL SECURITY;
ALTER TABLE advisor.monthly_summary_days FORCE ROW LEVEL SECURITY;
CREATE POLICY monthly_summary_days_tenant ON advisor.monthly_summary_days
  USING (organization_id = advisor.current_org_id())
  WITH CHECK (organization_id = advisor.current_org_id());
CREATE POLICY monthly_summary_days_purge_delete ON advisor.monthly_summary_days
  FOR DELETE TO advisor_migrator USING (advisor.organization_purge_due(organization_id));
-- DELETE: as leituras de um mês já fechado são descartadas pelo próprio worker.
GRANT SELECT, INSERT, DELETE ON advisor.monthly_summary_days TO advisor_app;

ALTER TABLE advisor.monthly_summaries ENABLE ROW LEVEL SECURITY;
ALTER TABLE advisor.monthly_summaries FORCE ROW LEVEL SECURITY;
CREATE POLICY monthly_summaries_tenant ON advisor.monthly_summaries
  USING (organization_id = advisor.current_org_id())
  WITH CHECK (organization_id = advisor.current_org_id());
CREATE POLICY monthly_summaries_purge_delete ON advisor.monthly_summaries
  FOR DELETE TO advisor_migrator USING (advisor.organization_purge_due(organization_id));
-- O retrato não se altera: a aplicação só marca o envio do e-mail.
GRANT SELECT, INSERT ON advisor.monthly_summaries TO advisor_app;
GRANT UPDATE (notified_at) ON advisor.monthly_summaries TO advisor_app;

ALTER TABLE advisor.monthly_summary_subscribers ENABLE ROW LEVEL SECURITY;
ALTER TABLE advisor.monthly_summary_subscribers FORCE ROW LEVEL SECURITY;
CREATE POLICY monthly_summary_subscribers_tenant ON advisor.monthly_summary_subscribers
  USING (organization_id = advisor.current_org_id())
  WITH CHECK (organization_id = advisor.current_org_id());
CREATE POLICY monthly_summary_subscribers_purge_delete ON advisor.monthly_summary_subscribers
  FOR DELETE TO advisor_migrator USING (advisor.organization_purge_due(organization_id));
GRANT SELECT, INSERT, DELETE ON advisor.monthly_summary_subscribers TO advisor_app;

-- Agenda do worker: roda sem organização no contexto e devolve só ids, em páginas. As políticas de
-- leitura da dona das tabelas já existem (0006).
CREATE FUNCTION advisor.organizations_for_monthly_summary(p_limit integer DEFAULT 500, p_after uuid DEFAULT NULL)
  RETURNS TABLE (organization_id uuid)
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = advisor, pg_temp
  AS $$
    SELECT o.id FROM advisor.organizations o
     WHERE o.status = 'active'
       AND o.id > COALESCE(p_after, '00000000-0000-0000-0000-000000000000'::uuid)
       AND EXISTS (SELECT 1 FROM advisor.database_instances d
                    WHERE d.organization_id = o.id AND d.deleted_at IS NULL)
     ORDER BY o.id
     LIMIT p_limit
  $$;
REVOKE ALL ON FUNCTION advisor.organizations_for_monthly_summary(integer, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION advisor.organizations_for_monthly_summary(integer, uuid) TO advisor_app;
