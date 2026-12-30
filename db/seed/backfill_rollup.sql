-- Builds the rollup tables (db/schema/004_rollup.sql) from the seeded events: the benchmark's stand-in for the ingest
-- service's upkeep. In the pipeline both tables are updated in the same statement as each insert (bench/src/background.ts).
-- Run as the database administrator after 004_rollup.sql.
\set ON_ERROR_STOP on
\timing on
SET search_path = ops_metrics, public;
-- Benchmark reset, as the administrator: drop every partition. The upkeep function refuses this on purpose (it never
-- drops anything newer than 24 hours), so the reset does it directly.
DO $$
DECLARE c record;
BEGIN
  FOR c IN SELECT ch.relname FROM pg_inherits i JOIN pg_class ch ON ch.oid = i.inhrelid
            WHERE i.inhparent IN ('ops_metrics.txn_rollup_1m'::regclass, 'ops_metrics.txn_rollup_lat_1m'::regclass, 'ops_metrics.txn_rollup_fam_1m'::regclass) LOOP
    EXECUTE format('DROP TABLE ops_metrics.%I', c.relname);
  END LOOP;
END $$;
SELECT ensure_hourly_partitions('txn_rollup_1m', (SELECT min(event_time) FROM txn_event), (SELECT max(event_time) FROM txn_event) + interval '6 hours');
SELECT ensure_hourly_partitions('txn_rollup_lat_1m', (SELECT min(event_time) FROM txn_event), (SELECT max(event_time) FROM txn_event) + interval '6 hours');
SELECT ensure_hourly_partitions('txn_rollup_fam_1m', (SELECT min(event_time) FROM txn_event), (SELECT max(event_time) FROM txn_event) + interval '6 hours');

INSERT INTO txn_rollup_1m (minute, tenant_id, vendor_id, message_class, outcome_class, n)
SELECT date_trunc('minute', event_time), coalesce(tenant_id, '~none'), vendor_id, message_class, outcome_class, count(*)::int
  FROM txn_event GROUP BY 1, 2, 3, 4, 5;

-- Family breakdown: authorization and financial requests only (R-DATA-10).
INSERT INTO txn_rollup_fam_1m (minute, tenant_id, vendor_id, family, outcome_class, n)
SELECT date_trunc('minute', event_time), coalesce(tenant_id, '~none'), vendor_id, coalesce(family, '~none'), outcome_class, count(*)::int
  FROM txn_event WHERE message_class IN ('authorization', 'financial') GROUP BY 1, 2, 3, 4, 5;

SELECT format($q$
INSERT INTO txn_rollup_lat_1m (minute, tenant_id, vendor_id, message_class, n, %s)
SELECT date_trunc('minute', event_time), coalesce(tenant_id, '~none'), vendor_id, message_class,
       count(*) FILTER (WHERE latency_ms IS NOT NULL)::int,
       %s
  FROM txn_event
 WHERE message_class IN ('authorization', 'financial')
 GROUP BY 1, 2, 3, 4$q$,
  (SELECT string_agg(format('h%s', i), ', ' ORDER BY i) FROM generate_series(0, 61) i),
  (SELECT string_agg(format('count(*) FILTER (WHERE latency_ms IS NOT NULL AND width_bucket(ln(greatest(latency_ms, 1)::float8), 0, ln(30000::float8), 60) = %s)::int', i), E',\n       ' ORDER BY i) FROM generate_series(0, 61) i)
) \gexec
\timing off
VACUUM (ANALYZE) txn_rollup_1m;
VACUUM (ANALYZE) txn_rollup_lat_1m;
VACUUM (ANALYZE) txn_rollup_fam_1m;
SELECT 'txn_rollup_1m' AS table_name, (SELECT count(*) FROM txn_rollup_1m) AS row_count,
       (SELECT pg_size_pretty(sum(pg_total_relation_size(c.oid))) FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid WHERE i.inhparent = 'txn_rollup_1m'::regclass) AS size
UNION ALL
SELECT 'txn_rollup_lat_1m', (SELECT count(*) FROM txn_rollup_lat_1m),
       (SELECT pg_size_pretty(sum(pg_total_relation_size(c.oid))) FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid WHERE i.inhparent = 'txn_rollup_lat_1m'::regclass)
UNION ALL
SELECT 'txn_rollup_fam_1m', (SELECT count(*) FROM txn_rollup_fam_1m),
       (SELECT pg_size_pretty(sum(pg_total_relation_size(c.oid))) FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid WHERE i.inhparent = 'txn_rollup_fam_1m'::regclass);
