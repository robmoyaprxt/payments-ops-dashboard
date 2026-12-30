import type pg from 'pg';
import { gzipSync } from 'node:zlib';
import { scoped, type View } from './db.ts';

// rollup: the wide table as first designed (txn_rollup_wide_1m). rollup2: the split design in db/schema/004_rollup.sql.
export type Variant = 'exact' | 'hist' | 'rollup' | 'rollup2';
export const isRollup = (v: Variant) => v === 'rollup' || v === 'rollup2';
export interface Stmt { text: string; values: unknown[] }
export type Window = [string, string]; // start, end as ISO strings, aligned to the minute (D-03)

// Full load: the last 24 hours. Poll: the last 5 minutes, which the console replaces in what it holds (D-03).
// Edges aligned to the minute and computed once per request. The end is the start of the next minute.
export type Mode = 'full' | 'poll';
export const POLL_MINUTES = 5;
export function windowNow(now = new Date(), mode: Mode = 'full'): Window {
  const end = new Date(Math.floor(now.getTime() / 60000) * 60000 + 60000);
  const span = mode === 'full' ? 24 * 3600e3 : POLL_MINUTES * 60e3;
  return [new Date(end.getTime() - span).toISOString(), end.toISOString()];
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
  if (view.outcomeClass) add('outcome_class', '=', view.outcomeClass);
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

// Rollups only apply to views whose filters are tenant and vendor. Any other filter reads the events.
export function rollupEligible(view: View): boolean {
  return view.family === undefined && view.minLatency === undefined && view.outcomeClass === undefined;
}

export type QName = 'q1' | 'q2' | 'q3' | 'q3f' | 'q4' | 'q5';
export function statements(view: View, win: Window, variant: Variant): Partial<Record<QName, Stmt[]>> {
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
  } else if (variant === 'rollup2') {
    // Views that read the events also return a histogram per minute (sparse: minute, bucket, count), so the console
    // can merge minutes it already holds with the minutes a poll replaces. Same buckets as the rollup.
    q2 = { text: `SELECT date_trunc('minute', event_time) AS minute,
                         width_bucket(ln(greatest(latency_ms, 1)::float8), 0, ln(${MAX_MS}::float8), ${BUCKETS}) AS b, count(*)::int AS n
                  FROM txn_event WHERE ${w} AND ${AF} AND latency_ms IS NOT NULL${f.sql}
                  GROUP BY 1, 2 ORDER BY 1, 2`, values: base };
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
                 FROM ${cntTable} WHERE minute >= $1 AND minute < $2 AND message_class <> 'network'${f.sql}
                GROUP BY GROUPING SETS ((vendor_id), (outcome_class), (message_class)${tenantSet})`, values: base }
    : q3grouped;
  // Family breakdown from the family rollup (authorization and financial only). Views that read the events take it
  // from Q3's grouped scan instead.
  const q3f: Stmt | undefined = variant === 'rollup2' && useRollup
    ? { text: `SELECT family, outcome_class, sum(n)::int AS n FROM txn_rollup_fam_1m
                WHERE minute >= $1 AND minute < $2${f.sql} GROUP BY 1, 2`, values: base }
    : undefined;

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
      { text: `SELECT minute, health_events, had_drops FROM minute_coverage($2, $3, (abs(hashtext($1::text)::bigint) % 6)::smallint)
                ORDER BY minute`, values: [view.tenant, ...win] },
    );
  } else {
    q5.push(
      { text: `SELECT min(newest_health_event) AS newest FROM v_data_age`, values: [] },
      { text: `SELECT minute, min(health_events) AS health_events, bool_or(had_drops) AS had_drops FROM minute_coverage($1, $2)
                GROUP BY minute ORDER BY minute`, values: win },
      { text: `SELECT DISTINCT ON (instance_id, kafka_partition) instance_id, kafka_partition, sent_at, captured_total, dropped_total
                 FROM instance_health WHERE sent_at >= now() - interval '10 minutes'
                ORDER BY instance_id, kafka_partition, sent_at DESC`, values: [] },
    );
  }
  return { q1: [q1], q2: [q2], q3: [q3], ...(q3f ? { q3f: [q3f] } : {}), q4: [q4], q5 };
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
  total: number; // all queries finished, or failed, and the response is built
  parts: Record<string, number>;
  rows: Record<string, number>;
  error?: string;
  response?: PageResponse;
  jsonBytes?: number; // the response as the API would send it
  gzipBytes?: number;
}

// What the API sends to the console. minutes: counts by outcome class and a sparse latency histogram ([bucket, count]
// pairs) per minute, authorization and financial requests only. The console sums and merges them into the totals,
// rates and window percentiles, so a poll that replaces the last 5 minutes keeps every figure consistent.
export interface MinuteData { m: string; c: Record<string, number>; h: [number, number][] }
export interface Breakdowns {
  vendor: Record<string, { all: number; af: number }>;
  outcome: Record<string, { all: number; af: number }>;
  messageClass: Record<string, { all: number; af: number }>;
  tenant?: Record<string, { all: number; af: number }>;
  family: Record<string, Record<string, number>>; // family -> outcome class -> count, authorization and financial only
}
export interface PageResponse {
  mode: Mode;
  window: Window;
  minutes: MinuteData[];
  breakdowns: Breakdowns;
  list: Record<string, unknown>[];
  coverage: { m: string; he: number; d: boolean }[];
  status: Record<string, unknown>;
}

const iso = (d: unknown) => (d instanceof Date ? d.toISOString() : String(d));
type Row = Record<string, any>;

function buildBreakdowns(view: View, useRollup: boolean, q3: Row[], q3f: Row[] | undefined): Breakdowns {
  const b: Breakdowns = { vendor: {}, outcome: {}, messageClass: {}, family: {} };
  const operator = view.scope === 'platform' && !view.tenant;
  if (operator) b.tenant = {};
  const add = (m: Record<string, { all: number; af: number }>, k: string, all: number, af: number) => {
    const e = (m[k] ??= { all: 0, af: 0 }); e.all += all; e.af += af;
  };
  const isAF = (c: string) => c === 'authorization' || c === 'financial';
  if (useRollup) {
    // Grouping sets: exactly one of the grouped columns is set in each row.
    for (const r of q3) {
      if (r.vendor_id != null) add(b.vendor, r.vendor_id, r.n_all, r.n_af);
      else if (r.outcome_class != null) add(b.outcome, r.outcome_class, r.n_all, r.n_af);
      else if (r.message_class != null) add(b.messageClass, r.message_class, r.n_all, r.n_af);
      else if (r.tenant_id != null && b.tenant) add(b.tenant, r.tenant_id, r.n_all, r.n_af);
    }
    for (const r of q3f ?? []) (b.family[r.family] ??= {})[r.outcome_class] = ((b.family[r.family] ??= {})[r.outcome_class] ?? 0) + r.n;
  } else {
    for (const r of q3) {
      const af = isAF(r.message_class) ? r.n : 0;
      add(b.vendor, r.vendor_id, r.n, af);
      add(b.outcome, r.outcome_class, r.n, af);
      add(b.messageClass, r.message_class, r.n, af);
      if (b.tenant) add(b.tenant, r.tenant_id ?? '~none', r.n, af);
      if (af) { const f = (b.family[r.family ?? '~none'] ??= {}); f[r.outcome_class] = (f[r.outcome_class] ?? 0) + r.n; }
    }
  }
  return b;
}

function buildResponse(view: View, variant: Variant, mode: Mode, win: Window, res: Partial<Record<QName, Row[][]>>): PageResponse {
  const useRollup = isRollup(variant) && rollupEligible(view);
  const minutes = new Map<string, MinuteData>();
  const get = (m: unknown) => { const k = iso(m); let e = minutes.get(k); if (!e) minutes.set(k, (e = { m: k, c: {}, h: [] })); return e; };
  for (const r of res.q1?.[0] ?? []) get(r.minute).c[r.outcome_class] = r.n;
  for (const r of res.q2?.[0] ?? []) {
    if (r.hist) { const e = get(r.minute); (r.hist as (string | number)[]).forEach((v, b) => { const n = Number(v); if (n) e.h.push([b, n]); }); }
    else if (r.b !== undefined && r.minute !== null) get(r.minute).h.push([r.b, r.n]);
  }
  const q5 = res.q5 ?? [];
  return {
    mode, window: win,
    minutes: [...minutes.values()].sort((a, b) => (a.m < b.m ? -1 : 1)),
    breakdowns: buildBreakdowns(view, useRollup, res.q3?.[0] ?? [], res.q3f?.[0]),
    list: res.q4?.[0] ?? [],
    coverage: (q5[2] ?? []).map((r) => ({ m: iso(r.minute), he: Number(r.health_events), d: !!r.had_drops })),
    status: { vendors: q5[0] ?? [], dataAge: q5[1]?.[0] ?? null, ...(q5[3] ? { instances: q5[3] } : {}) },
  };
}

// The queries run in parallel, each on its own connection, as the API would run them; then the API builds the response.
export async function runPage(pool: pg.Pool, view: View, variant: Variant, mode: Mode = 'full', win = windowNow(new Date(), mode)): Promise<PageTiming> {
  const st = statements(view, win, variant);
  const out: PageTiming = { total: 0, parts: {}, rows: {} };
  const res: Partial<Record<QName, Row[][]>> = {};
  const t0 = performance.now();
  await Promise.all((Object.keys(st) as QName[]).map(async (name) => {
    const t = performance.now();
    try {
      res[name] = await scoped(pool, view, async (c) => {
        // Measurement only: the role's 5 s timeout (R-OPS-07) would hide how slow a query really is.
        if (process.env.BENCH_STATEMENT_TIMEOUT) await c.query("SELECT set_config('statement_timeout', $1, true)", [process.env.BENCH_STATEMENT_TIMEOUT]);
        const rs: Row[][] = [];
        for (const s of st[name]!) rs.push((await c.query(s.text, s.values)).rows);
        return rs;
      });
      out.rows[name] = res[name]!.reduce((a, r) => a + r.length, 0);
    } catch (e) {
      out.error = `${name}: ${(e as Error).message}`;
    }
    out.parts[name] = performance.now() - t;
  }));
  if (!out.error) {
    out.response = buildResponse(view, variant, mode, win, res);
    const json = JSON.stringify(out.response);
    out.jsonBytes = Buffer.byteLength(json);
    out.gzipBytes = gzipSync(json).length;
  }
  out.total = performance.now() - t0;
  return out;
}
