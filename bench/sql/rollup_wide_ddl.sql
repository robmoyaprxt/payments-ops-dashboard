-- EXPERIMENT, not part of db/schema: the rollup exactly as first designed (design draft 4): one wide table with a
-- 62-counter latency histogram per row, including the outcome-class dimension. Kept so the phase 2 comparison with the
-- split design (db/schema/004_rollup.sql) can be repeated. Table name: txn_rollup_wide_1m.
-- Per minute, tenant, vendor, message class and outcome class: a count and a latency histogram (design.md 2a).
-- Run after 002_rls_and_views.sql and 003_partitions.sql, as an administrator.
--
-- Family, outcome code and minimum latency are NOT rollup dimensions: views filtered on them read txn_event.
-- tenant_id is '~none' for events with no tenant, so it can be part of the primary key. '~none' is reserved and is
-- never a tenant id. (First version used '' and leaked to a request without scope: see the nullif note in 002.)
-- Latency histogram: 62 counters. Index 0 is below 1 ms (unused), 1..60 are 60 logarithmic buckets from 1 ms to 30 s,
-- 61 is 30 s and above. Same bucket function as the page query: width_bucket(ln(latency_ms), 0, ln(30000), 60).
SET ROLE ops_owner;
SET search_path = ops_metrics;

DO $$
DECLARE cols text := (SELECT string_agg(format('h%s integer NOT NULL DEFAULT 0', i), ', ' ORDER BY i) FROM generate_series(0, 61) i);
BEGIN
    EXECUTE format($f$
        CREATE TABLE IF NOT EXISTS txn_rollup_wide_1m (
            minute        timestamptz NOT NULL,
            tenant_id     text        NOT NULL DEFAULT '~none',
            vendor_id     text        NOT NULL,
            message_class text        NOT NULL,
            outcome_class text        NOT NULL,
            n             integer     NOT NULL,
            %s,
            PRIMARY KEY (minute, tenant_id, vendor_id, message_class, outcome_class)
        ) PARTITION BY RANGE (minute)$f$, cols);
END $$;

ALTER TABLE txn_rollup_wide_1m ENABLE ROW LEVEL SECURITY;
ALTER TABLE txn_rollup_wide_1m FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS api_select ON txn_rollup_wide_1m;
CREATE POLICY api_select ON txn_rollup_wide_1m FOR SELECT TO ops_api USING (
    (SELECT current_setting('app.scope', true)) = 'platform'
    OR tenant_id = (SELECT nullif(current_setting('app.tenant_id', true), '')));
DROP POLICY IF EXISTS writer_all ON txn_rollup_wide_1m;
CREATE POLICY writer_all ON txn_rollup_wide_1m FOR ALL TO ops_writer USING (true) WITH CHECK (true);
GRANT SELECT ON txn_rollup_wide_1m TO ops_api;
GRANT SELECT, INSERT, UPDATE ON txn_rollup_wide_1m TO ops_writer;
