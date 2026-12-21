-- 0006 — Correção: a agenda de diagnósticos devolvia 0 linhas.
--
-- advisor.instances_due_for_evaluation() (0005) é SECURITY DEFINER e roda como advisor_migrator,
-- dono das tabelas. Com FORCE ROW LEVEL SECURITY, a dona também passa pelas políticas, e as de
-- SELECT de organizations, agents e database_instances só liberam linhas com app.org_id definido
-- (a agenda roda sem organização). Resultado: nenhum banco era avaliado.
--
-- Políticas estreitas, só de SELECT e só para advisor_migrator, com o mesmo recorte da função
-- (bancos não removidos, agentes instalados e não revogados, organizações ativas). advisor_app
-- não é afetado. A dona já podia desligar o FORCE; isto não amplia o que ela pode fazer.
CREATE POLICY organizations_schedule_select ON advisor.organizations
  FOR SELECT TO advisor_migrator
  USING (status = 'active');
CREATE POLICY agents_schedule_select ON advisor.agents
  FOR SELECT TO advisor_migrator
  USING (revoked_at IS NULL AND enrolled_at IS NOT NULL);
CREATE POLICY database_instances_schedule_select ON advisor.database_instances
  FOR SELECT TO advisor_migrator
  USING (deleted_at IS NULL);
