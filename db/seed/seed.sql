-- Seeds 24 hours of synthetic traffic. Rerunnable: it empties the tables and starts again.
-- Run as the database administrator (it must bypass row-level security to load every tenant):
--   psql -v total_rows=3000000 -v seed=0.42 -f seed.sql
-- Synthetic data only. No card data of any kind: events carry the fields of requirements.md R-DATA-01.
--
-- Shape (requirements A-10, A-11, design 2a):
--   50 tenants: t01-t04 are busy (weight 15), t05-t50 are small (weight 2), 152 in total.
--   One vendor per tenant, v1..v5 in turn. Day/night curve peaking at 15:00 America/Chicago.
--   Message types, families, outcome codes and latencies follow plausible debit-card mixes.
--   5 vendors send a heartbeat (0800) every minute; 0.15 % of events are unroutable (no tenant).
\set ON_ERROR_STOP on
\if :{?total_rows} \else \set total_rows 3000000 \endif
\if :{?seed} \else \set seed 0.42 \endif
\timing on
SET search_path = ops_metrics, public;
SELECT setseed(:seed);

CREATE SCHEMA IF NOT EXISTS bench;
CREATE TABLE IF NOT EXISTS bench.meta (k text PRIMARY KEY, v text NOT NULL);

-- Reset
-- Benchmark reset, as the administrator: drop every partition. The upkeep function refuses this on purpose (it never
-- drops anything newer than 24 hours), so the reset does it directly.
DO $$
DECLARE c record;
BEGIN
  FOR c IN SELECT ch.relname FROM pg_inherits i JOIN pg_class ch ON ch.oid = i.inhrelid
            WHERE i.inhparent IN ('ops_metrics.txn_event'::regclass, 'ops_metrics.instance_health'::regclass) LOOP
    EXECUTE format('DROP TABLE ops_metrics.%I', c.relname);
  END LOOP;
END $$;
TRUNCATE vendor_link, source_registry;
DELETE FROM bench.meta;

INSERT INTO bench.meta VALUES
  ('anchor', to_char(date_trunc('minute', now()) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')),
  ('total_rows_requested', :'total_rows'),
  ('seed', :'seed'),
  ('seeded_at', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'));

CREATE TEMP TABLE p AS SELECT date_trunc('minute', now()) AS anchor,
       :total_rows::bigint AS total,
       7200::bigint AS heartbeats,                          -- 5 vendors x 1440 minutes
       round(:total_rows * 0.0015)::bigint AS unroutable;

SELECT ensure_hourly_partitions('txn_event', (SELECT anchor FROM p) - interval '25 hours', (SELECT anchor FROM p) + interval '6 hours');
SELECT ensure_hourly_partitions('instance_health', (SELECT anchor FROM p) - interval '25 hours', (SELECT anchor FROM p) + interval '6 hours');

-- Tenants, vendors, registry
CREATE TEMP TABLE tenants AS
SELECT format('t%s', lpad(i::text, 2, '0')) AS tenant_id,
       format('v%s', (i - 1) % 5 + 1)       AS vendor_id,
       CASE WHEN i <= 4 THEN 15 ELSE 2 END   AS w
  FROM generate_series(1, 50) i;
INSERT INTO source_registry SELECT tenant_id, vendor_id, 'Bank ' || tenant_id FROM tenants;
INSERT INTO vendor_link SELECT format('v%s', i), (SELECT anchor FROM p) - interval '20 seconds', 60 FROM generate_series(1, 5) i;

-- 24 one-hour slots ending at the anchor, each with a share of the day from the day/night curve
CREATE TEMP TABLE slots AS
WITH s AS (
  SELECT k, (SELECT anchor FROM p) - (k + 1) * interval '1 hour' AS slot_start
    FROM generate_series(0, 23) k),
h AS (
  SELECT k, slot_start,
         extract(hour FROM (slot_start + interval '30 minutes') AT TIME ZONE 'America/Chicago')
           + extract(minute FROM (slot_start + interval '30 minutes') AT TIME ZONE 'America/Chicago') / 60.0 AS lh
    FROM s),
r AS (
  SELECT k, slot_start,
         0.15 + 0.85 * exp(-power(least(abs(lh - 15), 24 - abs(lh - 15)), 2) / (2 * 25.0)) AS rate
    FROM h)
SELECT k, slot_start, rate / sum(rate) OVER () AS share FROM r;

-- Events for tenants
INSERT INTO txn_event (event_id, event_time, tenant_id, vendor_id, instance_id, mti, message_class, family,
                       outcome_code, outcome_class, amount_minor, currency, latency_ms, ingested_at)
SELECT gen_random_uuid(),
       a.event_time,
       a.tenant_id,
       a.vendor_id,
       'conn-' || (1 + floor(a.u_inst * 2))::int,
       a.mti,
       CASE a.mti WHEN '0100' THEN 'authorization' WHEN '0200' THEN 'financial'
                  WHEN '0120' THEN 'advice' WHEN '0220' THEN 'advice'
                  WHEN '0400' THEN 'reversal' WHEN '0420' THEN 'reversal' END,
       a.family,
       a.code,
       a.klass,
       CASE WHEN a.family = 'withdrawal' THEN greatest(2000, round(a.amt / 2000.0) * 2000)::bigint ELSE a.amt::bigint END,
       'USD',
       CASE a.klass
         WHEN 'timeout' THEN 3000
         WHEN 'format_error' THEN greatest(1, round(a.lat * 0.3))::int
         WHEN 'system_error' THEN least(29999, round(a.lat * 3))::int
         ELSE least(29999, greatest(1, round(a.lat)))::int END,
       a.event_time + (0.4 + a.u_lag * 1.1) * interval '1 second'
FROM (
  SELECT b.*,
         CASE WHEN b.u_out < .9040 THEN '00' WHEN b.u_out < .9490 THEN '51' WHEN b.u_out < .9640 THEN '05'
              WHEN b.u_out < .9760 THEN '61' WHEN b.u_out < .9840 THEN '55' WHEN b.u_out < .9885 THEN '14'
              WHEN b.u_out < .9915 THEN '91' WHEN b.u_out < .9935 THEN '96' WHEN b.u_out < .9950 THEN '30'
              WHEN b.u_out < .9962 THEN 'NR' WHEN b.u_out < .9964 THEN '99' ELSE '57' END AS code,
         CASE WHEN b.u_out < .9040 THEN 'approved' WHEN b.u_out < .9885 THEN 'declined'
              WHEN b.u_out < .9935 THEN 'system_error' WHEN b.u_out < .9950 THEN 'format_error'
              WHEN b.u_out < .9962 THEN 'timeout' WHEN b.u_out < .9964 THEN 'unmapped'
              ELSE 'declined' END AS klass
  FROM (
    SELECT x.tenant_id, x.vendor_id, x.event_time,
           CASE WHEN x.u_mti < .22 THEN '0100' WHEN x.u_mti < .90 THEN '0200' WHEN x.u_mti < .94 THEN '0220'
                WHEN x.u_mti < .9775 THEN '0420' WHEN x.u_mti < .98 THEN '0400' ELSE '0200' END AS mti,
           CASE WHEN x.u_fam < .70 THEN 'purchase' WHEN x.u_fam < .88 THEN 'withdrawal' WHEN x.u_fam < .91 THEN 'deposit'
                WHEN x.u_fam < .96 THEN 'transfer' ELSE 'payment' END AS family,
           x.u_out, x.u_inst, x.u_lag,
           (CASE x.vendor_id WHEN 'v1' THEN 70 WHEN 'v2' THEN 85 WHEN 'v3' THEN 100 WHEN 'v4' THEN 120 ELSE 60 END)
             * exp(0.55 * sqrt(-2 * ln(1 - x.u_n1)) * cos(2 * pi() * x.u_n2))
             * CASE WHEN x.u_tail < 0.005 THEN 4 ELSE 1 END AS lat,
           greatest(100, round(4000 * exp(1.0 * sqrt(-2 * ln(1 - x.u_a1)) * cos(2 * pi() * x.u_a2)))) AS amt
      FROM (
        SELECT t.tenant_id, t.vendor_id,
               s.slot_start + random() * interval '1 hour' AS event_time,
               random() AS u_mti, random() AS u_fam, random() AS u_out, random() AS u_inst, random() AS u_lag,
               random() AS u_n1, random() AS u_n2, random() AS u_a1, random() AS u_a2, random() AS u_tail
          FROM tenants t
          JOIN slots s ON true
          CROSS JOIN LATERAL generate_series(1,
               round((SELECT total - heartbeats - unroutable FROM p) * (t.w / 152.0) * s.share)::int) g
      ) x
  ) b
) a;

-- Unroutable events: no tenant, a vendor, a routing failure ('92', a system error)
INSERT INTO txn_event (event_id, event_time, tenant_id, vendor_id, instance_id, mti, message_class, family,
                       outcome_code, outcome_class, amount_minor, currency, latency_ms, ingested_at)
SELECT gen_random_uuid(), e.event_time, NULL, format('v%s', 1 + floor(random() * 5)::int),
       'conn-' || (1 + floor(random() * 2))::int, '0200', 'financial', 'purchase', '92', 'system_error',
       greatest(100, round(4000 * random() * 2))::bigint, 'USD', (5 + random() * 20)::int,
       e.event_time + interval '1 second'
  FROM (SELECT s.slot_start + random() * interval '1 hour' AS event_time
          FROM slots s
          CROSS JOIN LATERAL generate_series(1, round((SELECT unroutable FROM p) * s.share)::int) g) e;

-- Heartbeats: each vendor, every minute
INSERT INTO txn_event (event_id, event_time, tenant_id, vendor_id, instance_id, mti, message_class, family,
                       outcome_code, outcome_class, amount_minor, currency, latency_ms, ingested_at)
SELECT gen_random_uuid(), m.minute + random() * interval '5 seconds', NULL, format('v%s', v),
       'conn-' || (1 + (v % 2)), '0800', 'network', NULL, '00', 'approved', NULL, NULL,
       (5 + random() * 35)::int, m.minute + interval '2 seconds'
  FROM (SELECT (SELECT anchor FROM p) - (n + 1) * interval '1 minute' AS minute FROM generate_series(0, 1439) n) m
  CROSS JOIN generate_series(1, 5) v;

-- Health events: 2 instances x 6 Kafka partitions, every 5 s. One partition of conn-2 has a 4 minute gap
-- 6 hours ago and reports drops 3 hours ago, so coverage has partial minutes to find.
INSERT INTO instance_health (instance_id, kafka_partition, started_at, sent_at, captured_total, dropped_total)
SELECT i.instance_id, part, (SELECT anchor FROM p) - interval '30 hours', sent_at,
       (17280 - n) * 4 + part,
       CASE WHEN i.instance_id = 'conn-2' AND part = 3 AND sent_at >= (SELECT anchor FROM p) - interval '3 hours' + interval '1 minute' THEN 120
            WHEN i.instance_id = 'conn-2' AND part = 3 AND sent_at >= (SELECT anchor FROM p) - interval '3 hours' THEN 60
            ELSE 0 END
  FROM (VALUES ('conn-1'), ('conn-2')) AS i(instance_id)
  CROSS JOIN generate_series(0, 5) part
  CROSS JOIN LATERAL (SELECT n, (SELECT anchor FROM p) - n * interval '5 seconds' AS sent_at FROM generate_series(0, 17279) n) t
 WHERE NOT (i.instance_id = 'conn-2' AND part = 3
            AND sent_at >= (SELECT anchor FROM p) - interval '6 hours'
            AND sent_at <  (SELECT anchor FROM p) - interval '6 hours' + interval '4 minutes');

\timing off
VACUUM (ANALYZE) txn_event;
VACUUM (ANALYZE) instance_health;
ANALYZE vendor_link; ANALYZE source_registry;

SELECT (SELECT count(*) FROM txn_event) AS txn_events,
       (SELECT count(*) FROM txn_event WHERE tenant_id IS NULL) AS no_tenant,
       (SELECT count(*) FROM instance_health) AS health_events,
       (SELECT v FROM bench.meta WHERE k = 'anchor') AS anchor;
