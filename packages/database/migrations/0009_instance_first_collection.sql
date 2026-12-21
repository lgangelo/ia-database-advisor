-- 0009 — Primeira e última coleta válida por banco (onboarding, E08-01 e E08-04).
--
-- "Coleta válida" = amostra db_up = 1 aceita pela ingestão e gravada no VictoriaMetrics: o agente
-- conectou e consultou a instância. O onboarding só termina com first_collection_at preenchido
-- ("agente registrado" não basta). Gravado pela ingestão, nunca pelo usuário; o RLS e as
-- permissões de database_instances (0004) já cobrem as colunas novas.
ALTER TABLE advisor.database_instances
  ADD COLUMN first_collection_at timestamptz NULL,
  ADD COLUMN last_collection_at  timestamptz NULL;
