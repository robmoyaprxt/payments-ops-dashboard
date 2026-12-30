import test from 'node:test';
import assert from 'node:assert/strict';
import {
  messageClassOf,
  classifyOutcome,
  containsCardNumber,
  parseWireEvent,
  partitionKey,
  SCHEMA_VERSION,
} from './index.ts';

test('each MTI maps to its message class (R-DATA-10)', () => {
  const expected: Record<string, string> = {
    '0100': 'authorization',
    '0200': 'financial',
    '0120': 'advice',
    '0220': 'advice',
    '0400': 'reversal',
    '0420': 'reversal',
    '0800': 'network',
  };
  for (const [mti, cls] of Object.entries(expected)) assert.equal(messageClassOf(mti), cls, mti);
  assert.equal(messageClassOf('9999'), null);
});

test('outcome codes map by configuration; an unknown code becomes unmapped (R-DATA-08)', () => {
  assert.equal(classifyOutcome('v1', '00'), 'approved');
  assert.equal(classifyOutcome('v1', '51'), 'declined');
  assert.equal(classifyOutcome('v3', '96'), 'system_error');
  assert.equal(classifyOutcome('v3', '30'), 'format_error');
  assert.equal(classifyOutcome('v3', 'NR'), 'timeout');
  assert.equal(classifyOutcome('v3', '99'), 'unmapped');
  // a vendor table overrides the default for that vendor only
  const table = { default: { '51': 'declined' }, vendors: { v9: { '51': 'system_error' } } };
  assert.equal(classifyOutcome('v9', '51', table), 'system_error');
  assert.equal(classifyOutcome('v1', '51', table), 'declined');
});

test('card numbers are found, with and without separators; other numbers are not (R-DATA-02)', () => {
  assert.equal(containsCardNumber('4111111111111111'), true);
  assert.equal(containsCardNumber('4111 1111 1111 1111'), true);
  assert.equal(containsCardNumber('x 5500-0000-0000-0004 y'), true);
  assert.equal(containsCardNumber('4111111111111112'), false); // fails the Luhn check
  assert.equal(containsCardNumber('purchase'), false);
  assert.equal(containsCardNumber('1234567890'), false); // too short
});

test('ingest rejects malformed messages and newer schema versions, and ignores added optional fields (R-DATA-07)', () => {
  const ok = {
    kind: 'txn',
    schemaVersion: SCHEMA_VERSION,
    eventId: '3f2504e0-4f89-41d3-9a0c-0305e82c3301',
    eventTime: '2026-12-29T19:00:00.000Z',
    tenantId: 't01',
    vendorId: 'v1',
    instanceId: 'conn-1',
    mti: '0200',
    messageClass: 'financial',
    family: 'purchase',
    outcomeCode: '00',
    outcomeClass: 'approved',
    amountMinor: 4000,
    currency: 'USD',
    latencyMs: 80,
  };
  assert.equal(parseWireEvent(JSON.stringify(ok))?.kind, 'txn');
  assert.equal(parseWireEvent(JSON.stringify({ ...ok, addedLater: 'x' }))?.kind, 'txn');
  assert.equal(parseWireEvent(JSON.stringify({ ...ok, schemaVersion: SCHEMA_VERSION + 1 })), null);
  assert.equal(parseWireEvent(JSON.stringify({ ...ok, eventId: undefined })), null);
  assert.equal(parseWireEvent(JSON.stringify({ ...ok, eventId: 'e1' })), null); // not a uuid: the database column would reject the batch
  // the database has CHECK constraints on these two, so a bad value would fail a whole batch: refused at parse time instead
  assert.equal(parseWireEvent(JSON.stringify({ ...ok, messageClass: 'refund' })), null);
  assert.equal(parseWireEvent(JSON.stringify({ ...ok, outcomeClass: 'maybe' })), null);
  assert.equal(parseWireEvent('not json'), null);
  // the numeric fields have the same limits as in capture
  for (const good of [
    { amountMinor: null, latencyMs: null },
    { amountMinor: 999_999_999_999, latencyMs: 600_000 },
  ])
    assert.equal(parseWireEvent(JSON.stringify({ ...ok, ...good }))?.kind, 'txn', JSON.stringify(good));
  for (const bad of [
    { amountMinor: 4111111111111111 },
    { amountMinor: -1 },
    { amountMinor: 1.5 },
    { latencyMs: 600_001 },
    { latencyMs: -1 },
  ])
    assert.equal(parseWireEvent(JSON.stringify({ ...ok, ...bad })), null, JSON.stringify(bad));
});

test('the partition key is the tenant, else the vendor, and the instance for health events (D-02)', () => {
  const base = {
    kind: 'txn',
    schemaVersion: 1,
    eventId: 'e',
    eventTime: 't',
    vendorId: 'v2',
    instanceId: 'c',
    mti: '0200',
    messageClass: 'financial',
    family: null,
    outcomeCode: '00',
    outcomeClass: 'approved',
    amountMinor: null,
    currency: null,
    latencyMs: null,
  } as const;
  assert.equal(partitionKey({ ...base, tenantId: 't07' }), 't07');
  assert.equal(partitionKey({ ...base, tenantId: null }), 'v2');
  assert.equal(
    partitionKey({
      kind: 'health',
      schemaVersion: 1,
      instanceId: 'conn-1',
      startedAt: 'a',
      sentAt: 'b',
      capturedTotal: 0,
      droppedTotal: 0,
    }),
    'conn-1',
  );
});
