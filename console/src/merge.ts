// What the console holds for one view (D-03). Moved from bench/src/client.ts in phase 4; the benchmark imports it from here.
// What it holds: 24 hours of minutes, each with its counts and latency histogram, the
// coverage of each minute, the transaction list, and the two breakdowns ("last 5 min" from polls, "24 h" from reloads).
//
// Every response carries the sequence number of its request, taken when the request starts. A minute is replaced only
// by a response whose request started later than the one that last wrote it. A reload runs in the background while
// polls go on, so a reload that started before a poll and finished after it does not overwrite the poll's minutes.
// Minutes older than 24 hours before the newest window end are dropped.
import { percentileFromHistogram } from '../../contract/src/histogram.ts';
import type { Breakdowns, MinuteData, PageResponse, PageStatus } from '../../contract/src/page.ts';

interface Held<T> {
  seq: number;
  v: T;
}

export class ViewState {
  minutes = new Map<string, Held<MinuteData | null>>(); // null: the minute was covered and had no events
  coverage = new Map<string, Held<{ he: number; d: boolean } | null>>();
  list: { seq: number; row: Record<string, any> }[] = [];
  bd24?: Held<Breakdowns> & { at: string };
  bd5?: Held<Breakdowns> & { at: string };
  status?: Held<PageStatus>; // from the newest request: data age and vendor status are not per minute
  end = '';

  apply(r: PageResponse, seq: number): void {
    const [from, to] = r.window;
    const byMin = new Map(r.minutes.map((m) => [m.m, m]));
    const byCov = new Map(r.coverage.map((c) => [c.m, c]));
    const accepted = new Set<string>();
    for (let t = Date.parse(from); t < Date.parse(to); t += 60e3) {
      const k = new Date(t).toISOString();
      const held = this.minutes.get(k);
      if (held && held.seq > seq) continue; // a newer request already wrote this minute
      accepted.add(k);
      this.minutes.set(k, { seq, v: byMin.get(k) ?? null });
      const c = byCov.get(k);
      this.coverage.set(k, { seq, v: c ? { he: c.he, d: c.d } : null });
    }
    // Transaction list: the response is authoritative for the accepted minutes it covers. A response with 100 rows
    // covers only back to its oldest row; one with fewer covers its whole window.
    const listFrom =
      r.list.length >= 100 ? new Date(String(r.list[r.list.length - 1].event_time)).getTime() : Date.parse(from);
    const minuteOf = (row: Record<string, any>) =>
      new Date(Math.floor(new Date(row.event_time).getTime() / 60e3) * 60e3).toISOString();
    const covered = (row: Record<string, any>) =>
      new Date(row.event_time).getTime() >= listFrom && accepted.has(minuteOf(row));
    this.list = [...this.list.filter((x) => !covered(x.row)), ...r.list.filter(covered).map((row) => ({ seq, row }))]
      .sort(
        (a, b) =>
          new Date(b.row.event_time).getTime() - new Date(a.row.event_time).getTime() ||
          String(b.row.event_id).localeCompare(String(a.row.event_id)),
      )
      .slice(0, 100);
    if (r.mode === 'full' && (!this.bd24 || seq > this.bd24.seq)) this.bd24 = { seq, v: r.breakdowns, at: to };
    if (r.mode === 'poll' && (!this.bd5 || seq > this.bd5.seq)) this.bd5 = { seq, v: r.breakdowns, at: to };
    if (!this.status || seq > this.status.seq) this.status = { seq, v: r.status };
    if (to > this.end) this.end = to;
    const oldest = new Date(Date.parse(this.end) - 24 * 3600e3).toISOString();
    for (const k of this.minutes.keys())
      if (k < oldest) {
        this.minutes.delete(k);
        this.coverage.delete(k);
      }
  }

  // Totals over the 24 hours held: counts by outcome class, and p50/p95/p99 from the merged histograms.
  totals() {
    const c: Record<string, number> = {};
    const h = new Array(62).fill(0);
    for (const { v } of this.minutes.values()) {
      if (!v) continue;
      for (const [k, n] of Object.entries(v.c)) c[k] = (c[k] ?? 0) + n;
      for (const [b, n] of v.h) h[b] += n;
    }
    return { counts: c, ...percentiles(h) };
  }
}

// p50, p95 and p99 of the minutes given, from their merged histograms (R-DATA-04: histograms add up, percentiles do not).
export function histPercentiles(minutes: (MinuteData | null | undefined)[]) {
  const h = new Array(62).fill(0);
  for (const m of minutes) if (m) for (const [b, n] of m.h) h[b] += n;
  return percentiles(h);
}

export function percentiles(h: number[]) {
  const latencyCount = h.reduce((a, b) => a + b, 0);
  return {
    latencyCount,
    p50: percentileFromHistogram(h, 0.5),
    p95: percentileFromHistogram(h, 0.95),
    p99: percentileFromHistogram(h, 0.99),
  };
}
