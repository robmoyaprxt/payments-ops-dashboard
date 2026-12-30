import type pg from 'pg';
import { gzipSync } from 'node:zlib';
import { scoped, type View } from './scope.ts';
import { BUCKETS, MAX_MS, percentileFromHistogram } from '../../contract/src/histogram.ts';
import type { Breakdowns, MinuteData, Mode, PageResponse, Window } from '../../contract/src/page.ts';
import { deriveStatus, type StatusRows } from './status.ts';

export type { Mode, Window, PageResponse, MinuteData, Breakdowns };

export interface Stmt { text: string; values: unknown[] }

// Full load: the last 24 hours. Poll: the last 5 minutes, which the console replaces in what it holds (D-03).
// Edges aligned to the minute and computed once per request. The end is the start of the next minute.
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

// Rollups only apply to views whose filters are tenant and vendor. Any other filter reads the events.
export function rollupEligible(view: View): boolean {
  return view.family === undefined && view.minLatency === undefined && view.outcomeClass === undefined;
}

export type QName = 'q1' | 'q2' | 'q3' | 'q3f' | 'q4' | 'q5';
// fromEvents: read the events even when a rollup could serve the view. The checks use it to compare the two (rollupcheck).
export function statements(view: View, win: Window, opts: { fromEvents?: boolean } = {}): Partial<Record<QName, Stmt[]>> {
  const f = filters(view, 3);
  const w = `event_time >= $1 AND event_time < $2`;
  const base = [...win, ...f.values];
  const useRollup = rollupEligible(view) && !opts.fromEvents;
  const cntTable = 'txn_rollup_1m';
  const latTable = 'txn_rollup_lat_1m';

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
  } else {
    // Views that read the events also return a histogram per minute (sparse: minute, bucket, count), so the console
    // can merge minutes it already holds with the minutes a poll replaces. Same buckets as the rollup.
    q2 = { text: `SELECT date_trunc('minute', event_time) AS minute,
                         width_bucket(ln(greatest(latency_ms, 1)::float8), 0, ln(${MAX_MS}::float8), ${BUCKETS}) AS b, count(*)::int AS n
                  FROM txn_event WHERE ${w} AND ${AF} AND latency_ms IS NOT NULL${f.sql}
                  GROUP BY 1, 2 ORDER BY 1, 2`, values: base };
  }

  // Q3: breakdowns by vendor, outcome class, family, message class, and by tenant for platform operators
  const tenantSet = view.scope === 'platform' && !view.tenant ? ', (tenant_id)' : '';
  const tcol = tenantSet ? 'tenant_id' : 'NULL::text AS tenant_id';
  // One grouped scan that can run in parallel. The API rolls the groups up into the breakdowns by vendor, outcome
  // class, family, message class and (platform scope only) tenant. GROUPING SETS cannot aggregate in parallel and
  // took 4 s on the events in the phase 2 measurement (D-07).
  const gcols = tenantSet ? 'tenant_id, vendor_id, family, message_class, outcome_class' : 'vendor_id, family, message_class, outcome_class';
  const q3grouped: Stmt = { text: `SELECT ${gcols}, count(*)::int AS n FROM txn_event
                 WHERE ${w} AND message_class <> 'network'${f.sql} GROUP BY ${gcols}`, values: base };
  const q3: Stmt = useRollup
    ? { text: `SELECT vendor_id, outcome_class, NULL::text AS family, message_class, ${tcol}, sum(n)::int AS n_all,
                      sum(n) FILTER (WHERE message_class IN ('authorization','financial'))::int AS n_af
                 FROM ${cntTable} WHERE minute >= $1 AND minute < $2 AND message_class <> 'network'${f.sql}
                GROUP BY GROUPING SETS ((vendor_id), (outcome_class), (message_class)${tenantSet})`, values: base }
    : q3grouped;
  // Family breakdown from the family rollup (authorization and financial only). Views that read the events take it
  // from Q3's grouped scan instead.
  const q3f: Stmt | undefined = useRollup
    ? { text: `SELECT family, outcome_class, sum(n)::int AS n FROM txn_rollup_fam_1m
                WHERE minute >= $1 AND minute < $2${f.sql} GROUP BY 1, 2`, values: base }
    : undefined;

  // Q4: first page of the transaction list, newest first, 100 rows (keyset paging for later pages)
  const q4: Stmt = { text: `SELECT event_id, event_time, tenant_id, vendor_id, mti, family, outcome_code, outcome_class,
                                   amount_minor, currency, latency_ms
                              FROM txn_event WHERE ${w} AND message_class <> 'network'${f.sql}
                             ORDER BY event_time DESC, event_id DESC LIMIT 100`, values: base };

  // Q5: status: vendor links, data age, minute coverage, and for operators the newest health event per instance. Tenants
  // never read instance_health directly: only the data-age view and the coverage function (R-VIEW-10). The prototype has one
  // connector instance and judges coverage and data age on all of its health events, for tenants as well (R-VIEW-09, design 2a).
  const q5: Stmt[] = [
    { text: `SELECT vendor_id, last_heartbeat_at, heartbeat_interval_s FROM vendor_link`, values: [] },
    { text: `SELECT max(newest_health_event) AS newest, now() AS server_now FROM v_data_age`, values: [] },
    { text: `SELECT minute, min(health_events) AS health_events, bool_or(had_drops) AS had_drops FROM minute_coverage($1, $2)
              GROUP BY minute ORDER BY minute`, values: win },
  ];
  if (view.scope === 'platform') {
    q5.push({ text: `SELECT DISTINCT ON (instance_id, kafka_partition) instance_id, kafka_partition, sent_at, captured_total, dropped_total
                 FROM instance_health WHERE sent_at >= now() - interval '10 minutes'
                ORDER BY instance_id, kafka_partition, sent_at DESC`, values: [] });
  }
  return { q1: [q1], q2: [q2], q3: [q3], ...(q3f ? { q3f: [q3f] } : {}), q4: [q4], q5 };
}

// Merges the rollup's histograms (they add up, percentiles do not) and reads p50, p95 and p99 with the shared function.
export function percentilesFromHistograms(rows: { minute: Date; hist: (string | number)[] }[]) {
  const merged = new Array(BUCKETS + 2).fill(0);
  const perMinute = rows.map((r) => {
    const h = r.hist.map(Number);
    h.forEach((v, i) => (merged[i] += v));
    return { minute: r.minute, p50: percentileFromHistogram(h, 0.5), p95: percentileFromHistogram(h, 0.95), p99: percentileFromHistogram(h, 0.99) };
  });
  return { perMinute, window: { p50: percentileFromHistogram(merged, 0.5), p95: percentileFromHistogram(merged, 0.95), p99: percentileFromHistogram(merged, 0.99) } };
}

export interface PageTiming {
  total: number; // all queries finished, or failed, and the response is built
  parts: Record<string, number>;
  rows: Record<string, number>;
  error?: string;
  response?: PageResponse;
  jsonBytes?: number; // the response as the API would send it (only when sizes are measured)
  gzipBytes?: number;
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

function buildResponse(view: View, mode: Mode, win: Window, res: Partial<Record<QName, Row[][]>>, useRollup: boolean): PageResponse {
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
    status: deriveStatus({ vendors: q5[0] ?? [], dataAge: q5[1]?.[0], instances: q5[3] } as StatusRows, view.scope === 'platform'),
  };
}

export interface RunOptions {
  mode?: Mode;
  win?: Window;
  sizes?: boolean;       // measure the JSON and gzip size of the response (the benchmark does; the API does not, it costs CPU on every request)
  fromEvents?: boolean;  // see statements()
}

// The queries run in parallel, each on its own connection, as the API runs them; then the response is built.
export async function runPage(pool: pg.Pool, view: View, o: RunOptions = {}): Promise<PageTiming> {
  const mode = o.mode ?? 'full', win = o.win ?? windowNow(new Date(), mode);
  const st = statements(view, win, { fromEvents: o.fromEvents });
  const out: PageTiming = { total: 0, parts: {}, rows: {} };
  const res: Partial<Record<QName, Row[][]>> = {};
  const t0 = performance.now();
  await Promise.all((Object.keys(st) as QName[]).map(async (name) => {
    const t = performance.now();
    try {
      res[name] = await scoped(pool, view, async (c) => {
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
    out.response = buildResponse(view, mode, win, res, rollupEligible(view) && !o.fromEvents);
    if (o.sizes) {
      const json = JSON.stringify(out.response);
      out.jsonBytes = Buffer.byteLength(json);
      out.gzipBytes = gzipSync(json).length;
    }
  }
  out.total = performance.now() - t0;
  return out;
}
