-- Roles and schema for the operations metrics store (design.md section 2a, R-OPS-07).
-- Run as a database administrator. Passwords come from psql variables, never from this file:
--   psql -v owner_pw=... -v api_pw=... -v writer_pw=... -f 000_roles.sql
--
-- ops_owner  owns every object. Used for migrations only. Not used by any service.
-- ops_writer used by the ingest service: inserts events, health events, vendor heartbeats.
-- ops_api    used by the query API: read only, row-level security applies, no BYPASSRLS.

SELECT format('CREATE ROLE ops_owner LOGIN PASSWORD %L', :'owner_pw')
 WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ops_owner') \gexec
SELECT format('CREATE ROLE ops_writer LOGIN PASSWORD %L', :'writer_pw')
 WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ops_writer') \gexec
SELECT format('CREATE ROLE ops_api LOGIN PASSWORD %L', :'api_pw')
 WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ops_api') \gexec

ALTER ROLE ops_owner NOSUPERUSER NOBYPASSRLS;
ALTER ROLE ops_writer NOSUPERUSER NOBYPASSRLS;
ALTER ROLE ops_api NOSUPERUSER NOBYPASSRLS;

CREATE SCHEMA IF NOT EXISTS ops_metrics AUTHORIZATION ops_owner;
GRANT USAGE ON SCHEMA ops_metrics TO ops_api, ops_writer;

-- The dashboard must not be able to hurt the product database (R-OPS-07).
ALTER ROLE ops_api SET search_path = ops_metrics, pg_catalog;
ALTER ROLE ops_writer SET search_path = ops_metrics, pg_catalog;
ALTER ROLE ops_api SET statement_timeout = '5s';
-- Sorts and hash tables for the page queries (exact percentiles sort about a million rows per worker).
-- The default 4 MB makes them spill to disk. Measured in phase 2, see docs/measurements.md.
ALTER ROLE ops_api SET work_mem = '64MB';
ALTER ROLE ops_writer SET statement_timeout = '10s';
-- Stands in for reading from the Aurora reader: the API role cannot write.
ALTER ROLE ops_api SET default_transaction_read_only = on;
