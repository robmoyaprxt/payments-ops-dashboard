-- Row-level security, grants and the tenant-safe views (R-SEC-01, R-SEC-02, R-VIEW-10).
-- Run after 001_tables.sql, as an administrator.
SET ROLE ops_owner;
SET search_path = ops_metrics;

-- The API sets the scope inside each transaction, so a pooled connection never carries it over:
--   SELECT set_config('app.scope', 'tenant', true);       -- or 'platform'
--   SELECT set_config('app.tenant_id', 't10', true);
-- (SELECT current_setting(...)) is evaluated once per query as an InitPlan, not once per row.
-- A missing setting gives NULL, so a query without scope matches no rows. Careful: once a connection has held
-- a scope, current_setting(..., true) returns '' (empty) and not NULL after the transaction ends. nullif turns
-- that back into NULL. Phase 2 found this: a rollup row with tenant '' matched an empty setting.

-- txn_event: tenants see their own rows, platform operators see all rows. FORCE: the owner is not exempt.
ALTER TABLE txn_event ENABLE ROW LEVEL SECURITY;
ALTER TABLE txn_event FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS api_select ON txn_event;
CREATE POLICY api_select ON txn_event FOR SELECT TO ops_api USING (
    (SELECT current_setting('app.scope', true)) = 'platform'
    OR tenant_id = (SELECT nullif(current_setting('app.tenant_id', true), '')));
DROP POLICY IF EXISTS writer_insert ON txn_event;
CREATE POLICY writer_insert ON txn_event FOR INSERT TO ops_writer WITH CHECK (true);
-- Needed so INSERT ... ON CONFLICT DO NOTHING RETURNING can see the rows it inserted.
DROP POLICY IF EXISTS writer_select ON txn_event;
CREATE POLICY writer_select ON txn_event FOR SELECT TO ops_writer USING (true);

-- source_registry: tenants see only their own row.
ALTER TABLE source_registry ENABLE ROW LEVEL SECURITY;
ALTER TABLE source_registry FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS api_select ON source_registry;
CREATE POLICY api_select ON source_registry FOR SELECT TO ops_api USING (
    (SELECT current_setting('app.scope', true)) = 'platform'
    OR tenant_id = (SELECT nullif(current_setting('app.tenant_id', true), '')));

-- vendor_link: a tenant sees only the vendor that source_registry lists for it.
ALTER TABLE vendor_link ENABLE ROW LEVEL SECURITY;
ALTER TABLE vendor_link FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS api_select ON vendor_link;
CREATE POLICY api_select ON vendor_link FOR SELECT TO ops_api USING (
    (SELECT current_setting('app.scope', true)) = 'platform'
    OR vendor_id IN (SELECT vendor_id FROM source_registry
                      WHERE tenant_id = (SELECT nullif(current_setting('app.tenant_id', true), ''))));
DROP POLICY IF EXISTS writer_all ON vendor_link;
CREATE POLICY writer_all ON vendor_link FOR ALL TO ops_writer USING (true) WITH CHECK (true);

-- instance_health: platform operators only. Tenants read only the coverage function and the data-age view below.
-- ENABLE without FORCE: the function and the view run as the owner, which is exempt, and expose only minute-level data.
ALTER TABLE instance_health ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS api_select ON instance_health;
CREATE POLICY api_select ON instance_health FOR SELECT TO ops_api USING (
    (SELECT current_setting('app.scope', true)) = 'platform');
DROP POLICY IF EXISTS writer_insert ON instance_health;
CREATE POLICY writer_insert ON instance_health FOR INSERT TO ops_writer WITH CHECK (true);

-- Coverage of each minute per Kafka partition (R-VIEW-09), for the requested window only: the smallest health-event
-- count over the instances (12 are expected per minute), and whether any instance reported drops. No instance names,
-- no counts of drops. A function rather than a view, because a view cannot take the window as a parameter, and
-- the phase 2 view read all 24 hours on every request (the minute filter could not pass its window function).
--
-- An instance run is (instance_id, kafka_partition, started_at). A run is expected in every minute from its
-- started_at (or the window start, if later) to its last health event in the window. Using started_at, not the
-- first health event the query happens to see, gives a 5-minute poll and a 24-hour reload the same answer when a
-- gap is longer than the poll window. When fewer runs reported in a minute than were expected, the minute counts
-- 0 health events, so a silent instance cannot make the minute look complete. A minute in which no instance
-- reported at all has no row; the API shows it as "no data", or "partial" when events exist for it.
-- Drops in a minute: the rise of the cumulative counter since the previous minute with health events of the same
-- run. For the first minute in the window the previous value is the run's last health event before the window,
-- read through the primary key, so a short window counts the same drops as a long one.
-- Runs as the owner (SECURITY DEFINER), who is exempt from the instance_health policy (ENABLE without FORCE).
-- Only ops_api may call it. It returns minute-level coverage only.
DROP VIEW IF EXISTS v_minute_coverage;
CREATE OR REPLACE FUNCTION minute_coverage(p_from timestamptz, p_to timestamptz, p_partition smallint DEFAULT NULL)
RETURNS TABLE (minute timestamptz, kafka_partition smallint, health_events integer, had_drops boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = ops_metrics, pg_catalog AS $f$
WITH per_minute AS (
    SELECT h.instance_id, h.kafka_partition AS part, h.started_at, date_trunc('minute', h.sent_at) AS m,
           count(*)::int AS received, max(h.dropped_total) AS dropped_max
      FROM instance_health h
     WHERE h.sent_at >= p_from AND h.sent_at < p_to
       AND (p_partition IS NULL OR h.kafka_partition = p_partition)
     GROUP BY 1, 2, 3, 4),
runs AS (
    SELECT instance_id, part, started_at,
           greatest(date_trunc('minute', started_at), date_trunc('minute', p_from)) AS first_m,
           max(m) AS last_m
      FROM per_minute GROUP BY 1, 2, 3),
prev AS (
    SELECT r.instance_id, r.part, r.started_at, b.dropped_total
      FROM runs r
      CROSS JOIN LATERAL (SELECT h.dropped_total FROM instance_health h
                           WHERE h.instance_id = r.instance_id AND h.kafka_partition = r.part
                             AND h.sent_at < p_from AND h.sent_at >= r.started_at AND h.started_at = r.started_at
                           ORDER BY h.sent_at DESC LIMIT 1) b),
d AS (
    SELECT p.m, p.part, p.received,
           p.dropped_max - coalesce(lag(p.dropped_max) OVER (PARTITION BY p.instance_id, p.part, p.started_at ORDER BY p.m),
                                    pr.dropped_total, p.dropped_max) AS drops
      FROM per_minute p
      LEFT JOIN prev pr USING (instance_id, part, started_at))
SELECT d.m, d.part,
       (CASE WHEN count(*) < e.expected THEN 0 ELSE min(d.received) END)::int,
       bool_or(d.drops > 0)
  FROM d
  CROSS JOIN LATERAL (SELECT count(*)::int AS expected FROM runs r
                       WHERE r.part = d.part AND d.m BETWEEN r.first_m AND r.last_m) e
 GROUP BY d.m, d.part, e.expected
$f$;
REVOKE ALL ON FUNCTION minute_coverage(timestamptz, timestamptz, smallint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION minute_coverage(timestamptz, timestamptz, smallint) TO ops_api;

-- Data age (R-VIEW-06): newest health event per partition in the last 10 minutes.
CREATE OR REPLACE VIEW v_data_age AS
SELECT kafka_partition, max(sent_at) AS newest_health_event
  FROM instance_health
 WHERE sent_at >= now() - interval '10 minutes'
 GROUP BY kafka_partition;

GRANT SELECT ON txn_event, source_registry, vendor_link, v_data_age TO ops_api;
GRANT SELECT, INSERT ON txn_event TO ops_writer;
GRANT INSERT ON instance_health TO ops_writer;
GRANT SELECT, INSERT, UPDATE ON vendor_link TO ops_writer;
-- instance_health: ops_api has no table privilege on purpose for tenants' sake; platform operators read it
-- through the policy, so it needs SELECT. The policy returns no rows to a tenant-scoped request.
GRANT SELECT ON instance_health TO ops_api;
