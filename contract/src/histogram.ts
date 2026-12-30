// Latency histogram (design 2a): 60 logarithmic buckets from 1 ms to 30 s, each about 19% wider than the one before.
// Index 0 is below 1 ms (unused), 1..60 are the buckets, 61 is 30 s and above. The SQL uses
// width_bucket(ln(latency_ms), 0, ln(30000), 60) with the same constants.
export const BUCKETS = 60;
export const MAX_MS = 30000;
const LN_MAX = Math.log(MAX_MS);

// The bucket a latency falls in, the same as the SQL width_bucket above.
export function bucketOf(ms: number): number {
  const x = Math.log(Math.max(ms, 1));
  return x >= LN_MAX ? BUCKETS + 1 : Math.floor((x / LN_MAX) * BUCKETS) + 1;
}

// The bounds of bucket b, in ms.
const lower = (b: number) => Math.exp(((b - 1) * LN_MAX) / BUCKETS);
const upper = (b: number) => Math.exp((b * LN_MAX) / BUCKETS);

// A percentile read from a histogram, the one function every part uses (R-DATA-04). Inside the bucket that holds the
// percentile, the value is placed by how far into the bucket's count the target rank falls, on the log scale the buckets
// are cut on. Returning the bucket's middle instead, as the first version did, was off by up to about 9% at a bucket edge.
// Returns NaN for an empty histogram.
export function percentileFromHistogram(h: ArrayLike<number>, q: number): number {
  let total = 0;
  for (let b = 0; b < h.length; b++) total += h[b];
  if (total <= 0) return NaN;
  const target = q * total;
  let cum = 0;
  for (let b = 0; b < h.length; b++) {
    if (!h[b]) continue;
    if (cum + h[b] >= target) {
      if (b === 0) return 1;
      if (b > BUCKETS) return MAX_MS;
      const frac = Math.min(1, Math.max(0, (target - cum) / h[b]));
      return lower(b) * (upper(b) / lower(b)) ** frac;
    }
    cum += h[b];
  }
  return MAX_MS;
}
