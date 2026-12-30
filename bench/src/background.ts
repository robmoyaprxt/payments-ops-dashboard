import type pg from 'pg';
import { randomUUID } from 'node:crypto';

// Health events every 5 s from 2 instances to 6 partitions, and a vendor heartbeat, as the pipeline would send.
// Without them the data-age view (last 10 minutes) would be empty as soon as the seed is 10 minutes old.
// startedAt is the instances' start time from the seed (anchor - 30 h): the same instance runs keep sending. (Before the
// third review it was now() - 30 h on every tick, a new start time each time; the coverage rule now reads started_at.)
export function startHealthTicker(writer: pg.Pool, startedAt: string): () => void {
  const tick = async () => {
    try {
      await writer.query(`INSERT INTO instance_health (instance_id, kafka_partition, started_at, sent_at, captured_total, dropped_total)
        SELECT i, p, $1::timestamptz, date_trunc('second', now()), 1000000, 0
          FROM unnest(ARRAY['conn-1','conn-2']) i, generate_series(0, 5) p ON CONFLICT DO NOTHING`, [startedAt]);
      await writer.query(`UPDATE vendor_link SET last_heartbeat_at = GREATEST(last_heartbeat_at, now())`);
    } catch (e) { console.error('ticker:', (e as Error).message); }
  };
  void tick();
  const h = setInterval(tick, 5000);
  return () => clearInterval(h);
}

const TENANTS = Array.from({ length: 50 }, (_, i) => ({ id: `t${String(i + 1).padStart(2, '0')}`, w: i < 4 ? 15 : 2, v: `v${(i % 5) + 1}` }));
const pick = () => { let r = Math.random() * 152; for (const t of TENANTS) { r -= t.w; if (r < 0) return t; } return TENANTS[49]; };

// The ingest service's insert: one transaction per batch, duplicates ignored, only inserted rows counted.
const BUCKETS = Array.from({ length: 62 }, (_, i) => i);
const H = BUCKETS.map((i) => 'h' + i).join(', ');
const hCount = (i: number) => `count(*) FILTER (WHERE latency_ms IS NOT NULL AND width_bucket(ln(greatest(latency_ms, 1)::float8), 0, ln(30000::float8), 60) = ${i})::int`;
// Split design (db/schema/004_rollup.sql): counts, family counts and a histogram for authorization and financial requests,
// one statement.
const splitUpsert = `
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

// Wide design as first drafted (experiment): one table, count and histogram per row.
const rollupUpsert = `
  agg AS (
    SELECT date_trunc('minute', event_time) AS minute, coalesce(tenant_id, '~none') AS tenant_id, vendor_id, message_class, outcome_class,
           count(*)::int AS n,
           ${BUCKETS.map((i) => `count(*) FILTER (WHERE latency_ms IS NOT NULL AND width_bucket(ln(greatest(latency_ms, 1)::float8), 0, ln(30000::float8), 60) = ${i})::int AS h${i}`).join(',\n           ')}
      FROM ins GROUP BY 1, 2, 3, 4, 5)
  INSERT INTO txn_rollup_wide_1m (minute, tenant_id, vendor_id, message_class, outcome_class, n, ${H})
  SELECT minute, tenant_id, vendor_id, message_class, outcome_class, n, ${H} FROM agg
  ON CONFLICT (minute, tenant_id, vendor_id, message_class, outcome_class) DO UPDATE SET
    n = txn_rollup_wide_1m.n + EXCLUDED.n, ${BUCKETS.map((i) => `h${i} = txn_rollup_wide_1m.h${i} + EXCLUDED.h${i}`).join(', ')}`;

export function startWriter(writer: pg.Pool, rowsPerSecond: number, mode: 'none' | 'wide' | 'split' = 'none') {
  const withRollup = mode !== 'none';
  const lat: number[] = [];
  let inserted = 0, errors = 0, errSample = '';
  // One ingest batch. ageMs > 0 inserts late events (event time ageMs in the past), as after a Kafka outage.
  const batch = async (n: number, ageMs = 0) => {
    const ids: string[] = [], times: string[] = [], tn: string[] = [], vn: string[] = [], fam: string[] = [], lms: number[] = [];
    const now = Date.now() - ageMs;
    for (let i = 0; i < n; i++) {
      const t = pick();
      ids.push(randomUUID()); times.push(new Date(now - Math.random() * 1000).toISOString());
      tn.push(t.id); vn.push(t.v); fam.push(['purchase', 'withdrawal', 'transfer'][Math.floor(Math.random() * 3)]);
      lms.push(Math.max(1, Math.round(80 * Math.exp(0.55 * (Math.random() + Math.random() + Math.random() - 1.5) * 2))));
    }
    const insert = `INSERT INTO txn_event (event_id, event_time, tenant_id, vendor_id, instance_id, mti, message_class, family,
                              outcome_code, outcome_class, amount_minor, currency, latency_ms)
       SELECT id, ts, ten, ven, 'conn-1', '0200', 'financial', fam, '00', 'approved', 4000, 'USD', l
         FROM unnest($1::uuid[], $2::timestamptz[], $3::text[], $4::text[], $5::text[], $6::int[]) AS u(id, ts, ten, ven, fam, l)
       ON CONFLICT (event_id, event_time) DO NOTHING`;
    // Only rows actually inserted count toward the rollup, in the same statement and transaction (R-DATA-03).
    const sql = withRollup
      ? `WITH ins AS (${insert} RETURNING event_time, tenant_id, vendor_id, message_class, family, outcome_class, latency_ms), ${(mode === 'split' ? splitUpsert : rollupUpsert).trimStart()}`
      : insert + ' RETURNING event_id';
    const r = await writer.query(sql, [ids, times, tn, vn, fam, lms]);
    return withRollup ? ids.length : (r.rowCount ?? 0);
  };
  let h: ReturnType<typeof setInterval> | undefined;
  const start = () => {
    h = setInterval(async () => {
      const t0 = performance.now();
      try { inserted += await batch(rowsPerSecond); lat.push(performance.now() - t0); } catch (e) { errors++; errSample = (e as Error).message; }
    }, 1000);
  };
  if (rowsPerSecond > 0) start();
  return { stop: () => clearInterval(h), batch, stats: () => ({ batches: lat.length, inserted, errors, errSample, lat }) };
}
