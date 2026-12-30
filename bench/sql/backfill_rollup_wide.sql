-- EXPERIMENT (wide rollup as first designed). Builds txn_rollup_wide_1m from the seeded events (the benchmark's stand-in for months of ingest-time upkeep).
-- In the pipeline the ingest service updates the rollup in the same transaction as each insert; see bench/src/background.ts.
-- Run as the database administrator after 004_rollup.sql.
\set ON_ERROR_STOP on
\timing on
SET search_path = ops_metrics, public;
-- The upkeep functions accept only the tables of the adopted design, so this comparison table gets one partition
-- covering all time, created directly by the administrator.
DO $$
DECLARE c record;
BEGIN
  FOR c IN SELECT ch.relname FROM pg_inherits i JOIN pg_class ch ON ch.oid = i.inhrelid
            WHERE i.inhparent = 'ops_metrics.txn_rollup_wide_1m'::regclass LOOP
    EXECUTE format('DROP TABLE ops_metrics.%I', c.relname);
  END LOOP;
END $$;
CREATE TABLE ops_metrics.txn_rollup_wide_1m_all PARTITION OF ops_metrics.txn_rollup_wide_1m FOR VALUES FROM (MINVALUE) TO (MAXVALUE);

SELECT format($q$
INSERT INTO txn_rollup_wide_1m (minute, tenant_id, vendor_id, message_class, outcome_class, n, %s)
SELECT date_trunc('minute', event_time), coalesce(tenant_id, '~none'), vendor_id, message_class, outcome_class, count(*)::int,
       %s
  FROM txn_event
 GROUP BY 1, 2, 3, 4, 5$q$,
  (SELECT string_agg(format('h%s', i), ', ' ORDER BY i) FROM generate_series(0, 61) i),
  (SELECT string_agg(format('count(*) FILTER (WHERE latency_ms IS NOT NULL AND width_bucket(ln(greatest(latency_ms, 1)::float8), 0, ln(30000::float8), 60) = %s)::int', i), E',\n       ' ORDER BY i) FROM generate_series(0, 61) i)
) \gexec
\timing off
VACUUM (ANALYZE) txn_rollup_wide_1m;
SELECT count(*) AS rollup_rows, pg_size_pretty(sum(pg_total_relation_size(c.oid))) AS size
  FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid, (SELECT 1) x WHERE i.inhparent = 'txn_rollup_wide_1m'::regclass
 GROUP BY x;
