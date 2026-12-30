import test from 'node:test';
import assert from 'node:assert/strict';
import type pg from 'pg';
import { createShare } from './share.ts';
import { runPage } from './queries.ts';

const deferred = <T>() => {
  let resolve!: (v: T) => void, reject!: (e: Error) => void;
  const promise = new Promise<T>((a, b) => ((resolve = a), (reject = b)));
  return { promise, resolve, reject };
};

test('calls for the same key share one running query; another key runs its own', async () => {
  const share = createShare<number>(2000, () => 0);
  const d = deferred<number>();
  let runs = 0;
  const run = () => (runs++, d.promise);
  const a = share('w1', run),
    b = share('w1', run);
  assert.equal(runs, 1);
  void share('w2', run);
  assert.equal(runs, 2);
  d.resolve(7);
  assert.deepEqual(await Promise.all([a, b]), [7, 7]);
});

test('the result is kept for 2 s after the query finishes, not after it started', async () => {
  let time = 0,
    runs = 0;
  const share = createShare<number>(2000, () => time);
  const d = deferred<number>();
  const first = share('w', () => (runs++, d.promise));
  time = 5000; // still running: shared however long it takes
  void share('w', async () => ++runs);
  assert.equal(runs, 1);
  d.resolve(1);
  await first;
  time = 6999;
  assert.equal(await share('w', async () => ++runs), 1);
  time = 7000;
  assert.equal(await share('w', async () => ++runs), 2);
});

test('an error reaches everyone waiting and is never kept', async () => {
  const share = createShare<number>(2000, () => 0);
  const d = deferred<number>();
  const a = share('w', () => d.promise),
    b = share('w', () => d.promise);
  d.reject(new Error('statement timeout'));
  await assert.rejects(a, /statement timeout/);
  await assert.rejects(b, /statement timeout/);
  assert.equal(await share('w', async () => 3), 3);
});

test('pages of different viewers share the coverage query only: every query with tenant data runs for each viewer', async () => {
  const seen: string[] = [];
  const pool = {
    connect: async () => ({
      query: async (text: string) => {
        seen.push(text);
        return { rows: text.includes('v_data_age') ? [{ newest: null, server_now: new Date() }] : [] };
      },
      release: () => {},
    }),
  } as unknown as pg.Pool;
  const win: [string, string] = ['2026-12-29T00:00:00.000Z', '2026-12-30T00:00:00.000Z'];
  const pages = await Promise.all([
    runPage(pool, { name: 'a', scope: 'tenant', tenant: 't01' }, { win }),
    runPage(pool, { name: 'b', scope: 'tenant', tenant: 't02' }, { win }),
    runPage(pool, { name: 'c', scope: 'platform' }, { win }),
  ]);
  assert.deepEqual(
    pages.map((p) => p.error),
    [undefined, undefined, undefined],
  );
  const ran = (part: string) => seen.filter((s) => s.includes(part)).length;
  assert.equal(ran('minute_coverage'), 1);
  for (const part of ['vendor_link', 'v_data_age', 'LIMIT 100']) assert.equal(ran(part), 3, part);
});
