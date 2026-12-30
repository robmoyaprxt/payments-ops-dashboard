import test from 'node:test';
import assert from 'node:assert/strict';
import { BUCKETS, bucketOf, percentileFromHistogram } from './histogram.ts';

// A seeded generator, so the test gives the same numbers every run.
function rng(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const normal = (r: () => number) => Math.sqrt(-2 * Math.log(1 - r())) * Math.cos(2 * Math.PI * r());

const exact = (sorted: number[], q: number) => {
  const pos = (sorted.length - 1) * q,
    lo = Math.floor(pos);
  return sorted[lo] + (sorted[Math.min(lo + 1, sorted.length - 1)] - sorted[lo]) * (pos - lo);
};
const midpoint = (h: number[], q: number) => {
  const tot = h.reduce((a, b) => a + b, 0);
  let c = 0;
  for (let b = 0; b < h.length; b++) {
    c += h[b];
    if (c >= q * tot) return Math.exp(((b - 0.5) * Math.log(30000)) / BUCKETS);
  }
  return NaN;
};

function sample(name: string, n: number, gen: (r: () => number) => number) {
  const r = rng(42),
    values: number[] = [],
    h = new Array(62).fill(0);
  for (let i = 0; i < n; i++) {
    const v = Math.max(1, Math.min(29999, Math.round(gen(r))));
    values.push(v);
    h[bucketOf(v)]++;
  }
  values.sort((a, b) => a - b);
  return { name, values, h };
}

const CASES = [
  sample('lognormal around 80 ms (the simulator)', 50000, (r) => 80 * Math.exp(0.55 * normal(r))),
  sample('fast, around 12 ms', 50000, (r) => 12 * Math.exp(0.4 * normal(r))),
  sample('slow vendor, around 1 s', 50000, (r) => 1000 * Math.exp(0.5 * normal(r))),
  sample('two modes: 60 ms and 2 s', 50000, (r) =>
    r() < 0.9 ? 60 * Math.exp(0.3 * normal(r)) : 2000 * Math.exp(0.3 * normal(r)),
  ),
];

test('bucketOf matches the SQL width_bucket(ln(ms), 0, ln(30000), 60) at the edges', () => {
  assert.equal(bucketOf(1), 1);
  assert.equal(bucketOf(0), 1);
  assert.equal(bucketOf(29999), 60);
  assert.equal(bucketOf(30000), 61);
  assert.equal(bucketOf(120000), 61);
});

for (const c of CASES) {
  test(`interpolated percentiles are within 5% of the exact values: ${c.name}`, () => {
    for (const q of [0.5, 0.95, 0.99]) {
      const e = exact(c.values, q),
        got = percentileFromHistogram(c.h, q);
      assert.ok(Math.abs(got - e) / e < 0.05, `p${q * 100}: exact ${e.toFixed(1)}, histogram ${got.toFixed(1)}`);
    }
  });
}

test('interpolating is closer to the exact value than the bucket middle, on average', () => {
  let interp = 0,
    mid = 0,
    n = 0;
  for (const c of CASES)
    for (const q of [0.5, 0.95, 0.99]) {
      const e = exact(c.values, q);
      interp += Math.abs(percentileFromHistogram(c.h, q) - e) / e;
      mid += Math.abs(midpoint(c.h, q) - e) / e;
      n++;
    }
  assert.ok(
    interp / n < mid / n,
    `mean error ${((100 * interp) / n).toFixed(2)}% against ${((100 * mid) / n).toFixed(2)}% for the middle`,
  );
});

test('an empty histogram has no percentile; a single bucket stays inside its bounds', () => {
  assert.ok(Number.isNaN(percentileFromHistogram(new Array(62).fill(0), 0.5)));
  const h = new Array(62).fill(0);
  h[bucketOf(100)] = 10;
  const v = percentileFromHistogram(h, 0.5);
  assert.ok(v >= 100 / 1.2 && v <= 100 * 1.2);
  const slow = new Array(62).fill(0);
  slow[61] = 3;
  assert.equal(percentileFromHistogram(slow, 0.99), 30000);
});
