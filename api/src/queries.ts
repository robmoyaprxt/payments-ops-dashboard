import type pg from 'pg';
import { gzipSync } from 'node:zlib';
import { scoped, type View } from './scope.ts';
import { createShare } from './share.ts';
import { BUCKETS, MAX_MS, percentileFromHistogram } from '../../contract/src/histogram.ts';
import type { Breakdowns, MinuteData, Mode, OutcomeCounts, PageResponse, Window } from '../../contract/src/page.ts';
import { deriveStatus, type StatusRows } from './status.ts';

export type { Mode, Window, PageResponse, MinuteData, Breakdowns };

export interface Stmt {
  text: string;
  values: unknown[];
}

// Full load: the last 24 hours. Poll: the last 5 minutes, which the console replaces in what it holds (D-03).
// Edges aligned to the minute and computed once per request. The end is the start of the next minute.
export const POLL_MINUTES = 5;
// hours: the time range filter, 1, 6 or 24 hours (R-VIEW-02). Polls always cover the last 5 minutes.
export function windowNow(now = new Date(), mode: Mode = 'full', hours = 24): Window {
  const end = new Date(Math.floor(now.getTime() / 60000) * 60000 + 60000);
  const span = mode === 'full' ? hours * 3600e3 : POLL_MINUTES * 60e3;
  return [new Date(end.getTime() - span).toISOString(), end.toISOString()];
}

// Filters. A tenant-scoped request always carries an explicit tenant predicate, so the planner can use the
// tenant index; row-level security then enforces the same rule a second time (R-SEC-02).
function filters(view: View, first: number): { sql: string; values: unknown[] } {
  const parts: string[] = [];
  const values: unknown[] = [];
  const add = (col: string, op: string, v: unknown) => {
    values.push(v);
    parts.push(`${col} ${op} $${first + values.length - 1}`);
  };
  if (view.tenant) add('tenant_id', '=', view.tenant);
  if (view.vendor) add('vendor_id', '=', view.vendor);
  if (view.family) add('family', '=', view.family);
  if (view.minLatency !== undefined) add('latency_ms', '>=', view.minLatency);
  if (view.outcomeClass) add('outcome_class', '=', view.outcomeClass);
  if (view.mti) add('mti', '=', view.mti);
  if (view.outcomeCode) add('outcome_code', '=', view.outcomeCode);
  return { sql: parts.length ? ' AND ' + parts.join(' AND ') : '', values };
}

const AF = "message_class IN ('authorization', 'financial')";

// Rollups only apply to views whose filters are tenant and vendor. Any other filter reads the events.
export function rollupEligible(view: View): boolean {
  return (
    view.family === undefined &&
    view.minLatency === undefined &&
    view.outcomeClass === undefined &&
    view.mti === undefined &&
    view.outcomeCode === undefined
  );
}

export type QName = 'q1' | 'q2' | 'q3' | 'q3f' | 'q3l' | 'q4' | 'q5' | 'q5c';
// fromEvents: read the events even when a rollup could serve the view. The checks use it to compare the two (rollupcheck).
// poll: also return the latency histograms per vendor and per tenant of the window (the "last 5 min" p95 of the breakdowns).
export function statements(
  view: View,
  win: Window,
  opts: { fromEvents?: boolean; poll?: boolean } = {},
): Partial<Record<QName, Stmt[]>> {
  const f = filters(view, 3);
  const w = `event_time >= $1 AND event_time < $2`;
  const base = [...win, ...f.values];
  const useRollup = rollupEligible(view) && !opts.fromEvents;
  const cntTable = 'txn_rollup_1m';
  const latTable = 'txn_rollup_lat_1m';

  // Q1: counts per minute and outcome class, authorization and financial requests only (R-DATA-10)
  const q1: Stmt = useRollup
    ? {
        text: `SELECT minute, outcome_class, sum(n)::int AS n FROM ${cntTable}
               WHERE minute >= $1 AND minute < $2 AND message_class IN ('authorization','financial')${f.sql}
               GROUP BY 1, 2 ORDER BY 1, 2`,
        values: base,
      }
    : {
        text: `SELECT date_trunc('minute', event_time) AS minute, outcome_class, count(*)::int AS n
               FROM txn_event WHERE ${w} AND ${AF}${f.sql} GROUP BY 1, 2 ORDER BY 1, 2`,
        values: base,
      };

  // Q2: latency p50, p95, p99 per minute and for the whole window
  let q2: Stmt;
  if (useRollup) {
    const cols = Array.from({ length: BUCKETS + 2 }, (_, i) => `sum(h${i})`).join(', ');
    q2 = {
      text: `SELECT minute, ARRAY[${cols}]::bigint[] AS hist FROM ${latTable}
                  WHERE minute >= $1 AND minute < $2 AND message_class IN ('authorization','financial')${f.sql}
                  GROUP BY minute ORDER BY minute`,
      values: base,
    };
  } else {
    // Views that read the events also return a histogram per minute (sparse: minute, bucket, count), so the console
    // can merge minutes it already holds with the minutes a poll replaces. Same buckets as the rollup.
    q2 = {
      text: `SELECT date_trunc('minute', event_time) AS minute,
                         width_bucket(ln(greatest(latency_ms, 1)::float8), 0, ln(${MAX_MS}::float8), ${BUCKETS}) AS b, count(*)::int AS n
                  FROM txn_event WHERE ${w} AND ${AF} AND latency_ms IS NOT NULL${f.sql}
                  GROUP BY 1, 2 ORDER BY 1, 2`,
      values: base,
    };
  }

  // Q3: one grouped scan, rolled up in the API into the breakdowns by vendor, family, message class and (platform scope without a
  // tenant filter) tenant. GROUPING SETS cannot aggregate in parallel and took 4 s on the events in the phase 2 measurement (D-07).
  const operator = view.scope === 'platform' && !view.tenant;
  const tcol = operator ? 'tenant_id, ' : '';
  const q3: Stmt = useRollup
    ? {
        text: `SELECT ${tcol}vendor_id, message_class, outcome_class, sum(n)::int AS n FROM ${cntTable}
               WHERE minute >= $1 AND minute < $2 AND message_class <> 'network'${f.sql}
               GROUP BY ${tcol}vendor_id, message_class, outcome_class`,
        values: base,
      }
    : {
        text: `SELECT ${tcol}vendor_id, family, message_class, outcome_class, count(*)::int AS n FROM txn_event
               WHERE ${w} AND message_class <> 'network'${f.sql} GROUP BY ${tcol}vendor_id, family, message_class, outcome_class`,
        values: base,
      };
  // The family breakdown of a rollup view comes from the family rollup (authorization and financial only).
  const q3f: Stmt | undefined = useRollup
    ? {
        text: `SELECT family, outcome_class, sum(n)::int AS n FROM txn_rollup_fam_1m
                WHERE minute >= $1 AND minute < $2${f.sql} GROUP BY 1, 2`,
        values: base,
      }
    : undefined;
  // Latency per vendor and per tenant over the window: summed rollup histograms, or buckets counted from the events.
  const q3l: Stmt | undefined = !opts.poll
    ? undefined
    : useRollup
      ? {
          text: `SELECT ${tcol}vendor_id, ARRAY[${Array.from({ length: BUCKETS + 2 }, (_, i) => `sum(h${i})`).join(', ')}]::bigint[] AS hist FROM ${latTable}
               WHERE minute >= $1 AND minute < $2 AND ${AF}${f.sql} GROUP BY ${tcol}vendor_id`,
          values: base,
        }
      : {
          text: `SELECT ${tcol}vendor_id, width_bucket(ln(greatest(latency_ms, 1)::float8), 0, ln(${MAX_MS}::float8), ${BUCKETS}) AS b, count(*)::int AS n
               FROM txn_event WHERE ${w} AND ${AF} AND latency_ms IS NOT NULL${f.sql} GROUP BY ${tcol}vendor_id, b`,
          values: base,
        };

  // Q4: first page of the transaction list, newest first, 100 rows (keyset paging for later pages)
  const q4: Stmt = {
    text: `SELECT event_id, event_time, tenant_id, vendor_id, mti, family, outcome_code, outcome_class,
                                   amount_minor, currency, latency_ms
                              FROM txn_event WHERE ${w} AND message_class <> 'network'${f.sql}
                             ORDER BY event_time DESC, event_id DESC LIMIT 100`,
    values: base,
  };

  // Q5: status: vendor links, data age, and for operators the newest health event per instance. Tenants
  // never read instance_health directly: only the data-age view and the coverage function (R-VIEW-10). The prototype has one
  // connector instance and judges coverage and data age on all of its health events, for tenants as well (R-VIEW-09, design 2a).
  const q5: Stmt[] = [
    { text: `SELECT vendor_id, last_heartbeat_at, heartbeat_interval_s FROM vendor_link`, values: [] },
    { text: `SELECT max(newest_health_event) AS newest, now() AS server_now FROM v_data_age`, values: [] },
  ];
  if (view.scope === 'platform') {
    q5.push({
      text: `SELECT DISTINCT ON (instance_id, kafka_partition) instance_id, kafka_partition, sent_at, captured_total, dropped_total
                 FROM instance_health WHERE sent_at >= now() - interval '10 minutes'
                ORDER BY instance_id, kafka_partition, sent_at DESC`,
      values: [],
    });
  }
  // Q5c: minute coverage. It holds no tenant data and is the same for every viewer, so runPage shares it.
  const q5c: Stmt = {
    text: `SELECT minute, min(health_events) AS health_events, bool_or(had_drops) AS had_drops FROM minute_coverage($1, $2)
            GROUP BY minute ORDER BY minute`,
    values: win,
  };
  return {
    q1: [q1],
    q2: [q2],
    q3: [q3],
    ...(q3f ? { q3f: [q3f] } : {}),
    ...(q3l ? { q3l: [q3l] } : {}),
    q4: [q4],
    q5,
    q5c: [q5c],
  };
}

// Merges the rollup's histograms (they add up, percentiles do not) and reads p50, p95 and p99 with the shared function.
export function percentilesFromHistograms(rows: { minute: Date; hist: (string | number)[] }[]) {
  const merged = new Array(BUCKETS + 2).fill(0);
  const perMinute = rows.map((r) => {
    const h = r.hist.map(Number);
    h.forEach((v, i) => (merged[i] += v));
    return {
      minute: r.minute,
      p50: percentileFromHistogram(h, 0.5),
      p95: percentileFromHistogram(h, 0.95),
      p99: percentileFromHistogram(h, 0.99),
    };
  });
  return {
    perMinute,
    window: {
      p50: percentileFromHistogram(merged, 0.5),
      p95: percentileFromHistogram(merged, 0.95),
      p99: percentileFromHistogram(merged, 0.99),
    },
  };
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

function buildBreakdowns(
  view: View,
  useRollup: boolean,
  q3: Row[],
  q3f: Row[] | undefined,
  q3l: Row[] | undefined,
): Breakdowns {
  const b: Breakdowns = { vendor: {}, family: {}, messageClass: {} };
  const operator = view.scope === 'platform' && !view.tenant;
  if (operator) b.tenant = {};
  const bump = (m: Record<string, OutcomeCounts>, key: string, outcome: string, n: number) => {
    const e = (m[key] ??= {});
    e[outcome] = (e[outcome] ?? 0) + n;
  };
  const isAF = (c: string) => c === 'authorization' || c === 'financial';
  for (const r of q3) {
    const af = isAF(r.message_class);
    const mc = (b.messageClass[r.message_class] ??= { all: 0, af: 0 });
    mc.all += r.n;
    if (af) mc.af += r.n;
    if (!af) continue; // rates and rows count authorization and financial requests only (R-DATA-10)
    bump(b.vendor, r.vendor_id, r.outcome_class, r.n);
    if (b.tenant) bump(b.tenant, r.tenant_id ?? '~none', r.outcome_class, r.n);
    if (!useRollup) bump(b.family, r.family ?? '~none', r.outcome_class, r.n);
  }
  for (const r of q3f ?? []) bump(b.family, r.family, r.outcome_class, r.n);
  if (q3l) {
    const vh: Record<string, number[]> = {},
      th: Record<string, number[]> = {};
    const add = (m: Record<string, number[]>, k: string, row: Row) => {
      const h = (m[k] ??= new Array(BUCKETS + 2).fill(0));
      if (row.hist)
        (row.hist as (string | number)[]).forEach((v, i) => {
          h[i] += Number(v);
        });
      else h[row.b] += row.n;
    };
    for (const r of q3l) {
      add(vh, r.vendor_id, r);
      if (operator) add(th, r.tenant_id ?? '~none', r);
    }
    const sparse = (m: Record<string, number[]>) =>
      Object.fromEntries(
        Object.entries(m).map(([k, h]) => [k, h.flatMap((n, i): [number, number][] => (n ? [[i, n]] : []))]),
      );
    b.latency = { vendor: sparse(vh), ...(operator ? { tenant: sparse(th) } : {}) };
  }
  return b;
}

function buildResponse(
  view: View,
  mode: Mode,
  win: Window,
  res: Partial<Record<QName, Row[][]>>,
  useRollup: boolean,
): PageResponse {
  const minutes = new Map<string, MinuteData>();
  const get = (m: unknown) => {
    const k = iso(m);
    let e = minutes.get(k);
    if (!e) minutes.set(k, (e = { m: k, c: {}, h: [] }));
    return e;
  };
  for (const r of res.q1?.[0] ?? []) get(r.minute).c[r.outcome_class] = r.n;
  for (const r of res.q2?.[0] ?? []) {
    if (r.hist) {
      const e = get(r.minute);
      (r.hist as (string | number)[]).forEach((v, b) => {
        const n = Number(v);
        if (n) e.h.push([b, n]);
      });
    } else if (r.b !== undefined && r.minute !== null) get(r.minute).h.push([r.b, r.n]);
  }
  const q5 = res.q5 ?? [];
  return {
    mode,
    window: win,
    minutes: [...minutes.values()].sort((a, b) => (a.m < b.m ? -1 : 1)),
    breakdowns: buildBreakdowns(view, useRollup, res.q3?.[0] ?? [], res.q3f?.[0], res.q3l?.[0]),
    list: res.q4?.[0] ?? [],
    coverage: (res.q5c?.[0] ?? []).map((r) => ({ m: iso(r.minute), he: Number(r.health_events), d: !!r.had_drops })),
    status: deriveStatus(
      { vendors: q5[0] ?? [], dataAge: q5[1]?.[0], instances: q5[2] } as StatusRows,
      view.scope === 'platform',
    ),
  };
}

export interface RunOptions {
  mode?: Mode;
  win?: Window;
  hours?: number; // the time range of a full load: 1, 6 or 24 (default)
  sizes?: boolean; // measure the JSON and gzip size of the response (the benchmark does; the API does not, it costs CPU on every request)
  fromEvents?: boolean; // see statements()
  shareCoverage?: boolean; // default true, as the API runs; the single-viewer page timing turns it off
}

// Minute coverage is the only query shared between requests: one run per window, kept for 2 s after it finishes. It is the
// function of db/schema/002, which returns the same rows whatever the scope, so it runs without one.
const COVERAGE_KEPT_MS = 2000;
const coverageShares = new WeakMap<pg.Pool, ReturnType<typeof createShare<Row[][]>>>();
function sharedCoverage(pool: pg.Pool, s: Stmt): Promise<Row[][]> {
  let share = coverageShares.get(pool);
  if (!share) coverageShares.set(pool, (share = createShare<Row[][]>(COVERAGE_KEPT_MS)));
  return share(s.values.join('|'), () => scoped(pool, null, async (c) => [(await c.query(s.text, s.values)).rows]));
}

// The queries run in parallel, each on its own connection, as the API runs them; then the response is built.
export async function runPage(pool: pg.Pool, view: View, o: RunOptions = {}): Promise<PageTiming> {
  const mode = o.mode ?? 'full',
    win = o.win ?? windowNow(new Date(), mode, o.hours);
  const st = statements(view, win, { fromEvents: o.fromEvents, poll: mode === 'poll' });
  const out: PageTiming = { total: 0, parts: {}, rows: {} };
  const res: Partial<Record<QName, Row[][]>> = {};
  const t0 = performance.now();
  await Promise.all(
    (Object.keys(st) as QName[]).map(async (name) => {
      const t = performance.now();
      try {
        // The shared query is waited for outside any transaction, so a waiting request holds no connection.
        res[name] =
          name === 'q5c' && o.shareCoverage !== false
            ? await sharedCoverage(pool, st[name]![0])
            : await scoped(pool, view, async (c) => {
                const rs: Row[][] = [];
                for (const s of st[name]!) rs.push((await c.query(s.text, s.values)).rows);
                return rs;
              });
        out.rows[name] = res[name]!.reduce((a, r) => a + r.length, 0);
      } catch (e) {
        out.error = `${name}: ${(e as Error).message}`;
      }
      out.parts[name] = performance.now() - t;
    }),
  );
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

// A page of the transaction list for drill-down (R-VIEW-03): 100 rows, newest first, with the same filters as the page. Paged by the
// keyset (event_time, event_id): the cursor of the next page is the last row of this one, so a page never repeats or skips a row
// even while new events arrive at the head. Network messages (heartbeats) are not transactions.
export const PAGE_SIZE = 100;
export interface TransactionPage {
  rows: Record<string, unknown>[];
  next: string | null;
}

export function encodeCursor(row: Record<string, unknown>): string {
  return `${(row.event_time as Date).toISOString()}|${row.event_id}`;
}

export async function runTransactions(
  pool: pg.Pool,
  view: View,
  o: { from?: string; to?: string; before?: string; hours?: number } = {},
): Promise<TransactionPage> {
  const win = windowNow(new Date(), 'full', o.hours);
  const f = filters(view, 3);
  const values: unknown[] = [o.from ?? win[0], o.to ?? win[1], ...f.values];
  let cursorSql = '';
  if (o.before) {
    const [t, id] = o.before.split('|');
    values.push(t, id);
    cursorSql = ` AND (event_time, event_id) < ($${values.length - 1}::timestamptz, $${values.length}::uuid)`;
  }
  const rows = await scoped(
    pool,
    view,
    async (c) =>
      (
        await c.query(
          `SELECT event_id, event_time, tenant_id, vendor_id, mti, family, outcome_code, outcome_class, amount_minor, currency, latency_ms
       FROM txn_event WHERE event_time >= $1 AND event_time < $2 AND message_class <> 'network'${f.sql}${cursorSql}
      ORDER BY event_time DESC, event_id DESC LIMIT ${PAGE_SIZE}`,
          values,
        )
      ).rows,
  );
  return { rows, next: rows.length === PAGE_SIZE ? encodeCursor(rows[rows.length - 1]) : null };
}
