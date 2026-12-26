-- 0014 — Revisão de índices (T-133). Medido com volume simulado; os planos são cobrados em teste.
--
-- Critérios:
--  * toda consulta da aplicação filtra por uma coluna indexada, mesmo com a tabela grande;
--  * toda chave estrangeira para organizations, agents, database_instances, findings e
--    alert_destinations tem índice: sem ele, apagar uma organização varre a tabela filha inteira;
--  * índice que virou prefixo ou cópia de outro sai: cada um custa em toda gravação.
-- FKs para users ficam sem índice de propósito: usuário nunca é apagado.

-- Autenticação do agente, a cada envio: a credencial mais recente dele, inclusive revogada.
CREATE INDEX agent_credentials_by_agent ON advisor.agent_credentials (agent_id, created_at DESC);
CREATE INDEX agent_credentials_by_org ON advisor.agent_credentials (organization_id);
CREATE INDEX agent_enrollment_tokens_by_org
  ON advisor.agent_enrollment_tokens (organization_id, agent_id);

CREATE INDEX email_verification_tokens_open_by_user
  ON advisor.email_verification_tokens (user_id, created_at DESC) WHERE used_at IS NULL;

CREATE INDEX invitations_by_org ON advisor.invitations (organization_id);

-- Painéis removidos também contam no expurgo: o índice deixa de ser parcial.
DROP INDEX advisor.panels_by_org;
CREATE INDEX panels_by_org ON advisor.panels (organization_id, owner_user_id);

-- A trilha de auditoria é paginada por id (UUIDv7, em ordem de tempo), não por occurred_at.
DROP INDEX advisor.audit_logs_by_org_time;
CREATE INDEX audit_logs_by_org ON advisor.audit_logs (organization_id, id DESC);

CREATE INDEX ingestion_batches_by_org ON advisor.ingestion_batches (organization_id);

-- Painel Gestão e relatório: o que se resolveu no período, mais o que segue aberto. Um índice por
-- banco foi medido e descartado: o planejador passava a ler o histórico inteiro por ele.
CREATE INDEX findings_by_org_resolved ON advisor.findings (organization_id, resolved_at);

-- UNIQUE (finding_id, role, window_end, ref) já atende a busca por achado; faltava a organização.
DROP INDEX advisor.finding_evidences_by_finding;
CREATE INDEX finding_evidences_by_org ON advisor.finding_evidences (organization_id, finding_id);

CREATE INDEX alert_events_by_finding ON advisor.alert_events (organization_id, finding_id);
CREATE INDEX alert_events_processed ON advisor.alert_events (organization_id, processed_at)
  WHERE processed_at IS NOT NULL;
CREATE INDEX alert_deliveries_by_org ON advisor.alert_deliveries (organization_id, created_at);

-- A agenda das avaliações devolvia no máximo 1000 bancos e os demais nunca eram avaliados, sem
-- aviso. Passa a ser paginada pelo id do banco: o worker pede a próxima página até acabar.
DROP FUNCTION advisor.instances_due_for_evaluation(integer);
CREATE FUNCTION advisor.instances_due_for_evaluation(p_limit integer DEFAULT 1000, p_after uuid DEFAULT NULL)
  RETURNS TABLE (organization_id uuid, instance_id uuid)
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = advisor, pg_temp
  AS $$
    SELECT d.organization_id, d.id
      FROM advisor.database_instances d
      JOIN advisor.agents a ON a.id = d.agent_id AND a.organization_id = d.organization_id
      JOIN advisor.organizations o ON o.id = d.organization_id
     WHERE d.deleted_at IS NULL
       AND a.revoked_at IS NULL
       AND a.enrolled_at IS NOT NULL
       AND o.status = 'active'
       AND d.id > COALESCE(p_after, '00000000-0000-0000-0000-000000000000'::uuid)
     ORDER BY d.id
     LIMIT p_limit
  $$;
REVOKE ALL ON FUNCTION advisor.instances_due_for_evaluation(integer, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION advisor.instances_due_for_evaluation(integer, uuid) TO advisor_app;
