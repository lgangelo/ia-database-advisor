-- Prepara o PostgreSQL da VM para o AI Database Advisor (rodar uma vez, como superusuário).
-- Uso:
--   sudo -u postgres psql -v migrator_pw="'<senha>'" -v app_pw="'<senha>'" -f scripts/vm/setup-postgres.sql
--
-- Papéis (DATABASE_MODEL.md §1.1):
--   advisor_migrator: dono do schema, roda migrations.
--   advisor_app: usado pela aplicação; só DML; SEM BYPASSRLS.
-- Bancos:
--   advisor_dev  — desenvolvimento.
--   advisor_test — testes automatizados; É APAGADO E RECRIADO pelos testes. Nunca colocar dados reais.
--   advisor_staging — compose de staging (E01-25), com as imagens de produção.

\set ON_ERROR_STOP on

SELECT 'CREATE ROLE advisor_migrator LOGIN NOSUPERUSER NOCREATEROLE NOBYPASSRLS CREATEDB'
 WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'advisor_migrator') \gexec
SELECT 'CREATE ROLE advisor_app LOGIN NOSUPERUSER NOCREATEROLE NOCREATEDB NOBYPASSRLS'
 WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'advisor_app') \gexec

ALTER ROLE advisor_migrator PASSWORD :migrator_pw;
ALTER ROLE advisor_app PASSWORD :app_pw;

SELECT 'CREATE DATABASE advisor_dev OWNER advisor_migrator'
 WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = 'advisor_dev') \gexec
SELECT 'CREATE DATABASE advisor_test OWNER advisor_migrator'
 WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = 'advisor_test') \gexec
SELECT 'CREATE DATABASE advisor_staging OWNER advisor_migrator'
 WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = 'advisor_staging') \gexec

REVOKE ALL ON DATABASE advisor_dev FROM PUBLIC;
REVOKE ALL ON DATABASE advisor_test FROM PUBLIC;
REVOKE ALL ON DATABASE advisor_staging FROM PUBLIC;
GRANT CONNECT ON DATABASE advisor_dev TO advisor_app;
GRANT CONNECT ON DATABASE advisor_test TO advisor_app;
GRANT CONNECT ON DATABASE advisor_staging TO advisor_app;

-- Extensões usadas pelo modelo (citext). Criadas pelo superusuário uma única vez.
\c advisor_dev
CREATE EXTENSION IF NOT EXISTS citext;
\c advisor_test
CREATE EXTENSION IF NOT EXISTS citext;
\c advisor_staging
CREATE EXTENSION IF NOT EXISTS citext;

\echo 'OK: papéis advisor_migrator/advisor_app e bancos advisor_dev/advisor_test/advisor_staging prontos.'
