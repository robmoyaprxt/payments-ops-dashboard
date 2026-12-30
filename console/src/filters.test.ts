import test from 'node:test';
import assert from 'node:assert/strict';
import { chips, parseFilters, toSearch, NO_FILTERS } from './filters.ts';

test('filters round-trip through the URL', () => {
  const f = parseFilters(
    '?tenant=t03&vendor=v2&mti=0200&family=transfer&outcomeClass=declined&outcomeCode=51&minLatency=300&range=6h',
    true,
  );
  assert.deepEqual(f, {
    tenant: 't03',
    vendor: 'v2',
    mti: '0200',
    family: 'transfer',
    outcomeClass: 'declined',
    outcomeCode: '51',
    minLatency: 300,
    range: '6h',
  });
  assert.deepEqual(parseFilters(toSearch(f), true), f);
  assert.equal(toSearch(NO_FILTERS), '');
});

test('the address bar is input: anything the page does not offer is dropped, and a tenant user cannot filter on a tenant', () => {
  const f = parseFilters(
    '?tenant=t03&vendor=v9&mti=1234&family=x&outcomeClass=bad&outcomeCode=ZZ&minLatency=7&range=7d&from=nope&to=nope',
    false,
  );
  assert.deepEqual(f, {
    tenant: undefined,
    vendor: undefined,
    mti: undefined,
    family: undefined,
    outcomeClass: undefined,
    outcomeCode: undefined,
    minLatency: undefined,
    range: '24h',
  });
  assert.equal(toSearch(f), '');
});

test('the list-only time window is kept in the URL but not sent with the page queries', () => {
  const f = parseFilters('?outcomeClass=declined&from=2026-12-29T20:10:00Z&to=2026-12-29T20:11:00Z', true);
  assert.equal(f.from, '2026-12-29T20:10:00.000Z');
  assert.ok(toSearch(f).includes('from=') && toSearch(f).includes('to='));
  assert.equal(toSearch(f, true), 'outcomeClass=declined');
  assert.equal(parseFilters('?from=2026-12-29T20:10:00Z', true).from, undefined); // both or neither
});

test('every active filter is a chip, and removing it clears only that filter', () => {
  const f = parseFilters(
    '?vendor=v2&outcomeClass=timeout&minLatency=500&range=1h&from=2026-12-29T20:10:00Z&to=2026-12-29T20:11:00Z',
    true,
  );
  const cs = chips(f);
  assert.deepEqual(
    cs.map((c) => c.id),
    ['vendor', 'outcomeClass', 'minLatency', 'range', 'window'],
  );
  const without = { ...f, ...cs[1].remove };
  assert.equal(without.outcomeClass, undefined);
  assert.equal(without.vendor, 'v2');
  assert.equal(without.minLatency, 500);
  assert.equal({ ...f, ...cs[3].remove }.range, '24h');
  assert.deepEqual(chips(NO_FILTERS), []);
});
