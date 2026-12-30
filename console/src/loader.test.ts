import test from 'node:test';
import assert from 'node:assert/strict';
import { backoffMs, startLoader } from './loader.ts';
import type { Mode, PageResponse } from '../../contract/src/page.ts';

// A clock the test moves by hand, so a minute of loading takes no time.
function clock() {
  let now = 0;
  const timers: { at: number; fn: () => void; cancelled: boolean }[] = [];
  return {
    schedule: (fn: () => void, ms: number) => {
      const t = { at: now + ms, fn, cancelled: false };
      timers.push(t);
      return () => {
        t.cancelled = true;
      };
    },
    now: () => now,
    // runs everything due up to the new time, in order, letting the promises in between settle
    async advance(ms: number) {
      const to = now + ms;
      for (;;) {
        await new Promise((r) => setImmediate(r));
        const due = timers.filter((t) => !t.cancelled && t.at <= to).sort((a, b) => a.at - b.at)[0];
        if (!due) break;
        due.cancelled = true;
        now = due.at;
        due.fn();
      }
      now = to;
      await new Promise((r) => setImmediate(r));
    },
  };
}

const END = Date.parse('2026-12-29T20:00:00Z');
const iso = (t: number) => new Date(t).toISOString();
const status = { serverNow: iso(END), newestHealthEvent: null, dataAgeMs: null, vendors: [] };
function page(mode: Mode, perMinute: number): PageResponse {
  const minutes = mode === 'full' ? 1440 : 5;
  const from = END - minutes * 60000;
  return {
    mode,
    window: [iso(from), iso(END)],
    breakdowns: { vendor: {}, family: {}, messageClass: {} },
    list: [],
    status,
    coverage: [],
    minutes: Array.from({ length: minutes }, (_, i) => ({
      m: iso(from + i * 60000),
      c: { approved: perMinute },
      h: [],
    })),
  };
}

function harness(script: (mode: Mode, call: number) => PageResponse | Error) {
  const c = clock();
  const calls: Mode[] = [],
    loaded: number[] = [],
    errors: [string | null, number | null][] = [];
  let holds = 0;
  const stop = startLoader({
    fetchPage: async (mode) => {
      calls.push(mode);
      const r = script(mode, calls.length);
      if (r instanceof Error) throw r;
      return r;
    },
    schedule: c.schedule,
    random: () => 0.5,
    onLoaded: (s) => {
      loaded.push(c.now());
      holds = s.minutes.size;
    },
    onChange: () => {},
    onError: (m, retry) => errors.push([m, retry]),
  });
  return { c, calls, loaded, errors, stop, held: () => holds };
}

test('a failed full load: no poll is made, nothing is shown, the error is reported and the load is retried with a backoff', async () => {
  const h = harness((mode, n) => (n <= 3 ? new Error('HTTP 500') : page(mode, 7)));
  await h.c.advance(0);
  assert.deepEqual(h.calls, ['full']);
  assert.equal(h.loaded.length, 0);
  await h.c.advance(20000); // 1 s + 2 s + 4 s of backoff, then the fourth try works
  assert.deepEqual(h.calls.slice(0, 4), ['full', 'full', 'full', 'full']);
  assert.deepEqual(h.errors.slice(0, 3), [
    ['HTTP 500', 1000],
    ['HTTP 500', 2000],
    ['HTTP 500', 4000],
  ]);
  assert.ok(!h.calls.slice(0, 4).includes('poll'), 'no poll before a full load worked');
  assert.equal(h.loaded.length, 1);
  assert.equal(h.held(), 1440, 'what the page holds is the full range');
  await h.c.advance(5000);
  assert.ok(h.calls.includes('poll'), 'polling starts after the full load worked');
  assert.equal(h.errors.at(-1)?.[0], null, 'the error is cleared');
  h.stop();
});

test('the retry backoff is short and stops growing at 8 s', () => {
  assert.deepEqual([0, 1, 2, 3, 4, 10].map(backoffMs), [1000, 2000, 4000, 8000, 8000, 8000]);
});

test('a failed background reload does not stop the polls, and is retried', async () => {
  let fullCalls = 0;
  const h = harness((mode) => {
    if (mode === 'full' && ++fullCalls === 2) return new Error('HTTP 503'); // the first background reload fails once
    return page(mode, 7);
  });
  await h.c.advance(80000);
  assert.ok(fullCalls >= 3, `reload tried again, ${fullCalls} full loads`);
  assert.ok(h.calls.filter((m) => m === 'poll').length > 20, 'polls went on');
  assert.equal(h.loaded.length, 1);
  h.stop();
});

test('polls are paused while the tab is hidden, and no request is made after stop', async () => {
  const c = clock();
  const calls: Mode[] = [];
  let hidden = false;
  const stop = startLoader({
    fetchPage: async (mode) => {
      calls.push(mode);
      return page(mode, 1);
    },
    schedule: c.schedule,
    random: () => 0.5,
    hidden: () => hidden,
    onLoaded: () => {},
    onChange: () => {},
    onError: () => {},
  });
  await c.advance(10000);
  const before = calls.filter((m) => m === 'poll').length;
  assert.ok(before >= 4);
  hidden = true;
  await c.advance(10000);
  assert.equal(calls.filter((m) => m === 'poll').length, before);
  hidden = false;
  stop();
  const n = calls.length;
  await c.advance(60000);
  assert.equal(calls.length, n);
});
