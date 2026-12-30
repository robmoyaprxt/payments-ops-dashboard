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

-- instance_health: platform operators only. Tenants read only the two views below.
-- ENABLE without FORCE: the views run as the owner, which is exempt, and expose only minute-level coverage.
ALTER TABLE instance_health ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS api_select ON instance_health;
CREATE POLICY api_select ON instance_health FOR SELECT TO ops_api USING (
    (SELECT current_setting('app.scope', true)) = 'platform');
DROP POLICY IF EXISTS writer_insert ON instance_health;
CREATE POLICY writer_insert ON instance_health FOR INSERT TO ops_writer WITH CHECK (true);

-- Coverage of each minute per Kafka partition (R-VIEW-09): the smallest health-event count over the
-- instances (12 are expected per minute), and whether any instance reported drops. No instance names,
-- no counts of drops.
-- An instance counts as expected in every minute between its first and its last health event. When fewer
-- instances reported in a minute than were expected, the minute counts 0 health events, so a silent instance
-- cannot make the minute look complete. A minute in which no instance reported at all has no row here; the
-- API shows it as "no data", or "partial" when events exist for it.
CREATE OR REPLACE VIEW v_minute_coverage AS
WITH span AS MATERIALIZED (
    SELECT instance_id, kafka_partition,
           date_trunc('minute', min(sent_at)) AS first_minute,
           date_trunc('minute', max(sent_at)) AS last_minute
      FROM instance_health
     GROUP BY instance_id, kafka_partition),
per_minute AS (
    SELECT instance_id, kafka_partition, started_at, date_trunc('minute', sent_at) AS minute,
           count(*) AS received, max(dropped_total) AS dropped_max
      FROM instance_health
     GROUP BY 1, 2, 3, 4),
per_instance AS (
    -- Drops in a minute: the rise of the cumulative counter since the previous minute with events. The window
    -- runs over one row per instance, partition and minute (about 17 000 a day), not over every health event.
    SELECT minute, instance_id, kafka_partition, received,
           dropped_max - coalesce(lag(dropped_max) OVER (
               PARTITION BY instance_id, kafka_partition, started_at ORDER BY minute), dropped_max) AS drops
      FROM per_minute)
SELECT p.minute, p.kafka_partition,
       CASE WHEN count(*) < e.expected THEN 0 ELSE min(p.received) END AS health_events,
       bool_or(p.drops > 0) AS had_drops
  FROM per_instance p
  CROSS JOIN LATERAL (SELECT count(*)::int AS expected FROM span s
                       WHERE s.kafka_partition = p.kafka_partition
                         AND p.minute BETWEEN s.first_minute AND s.last_minute) e
 GROUP BY p.minute, p.kafka_partition, e.expected;

-- Data age (R-VIEW-06): newest health event per partition in the last 10 minutes.
CREATE OR REPLACE VIEW v_data_age AS
SELECT kafka_partition, max(sent_at) AS newest_health_event
  FROM instance_health
 WHERE sent_at >= now() - interval '10 minutes'
 GROUP BY kafka_partition;

GRANT SELECT ON txn_event, source_registry, vendor_link, v_minute_coverage, v_data_age TO ops_api;
GRANT SELECT, INSERT ON txn_event TO ops_writer;
GRANT INSERT ON instance_health TO ops_writer;
GRANT SELECT, INSERT, UPDATE ON vendor_link TO ops_writer;
-- instance_health: ops_api has no table privilege on purpose for tenants' sake; platform operators read it
-- through the policy, so it needs SELECT. The policy returns no rows to a tenant-scoped request.
GRANT SELECT ON instance_health TO ops_api;
