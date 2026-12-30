import test from 'node:test';
import assert from 'node:assert/strict';
import { breakdownRows, figuresOf, sortRows } from './breakdown.ts';
import type { Breakdowns } from '../../contract/src/page.ts';

const bd = (over: Partial<Breakdowns>): Breakdowns => ({ vendor: {}, family: {}, messageClass: {}, ...over });
const hist = (ms: number, n: number): [number, number][] => [
  [Math.floor((Math.log(ms) / Math.log(30000)) * 60) + 1, n],
];

test('approval and failure rates use their own denominators (R-VIEW-04)', () => {
  const f = figuresOf({ approved: 80, declined: 10, system_error: 5, format_error: 1, timeout: 2, unmapped: 2 });
  assert.equal(f.volume, 100);
  assert.equal(f.approval, 80 / 90);
  assert.equal(f.failure, 8 / 100);
  assert.deepEqual(figuresOf(undefined), { volume: 0, approval: null, failure: null });
});

test('rows combine the last 5 minutes and the whole window, and a key present in only one still gets a row', () => {
  const rows = breakdownRows(
    'vendor',
    bd({ vendor: { v1: { approved: 9, declined: 1 } }, latency: { vendor: { v1: hist(100, 10) } } }),
    bd({ vendor: { v1: { approved: 900, declined: 100 }, v2: { approved: 50 } } }),
  );
  const v1 = rows.find((r) => r.key === 'v1')!,
    v2 = rows.find((r) => r.key === 'v2')!;
  assert.equal(v1.five.volume, 10);
  assert.equal(v1.day.volume, 1000);
  assert.equal(v2.five.volume, 0);
  assert.equal(v2.p95, null);
  assert.ok(v1.p95! > 80 && v1.p95! < 125, `p95 ${v1.p95}`);
});

test('sorting by p95 puts the slow vendor first, and rows without a value last whatever the direction', () => {
  const rows = breakdownRows(
    'vendor',
    bd({
      vendor: { v1: { approved: 10 }, v2: { approved: 10 }, v3: { approved: 10 }, v4: {} },
      latency: { vendor: { v1: hist(80, 10), v2: hist(120, 10), v3: hist(900, 10) } },
    }),
    bd({ vendor: {} }),
  );
  assert.deepEqual(
    sortRows(rows, 'p95', 'desc').map((r) => r.key),
    ['v3', 'v2', 'v1', 'v4'],
  );
  assert.deepEqual(
    sortRows(rows, 'p95', 'asc').map((r) => r.key),
    ['v1', 'v2', 'v3', 'v4'],
  );
  assert.deepEqual(
    sortRows(rows, 'label', 'desc').map((r) => r.key),
    ['v4', 'v3', 'v2', 'v1'],
  );
});

test('vendor rows are named "Vendor 1", and the key stays the internal id', () => {
  const rows = breakdownRows('vendor', bd({ vendor: { v1: { approved: 1 } } }), undefined);
  assert.equal(rows[0].label, 'Vendor 1');
  assert.equal(rows[0].key, 'v1');
  assert.equal(breakdownRows('family', bd({ family: { purchase: { approved: 1 } } }), undefined)[0].label, 'purchase');
});

test('the unroutable tenant is labelled, and tenant and family rows have no p95 unless the histograms say so', () => {
  const rows = breakdownRows('tenant', bd({ tenant: { '~none': { approved: 3 }, t01: { approved: 5 } } }), undefined);
  assert.equal(rows.find((r) => r.key === '~none')!.label, 'Unroutable (no tenant)');
  assert.ok(rows.every((r) => r.p95 === null));
  assert.equal(breakdownRows('family', bd({ family: { purchase: { approved: 1 } } }), undefined)[0].p95, null);
});
