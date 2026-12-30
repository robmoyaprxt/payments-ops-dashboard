// The rollup update that runs in the same statement and transaction as each event insert (R-DATA-11, D-06). Moved from
// bench/src/background.ts, where the phase 2 writer first ran it; the benchmark writer now imports it from here.
export const BUCKETS = Array.from({ length: 62 }, (_, i) => i);
export const H = BUCKETS.map((i) => 'h' + i).join(', ');
export const hCount = (i: number) =>
  `count(*) FILTER (WHERE latency_ms IS NOT NULL AND width_bucket(ln(greatest(latency_ms, 1)::float8), 0, ln(30000::float8), 60) = ${i})::int`;

// Split design (db/schema/004_rollup.sql): counts, family counts and a histogram for authorization and financial requests,
// one statement. It follows a CTE named ins that returns the rows actually inserted.
export const ROLLUP_UPSERT = `
  cnt AS (
    INSERT INTO txn_rollup_1m (minute, tenant_id, vendor_id, message_class, outcome_class, n)
    SELECT date_trunc('minute', event_time), coalesce(tenant_id, '~none'), vendor_id, message_class, outcome_class, count(*)::int
      FROM ins GROUP BY 1, 2, 3, 4, 5
    ON CONFLICT (minute, tenant_id, vendor_id, message_class, outcome_class) DO UPDATE SET n = txn_rollup_1m.n + EXCLUDED.n
    RETURNING 1),
  fam AS (
    INSERT INTO txn_rollup_fam_1m (minute, tenant_id, vendor_id, family, outcome_class, n)
    SELECT date_trunc('minute', event_time), coalesce(tenant_id, '~none'), vendor_id, coalesce(family, '~none'), outcome_class, count(*)::int
      FROM ins WHERE message_class IN ('authorization', 'financial') GROUP BY 1, 2, 3, 4, 5
    ON CONFLICT (minute, tenant_id, vendor_id, family, outcome_class) DO UPDATE SET n = txn_rollup_fam_1m.n + EXCLUDED.n
    RETURNING 1)
  INSERT INTO txn_rollup_lat_1m (minute, tenant_id, vendor_id, message_class, n, ${H})
  SELECT date_trunc('minute', event_time), coalesce(tenant_id, '~none'), vendor_id, message_class,
         count(*) FILTER (WHERE latency_ms IS NOT NULL)::int, ${BUCKETS.map(hCount).join(', ')}
    FROM ins WHERE message_class IN ('authorization', 'financial') GROUP BY 1, 2, 3, 4
  ON CONFLICT (minute, tenant_id, vendor_id, message_class) DO UPDATE SET
    n = txn_rollup_lat_1m.n + EXCLUDED.n, ${BUCKETS.map((i) => `h${i} = txn_rollup_lat_1m.h${i} + EXCLUDED.h${i}`).join(', ')}`;
