// Turns what the console holds (ViewState) into the points of the charts: per-minute buckets for the last hour, or
// 5-minute buckets for 24 hours. Pure, so it is tested without a browser.
import { ViewState, percentiles } from './merge.ts';
import { minuteState, type MinuteState } from '../../contract/src/coverage.ts';

export const CLASSES = ['approved', 'declined', 'system_error', 'format_error', 'timeout', 'unmapped'] as const;
export type OutcomeKey = (typeof CLASSES)[number];
export interface Bucket {
  startMs: number;
  minutes: number;
  counts: Record<string, number>;
  total: number;
  state: MinuteState; // the worst state of the minutes in the bucket
  inProgress: boolean; // the bucket holds the current minute, which is still filling
  p50: number;
  p95: number;
  p99: number;
  latencyCount: number;
}
const RANK: Record<MinuteState, number> = { complete: 0, partial: 1, no_data: 2 };

export function buildSeries(vs: ViewState, minutesPerBucket: number, buckets: number, nowMs: number): Bucket[] {
  const endMs = vs.end ? Date.parse(vs.end) : Math.floor(nowMs / 60000) * 60000 + 60000;
  const out: Bucket[] = [];
  for (let i = 0; i < buckets; i++) {
    const startMs = endMs - (buckets - i) * minutesPerBucket * 60000;
    const counts: Record<string, number> = {};
    const hist = new Array(62).fill(0);
    let total = 0,
      state: MinuteState = 'complete',
      inProgress = false;
    for (let j = 0; j < minutesPerBucket; j++) {
      const t = startMs + j * 60000,
        k = new Date(t).toISOString();
      const m = vs.minutes.get(k)?.v,
        cov = vs.coverage.get(k)?.v;
      let n = 0;
      if (m) {
        for (const [c, x] of Object.entries(m.c)) {
          counts[c] = (counts[c] ?? 0) + x;
          n += x;
        }
        for (const [b, x] of m.h) hist[b] += x;
      }
      total += n;
      if (nowMs >= t && nowMs - t < 60000) inProgress = true;
      const s = minuteState({ he: cov?.he ?? 0, drops: cov?.d ?? false, hasEvents: n > 0, minuteStartMs: t, nowMs });
      if (RANK[s] > RANK[state]) state = s;
    }
    out.push({ startMs, minutes: minutesPerBucket, counts, total, state, inProgress, ...pick(percentiles(hist)) });
  }
  return out;
}
const pick = (p: ReturnType<typeof percentiles>) => ({
  p50: p.p50,
  p95: p.p95,
  p99: p.p99,
  latencyCount: p.latencyCount,
});

// Figures of the page header (R-VIEW-04): over authorization and financial requests only (the response carries nothing else).
export function figures(counts: Record<string, number>) {
  const c = (k: string) => counts[k] ?? 0;
  const volume = Object.values(counts).reduce((a, b) => a + b, 0);
  const decided = c('approved') + c('declined');
  return {
    volume,
    approvalRate: decided ? c('approved') / decided : null, // approved / (approved + declined)
    failureRate: volume ? (c('system_error') + c('format_error') + c('timeout')) / volume : null, // failures / all
    unmapped: c('unmapped'),
  };
}
