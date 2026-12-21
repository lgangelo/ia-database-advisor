-- Usuário de monitoramento do AI Database Advisor — PostgreSQL 17.
-- versao: 17
--
-- Rodar uma vez, com psql, como superusuário (ou papel com ADMIN OPTION em pg_monitor e
-- CREATEROLE). O agente usa só leitura: pg_monitor e CONNECT no banco da conexão. Nada de
-- SUPERUSER, CREATEDB, CREATEROLE, REPLICATION ou BYPASSRLS, e nenhum acesso aos dados das tabelas.
--
--   psql -v ON_ERROR_STOP=1 -v ADVISOR_LOGIN=advisor_monitor -v ADVISOR_PASSWORD='<senha forte>' \
--        -v ADVISOR_DATABASE=postgres -f postgresql-17.sql
--
-- Pode rodar de novo: cria o papel se não existir e, se existir, só troca a senha e reaplica o
-- resto. O psql coloca as aspas: a senha pode ter qualquer caractere.
-- Atenção: com log_statement = ddl ou all, o ALTER ROLE com a senha vai para o log do servidor.
-- Nesse caso, rode com ADVISOR_PASSWORD provisória e troque depois com \password <login> no psql.
-- PostgreSQL 17: CREATEROLE sozinho não basta para conceder pg_monitor (precisa de ADMIN OPTION nele).
-- O pg_stat_statements não é instalado aqui; se o cliente já usa, o agente aproveita.

\set ON_ERROR_STOP on

-- Trava: não mexe num papel existente que seja superusuário (ex.: postgres digitado por engano).
SELECT format('DO $g$ BEGIN RAISE EXCEPTION %L; END $g$',
              'o papel ' || :'ADVISOR_LOGIN' || ' já existe e é superusuário; escolha outro nome')
 WHERE EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = :'ADVISOR_LOGIN' AND rolsuper) \gexec

SELECT format('CREATE ROLE %I LOGIN', :'ADVISOR_LOGIN')
 WHERE NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = :'ADVISOR_LOGIN') \gexec

ALTER ROLE :"ADVISOR_LOGIN" WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS
  CONNECTION LIMIT 5 PASSWORD :'ADVISOR_PASSWORD';

-- Leitura das visões de estatística e de configuração (pg_read_all_stats, pg_read_all_settings,
-- pg_stat_scan_tables). Não dá acesso aos dados das tabelas.
GRANT pg_monitor TO :"ADVISOR_LOGIN";

GRANT CONNECT ON DATABASE :"ADVISOR_DATABASE" TO :"ADVISOR_LOGIN";

-- Defesa extra: toda transação do papel é somente leitura e nenhuma consulta passa de 15 s.
ALTER ROLE :"ADVISOR_LOGIN" SET default_transaction_read_only = on;
ALTER ROLE :"ADVISOR_LOGIN" SET statement_timeout = '15s';
ALTER ROLE :"ADVISOR_LOGIN" SET lock_timeout = '1s';

\echo 'OK: papel de monitoramento pronto (pg_monitor e CONNECT no banco informado).'
,
              'o papel ' || :'ADVISOR_LOGIN' || ' já existe e é superusuário; escolha outro nome')
 WHERE EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = :'ADVISOR_LOGIN' AND rolsuper) \gexec

SELECT format('CREATE ROLE %I LOGIN', :'ADVISOR_LOGIN')
 WHERE NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = :'ADVISOR_LOGIN') \gexec

ALTER ROLE :"ADVISOR_LOGIN" WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS
  CONNECTION LIMIT 5 PASSWORD :'ADVISOR_PASSWORD';

-- Leitura das visões de estatística e de configuração (pg_read_all_stats, pg_read_all_settings,
-- pg_stat_scan_tables). Não dá acesso aos dados das tabelas.
GRANT pg_monitor TO :"ADVISOR_LOGIN";

GRANT CONNECT ON DATABASE :"ADVISOR_DATABASE" TO :"ADVISOR_LOGIN";

-- Defesa extra: toda transação do papel é somente leitura e nenhuma consulta passa de 15 s.
ALTER ROLE :"ADVISOR_LOGIN" SET default_transaction_read_only = on;
ALTER ROLE :"ADVISOR_LOGIN" SET statement_timeout = '15s';
ALTER ROLE :"ADVISOR_LOGIN" SET lock_timeout = '1s';

\echo 'OK: papel de monitoramento pronto (pg_monitor e CONNECT no banco informado).'
