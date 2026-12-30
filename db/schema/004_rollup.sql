-- Rollups for wide views (Q-02 triggered in phase 2; docs/measurements.md). Two narrow tables, because one wide table
-- (count plus 62-counter histogram per row, with the outcome-class dimension) made the latency query the slowest.
-- Run after 002_rls_and_views.sql and 003_partitions.sql, as an administrator.
--
-- txn_rollup_1m      counts per minute, tenant, vendor, message class and outcome class. Serves volume, approval rate,
--                    failure rate and the breakdowns.
-- txn_rollup_lat_1m  latency histogram per minute, tenant, vendor and message class, for authorization and financial
--                    requests only, without the outcome-class dimension. Serves p50, p95 and p99.
-- txn_rollup_fam_1m  counts per minute, tenant, vendor, family and outcome class, for authorization and financial
--                    requests only (R-DATA-10). Serves the family breakdown (added after the third review).
--
-- A view reads the rollups only when its filters are tenant and vendor. Every other filter (family, message type, outcome
-- class, outcome code, minimum latency) reads txn_event. txn_rollup_fam_1m serves only the family breakdown.
-- tenant_id is '~none' for events with no tenant, so it can be part of the primary key. '~none' is reserved and is never
-- a tenant id. (A first version used '' and leaked to a request with no scope: see the nullif note in 002.)
-- Histogram: 62 counters. Index 0 is below 1 ms (unused), 1..60 are 60 logarithmic buckets from 1 ms to 30 s, 61 is
-- 30 s and above. Same bucket function as the page query: width_bucket(ln(latency_ms), 0, ln(30000), 60).
-- The ingest service updates the three tables in the same statement and transaction as the insert, from the rows
-- actually inserted (INSERT ... ON CONFLICT DO NOTHING RETURNING), so replays never double count (R-DATA-03).
SET ROLE ops_owner;
SET search_path = ops_metrics;

CREATE TABLE IF NOT EXISTS txn_rollup_1m (
    minute        timestamptz NOT NULL,
    tenant_id     text        NOT NULL DEFAULT '~none',
    vendor_id     text        NOT NULL,
    message_class text        NOT NULL,
    outcome_class text        NOT NULL,
    n             integer     NOT NULL,
    PRIMARY KEY (minute, tenant_id, vendor_id, message_class, outcome_class)
) PARTITION BY RANGE (minute);

DO $$
DECLARE cols text := (SELECT string_agg(format('h%s integer NOT NULL DEFAULT 0', i), ', ' ORDER BY i) FROM generate_series(0, 61) i);
BEGIN
    EXECUTE format($f$
        CREATE TABLE IF NOT EXISTS txn_rollup_lat_1m (
            minute        timestamptz NOT NULL,
            tenant_id     text        NOT NULL DEFAULT '~none',
            vendor_id     text        NOT NULL,
            message_class text        NOT NULL,
            n             integer     NOT NULL,   -- events counted in the histogram (latency known)
            %s,
            PRIMARY KEY (minute, tenant_id, vendor_id, message_class)
        ) PARTITION BY RANGE (minute)$f$, cols);
END $$;

CREATE TABLE IF NOT EXISTS txn_rollup_fam_1m (
    minute        timestamptz NOT NULL,
    tenant_id     text        NOT NULL DEFAULT '~none',
    vendor_id     text        NOT NULL,
    family        text        NOT NULL,           -- '~none' when the event has no family
    outcome_class text        NOT NULL,
    n             integer     NOT NULL,
    PRIMARY KEY (minute, tenant_id, vendor_id, family, outcome_class)
) PARTITION BY RANGE (minute);

DO $$
DECLARE t text;
BEGIN
    FOREACH t IN ARRAY ARRAY['txn_rollup_1m', 'txn_rollup_lat_1m', 'txn_rollup_fam_1m'] LOOP
        EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
        EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
        EXECUTE format('DROP POLICY IF EXISTS api_select ON %I', t);
        EXECUTE format($p$CREATE POLICY api_select ON %I FOR SELECT TO ops_api USING (
            (SELECT current_setting('app.scope', true)) = 'platform'
            OR tenant_id = (SELECT nullif(current_setting('app.tenant_id', true), '')))$p$, t);
        EXECUTE format('DROP POLICY IF EXISTS writer_all ON %I', t);
        EXECUTE format('CREATE POLICY writer_all ON %I FOR ALL TO ops_writer USING (true) WITH CHECK (true)', t);
        EXECUTE format('GRANT SELECT ON %I TO ops_api', t);
        EXECUTE format('GRANT SELECT, INSERT, UPDATE ON %I TO ops_writer', t);
    END LOOP;
END $$;
