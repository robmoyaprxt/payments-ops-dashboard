import test from 'node:test';
import assert from 'node:assert/strict';
import { ViewState } from './merge.ts';
import { buildSeries, figures } from './series.ts';
import type { PageResponse } from '../../contract/src/page.ts';

const END = Date.parse('2026-12-29T20:00:00Z');
const iso = (t: number) => new Date(t).toISOString();
const status = { serverNow: iso(END), newestHealthEvent: null, dataAgeMs: null, vendors: [] };
function load(
  minutes: { t: number; c: Record<string, number>; h: [number, number][] }[],
  cov: { t: number; he: number; d?: boolean }[],
) {
  const vs = new ViewState();
  const r: PageResponse = {
    mode: 'full',
    window: [iso(END - 24 * 3600e3), iso(END)],
    breakdowns: { vendor: {}, messageClass: {}, family: {} },
    list: [],
    status,
    minutes: minutes.map((m) => ({ m: iso(m.t), c: m.c, h: m.h })),
    coverage: cov.map((c) => ({ m: iso(c.t), he: c.he, d: c.d ?? false })),
  };
  vs.apply(r, 1);
  return vs;
}

test('buckets sum their minutes and merge their histograms', () => {
  const vs = load(
    [
      { t: END - 120000, c: { approved: 8, declined: 2 }, h: [[30, 10]] },
      { t: END - 60000, c: { approved: 5 }, h: [[30, 5]] },
    ],
    [
      { t: END - 120000, he: 12 },
      { t: END - 60000, he: 12 },
    ],
  );
  const five = buildSeries(vs, 5, 288, END + 120000).at(-1)!;
  assert.equal(five.total, 15);
  assert.equal(five.counts.approved, 13);
  assert.equal(five.latencyCount, 15);
  const one = buildSeries(vs, 1, 60, END + 120000);
  assert.equal(one.length, 60);
  assert.equal(one.at(-1)!.total, 5);
  assert.equal(one.at(-2)!.total, 10);
});

test('a minute with no events is zero only when it is complete; otherwise partial or no data (R-VIEW-09)', () => {
  const vs = load(
    [{ t: END - 180000, c: { approved: 4 }, h: [] }],
    [
      { t: END - 240000, he: 12 },
      { t: END - 180000, he: 12 },
      { t: END - 120000, he: 3 },
      { t: END - 60000, he: 12, d: true },
    ],
  );
  const s = buildSeries(vs, 1, 5, END + 120000);
  assert.deepEqual(
    s.map((b) => [b.total, b.state]),
    [
      [0, 'no_data'],
      [0, 'complete'],
      [4, 'complete'],
      [0, 'partial'],
      [0, 'partial'],
    ],
  );
});

test('figures use the two denominators of R-VIEW-04 and show unmapped separately', () => {
  const f = figures({ approved: 80, declined: 10, system_error: 5, format_error: 1, timeout: 2, unmapped: 2 });
  assert.equal(f.volume, 100);
  assert.equal(f.approvalRate, 80 / 90);
  assert.equal(f.failureRate, 8 / 100);
  assert.equal(f.unmapped, 2);
  assert.equal(figures({}).approvalRate, null);
});

test('the bucket that holds the current minute is in progress, and is not judged partial while its first health events arrive', () => {
  const vs = load(
    [
      { t: END - 60000, c: { approved: 9 }, h: [] },
      { t: END, c: { approved: 2 }, h: [] },
    ],
    [{ t: END - 60000, he: 12 }],
  );
  vs.apply(
    {
      mode: 'poll',
      window: [iso(END - 240000), iso(END + 60000)],
      breakdowns: { vendor: {}, messageClass: {}, family: {} },
      list: [],
      status,
      minutes: [{ m: iso(END), c: { approved: 2 }, h: [] }],
      coverage: [],
    },
    2,
  );
  const s = buildSeries(vs, 1, 3, END + 4000); // 4 s into the current minute, no health event yet
  assert.deepEqual(
    s.map((b) => b.inProgress),
    [false, false, true],
  );
  assert.equal(s[2].state, 'complete');
  assert.equal(s[2].total, 2);
});
