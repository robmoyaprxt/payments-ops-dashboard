import type pg from 'pg';
import { scoped, type View } from './db.ts';

// rollup: the wide table as first designed (txn_rollup_wide_1m). rollup2: the split design in db/schema/004_rollup.sql.
export type Variant = 'exact' | 'hist' | 'rollup' | 'rollup2';
export const isRollup = (v: Variant) => v === 'rollup' || v === 'rollup2';
export interface Stmt { text: string; values: unknown[] }
export type Window = [string, string]; // start, end as ISO strings, aligned to the minute (D-03)

// Window: the last 24 hours, edges aligned to the minute and computed once per request (D-03).
export function windowNow(now = new Date()): Window {
  const end = new Date(Math.floor(now.getTime() / 60000) * 60000 + 60000);
  return [new Date(end.getTime() - 24 * 3600e3).toISOString(), end.toISOString()];
}

// Filters. A tenant-scoped request always carries an explicit tenant predicate, so the planner can use the
// tenant index; row-level security then enforces the same rule a second time (R-SEC-02).
function filters(view: View, first: number): { sql: string; values: unknown[] } {
  const parts: string[] = [];
  const values: unknown[] = [];
  const add = (col: string, op: string, v: unknown) => { values.push(v); parts.push(`${col} ${op} $${first + values.length - 1}`); };
  if (view.tenant) add('tenant_id', '=', view.tenant);
  if (view.vendor) add('vendor_id', '=', view.vendor);
  if (view.family) add('family', '=', view.family);
  if (view.minLatency !== undefined) add('latency_ms', '>=', view.minLatency);
  return { sql: parts.length ? ' AND ' + parts.join(' AND ') : '', values };
}

const AF = "message_class IN ('authorization', 'financial')";
const BUCKETS = 60;
const MAX_MS = 30000;

// Latency histogram: 60 logarithmic buckets from 1 ms to 30 s, each about 19 % wider than the one before (design 2a).
export function bucketValue(b: number): number {
  if (b <= 0) return 1;
  if (b > BUCKETS) return MAX_MS;
  return Math.exp(((b - 0.5) * Math.log(MAX_MS)) / BUCKETS); // geometric middle of the bucket
}

// Rollups only apply to views whose filters are all rollup dimensions (tenant, vendor).
export function rollupEligible(view: View): boolean {
  return view.family === undefined && view.minLatency === undefined;
}

export function statements(view: View, win: Window, variant: Variant): Record<'q1' | 'q2' | 'q3' | 'q4' | 'q5', Stmt[]> {
  const f = filters(view, 3);
  const w = `event_time >= $1 AND event_time < $2`;
  const base = [...win, ...f.values];
  const useRollup = isRollup(variant) && rollupEligible(view);
  const cntTable = variant === 'rollup2' ? 'txn_rollup_1m' : 'txn_rollup_wide_1m';
  const latTable = variant === 'rollup2' ? 'txn_rollup_lat_1m' : 'txn_rollup_wide_1m';

  // Q1: counts per minute and outcome class, authorization and financial requests only (R-DATA-10)
  const q1: Stmt = useRollup
    ? { text: `SELECT minute, outcome_class, sum(n)::int AS n FROM ${cntTable}
               WHERE minute >= $1 AND minute < $2 AND message_class IN ('authorization','financial')${f.sql}
               GROUP BY 1, 2 ORDER BY 1, 2`, values: base }
    : { text: `SELECT date_trunc('minute', event_time) AS minute, outcome_class, count(*)::int AS n
               FROM txn_event WHERE ${w} AND ${AF}${f.sql} GROUP BY 1, 2 ORDER BY 1, 2`, values: base };

  // Q2: latency p50, p95, p99 per minute and for the whole window
  let q2: Stmt;
  if (useRollup) {
    const cols = Array.from({ length: BUCKETS + 2 }, (_, i) => `sum(h${i})`).join(', ');
    q2 = { text: `SELECT minute, ARRAY[${cols}]::bigint[] AS hist FROM ${latTable}
                  WHERE minute >= $1 AND minute < $2 AND message_class IN ('authorization','financial')${f.sql}
                  GROUP BY minute ORDER BY minute`, values: base };
  } else if (variant === 'exact' || isRollup(variant)) {
    q2 = { text: `SELECT date_trunc('minute', event_time) AS minute,
                         percentile_cont(ARRAY[0.5, 0.95, 0.99]) WITHIN GROUP (ORDER BY latency_ms) AS p, count(*)::int AS n
                  FROM txn_event WHERE ${w} AND ${AF} AND latency_ms IS NOT NULL${f.sql}
                  GROUP BY ROLLUP (date_trunc('minute', event_time))`, values: base };
  } else {
    q2 = { text: `WITH e AS (
                    SELECT date_trunc('minute', event_time) AS minute,
                           width_bucket(ln(greatest(latency_ms, 1)::float8), 0, ln(${MAX_MS}::float8), ${BUCKETS}) AS b
                      FROM txn_event WHERE ${w} AND ${AF} AND latency_ms IS NOT NULL${f.sql}),
                  h AS (SELECT minute, b, count(*) AS n FROM e GROUP BY GROUPING SETS ((minute, b), (b))),
                  c AS (SELECT minute, b, n, sum(n) OVER (PARTITION BY minute ORDER BY b) AS cum,
                               sum(n) OVER (PARTITION BY minute) AS tot FROM h)
                  SELECT minute,
                         min(b) FILTER (WHERE cum >= 0.50 * tot) AS b50,
                         min(b) FILTER (WHERE cum >= 0.95 * tot) AS b95,
                         min(b) FILTER (WHERE cum >= 0.99 * tot) AS b99,
                         max(tot)::int AS n
                    FROM c GROUP BY minute`, values: base };
  }

  // Q3: breakdowns by vendor, outcome class, family, message class, and by tenant for platform operators
  const tenantSet = view.scope === 'platform' && !view.tenant ? ', (tenant_id)' : '';
  const tcol = tenantSet ? 'tenant_id' : 'NULL::text AS tenant_id';
  // One grouped scan that can run in parallel. The API rolls the groups up into the breakdowns by vendor, outcome
  // class, family, message class and (platform scope only) tenant. GROUPING SETS cannot aggregate in parallel and
  // took 4 s in the first measurement (BENCH_Q3=sets reproduces it).
  const gcols = tenantSet ? 'tenant_id, vendor_id, family, message_class, outcome_class' : 'vendor_id, family, message_class, outcome_class';
  const q3sets: Stmt = { text: `SELECT vendor_id, outcome_class, family, message_class, ${tcol}, count(*)::int AS n_all,
                      count(*) FILTER (WHERE ${AF})::int AS n_af,
                      count(*) FILTER (WHERE ${AF} AND outcome_class = 'approved')::int AS approved,
                      count(*) FILTER (WHERE ${AF} AND outcome_class = 'declined')::int AS declined,
                      count(*) FILTER (WHERE ${AF} AND outcome_class = 'system_error')::int AS system_error,
                      count(*) FILTER (WHERE ${AF} AND outcome_class = 'format_error')::int AS format_error,
                      count(*) FILTER (WHERE ${AF} AND outcome_class = 'timeout')::int AS timeout,
                      count(*) FILTER (WHERE ${AF} AND outcome_class = 'unmapped')::int AS unmapped
                 FROM txn_event WHERE ${w} AND message_class <> 'network'${f.sql}
                GROUP BY GROUPING SETS ((vendor_id), (outcome_class), (family), (message_class)${tenantSet})`, values: base };
  const q3grouped: Stmt = { text: `SELECT ${gcols}, count(*)::int AS n FROM txn_event
                 WHERE ${w} AND message_class <> 'network'${f.sql} GROUP BY ${gcols}`, values: base };
  const q3: Stmt = process.env.BENCH_Q3 === 'sets' ? q3sets : useRollup
    ? { text: `SELECT vendor_id, outcome_class, NULL::text AS family, message_class, ${tcol}, sum(n)::int AS n_all,
                      sum(n) FILTER (WHERE message_class IN ('authorization','financial'))::int AS n_af
                 FROM ${cntTable} WHERE minute >= $1 AND minute < $2${f.sql}
                GROUP BY GROUPING SETS ((vendor_id), (outcome_class), (message_class)${tenantSet})`, values: base }
    : q3grouped;

  // Q4: first page of the transaction list, newest first, 100 rows (keyset paging for later pages)
  const q4: Stmt = { text: `SELECT event_id, event_time, tenant_id, vendor_id, mti, family, outcome_code, outcome_class,
                                   amount_minor, currency, latency_ms
                              FROM txn_event WHERE ${w} AND message_class <> 'network'${f.sql}
                             ORDER BY event_time DESC, event_id DESC LIMIT 100`, values: base };

  // Q5: status: vendor links, data age, minute coverage, and for operators the newest health event per instance.
  // Tenants never read instance_health directly: only the two views (R-VIEW-10).
  const q5: Stmt[] = [{ text: `SELECT vendor_id, last_heartbeat_at, heartbeat_interval_s FROM vendor_link`, values: [] }];
  if (view.scope === 'tenant') {
    q5.push(
      { text: `SELECT max(newest_health_event) AS newest FROM v_data_age WHERE kafka_partition = abs(hashtext($1::text)::bigint) % 6`, values: [view.tenant] },
      { text: `SELECT minute, health_events, had_drops FROM v_minute_coverage
                WHERE kafka_partition = abs(hashtext($1::text)::bigint) % 6 AND minute >= $2 AND minute < $3 ORDER BY minute`,
        values: [view.tenant, ...win] },
    );
  } else {
    q5.push(
      { text: `SELECT min(newest_health_event) AS newest FROM v_data_age`, values: [] },
      { text: `SELECT minute, min(health_events) AS health_events, bool_or(had_drops) AS had_drops FROM v_minute_coverage
                WHERE minute >= $1 AND minute < $2 GROUP BY minute ORDER BY minute`, values: win },
      { text: `SELECT DISTINCT ON (instance_id, kafka_partition) instance_id, kafka_partition, sent_at, captured_total, dropped_total
                 FROM instance_health WHERE sent_at >= now() - interval '10 minutes'
                ORDER BY instance_id, kafka_partition, sent_at DESC`, values: [] },
    );
  }
  return { q1: [q1], q2: [q2], q3: [q3], q4: [q4], q5 };
}

// What the API does with the rollup's histograms: merge them (they add up), then read p50, p95, p99.
export function percentilesFromHistograms(rows: { minute: Date; hist: (string | number)[] }[]) {
  const pick = (h: number[], q: number) => {
    const tot = h.reduce((a, b) => a + b, 0);
    let cum = 0;
    for (let b = 0; b < h.length; b++) { cum += h[b]; if (tot > 0 && cum >= q * tot) return bucketValue(b); }
    return NaN;
  };
  const merged = new Array(BUCKETS + 2).fill(0);
  const perMinute = rows.map((r) => {
    const h = r.hist.map(Number);
    h.forEach((v, i) => (merged[i] += v));
    return { minute: r.minute, p50: pick(h, 0.5), p95: pick(h, 0.95), p99: pick(h, 0.99) };
  });
  return { perMinute, window: { p50: pick(merged, 0.5), p95: pick(merged, 0.95), p99: pick(merged, 0.99) } };
}

export interface PageTiming {
  total: number; // all five queries finished, or failed
  parts: Record<string, number>;
  rows: Record<string, number>;
  bytes: Record<string, number>;
  error?: string;
}

// The five queries run in parallel, each on its own connection, as the API would run them.
export async function runPage(pool: pg.Pool, view: View, variant: Variant, win = windowNow()): Promise<PageTiming> {
  const st = statements(view, win, variant);
  const out: PageTiming = { total: 0, parts: {}, rows: {}, bytes: {} };
  const t0 = performance.now();
  await Promise.all((Object.keys(st) as (keyof typeof st)[]).map(async (name) => {
    const t = performance.now();
    try {
      const results = await scoped(pool, view, async (c) => {
        // Measurement only: the role's 5 s timeout (R-OPS-07) would hide how slow a query really is.
        if (process.env.BENCH_STATEMENT_TIMEOUT) await c.query("SELECT set_config('statement_timeout', $1, true)", [process.env.BENCH_STATEMENT_TIMEOUT]);
        const rs = [];
        for (const s of st[name]) rs.push((await c.query(s.text, s.values)).rows);
        return rs;
      });
      if (name === 'q2' && isRollup(variant) && rollupEligible(view)) results[0] = [percentilesFromHistograms(results[0] as never) as never];
      out.rows[name] = results.reduce((a, r) => a + (name === 'q2' && isRollup(variant) && rollupEligible(view) ? (r[0] as never as { perMinute: unknown[] }).perMinute.length : r.length), 0);
      out.bytes[name] = JSON.stringify(results).length;
    } catch (e) {
      out.error = `${name}: ${(e as Error).message}`;
    }
    out.parts[name] = performance.now() - t;
  }));
  out.total = performance.now() - t0;
  return out;
}
