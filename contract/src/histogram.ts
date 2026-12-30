// Latency histogram (design 2a): 60 logarithmic buckets from 1 ms to 30 s, each about 19% wider than the one before.
// Index 0 is below 1 ms (unused), 1..60 are the buckets, 61 is 30 s and above. The SQL uses
// width_bucket(ln(latency_ms), 0, ln(30000), 60) with the same constants.
export const BUCKETS = 60;
export const MAX_MS = 30000;

// The value a bucket stands for: its geometric middle.
export function bucketValue(b: number): number {
  if (b <= 0) return 1;
  if (b > BUCKETS) return MAX_MS;
  return Math.exp(((b - 0.5) * Math.log(MAX_MS)) / BUCKETS);
}
