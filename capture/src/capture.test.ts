import test from 'node:test';
import assert from 'node:assert/strict';
import { Capture, type OutMessage } from './capture.ts';

const msg = (extra: Record<string, unknown> = {}) => ({
  tenantId: 't01',
  vendorId: 'v1',
  mti: '0200',
  family: 'purchase',
  outcomeCode: '00',
  amountMinor: 4000,
  currency: 'USD',
  latencyMs: 80,
  ...extra,
});
const collect = () => {
  const out: OutMessage[] = [];
  return {
    out,
    sink: async (m: OutMessage[]) => {
      out.push(...m);
    },
  };
};
const settle = () => new Promise((r) => setTimeout(r, 30));

test('only the allowlisted fields leave capture: a new source field and a card number field are not copied (R-DATA-01, R-DATA-02)', async () => {
  const { out, sink } = collect();
  const c = new Capture({ instanceId: 'conn-1', sink, tickMs: 5 });
  c.start();
  c.record(
    msg({
      pan: '4111111111111111',
      track2: '4111111111111111=2512',
      rawMessage: '0200...',
      newField: 'x',
      cardholder: 'A B',
    }),
  );
  await settle();
  c.stop();
  const events = out.map((m) => JSON.parse(m.value)).filter((e) => e.kind === 'txn');
  assert.equal(events.length, 1);
  assert.deepEqual(Object.keys(events[0]).sort(), [
    'amountMinor',
    'currency',
    'eventId',
    'eventTime',
    'family',
    'instanceId',
    'kind',
    'latencyMs',
    'messageClass',
    'mti',
    'outcomeClass',
    'outcomeCode',
    'schemaVersion',
    'tenantId',
    'vendorId',
  ]);
  assert.ok(!JSON.stringify(out).includes('4111'));
});

test('an event with a card number inside an allowlisted field is rejected before it reaches the sink (R-DATA-02)', async () => {
  const { out, sink } = collect();
  const c = new Capture({ instanceId: 'conn-1', sink, tickMs: 5 });
  c.start();
  c.record(msg({ family: '4111 1111 1111 1111' }));
  c.record(msg({ outcomeCode: '5500000000000004' }));
  c.record(msg());
  await settle();
  c.stop();
  assert.equal(out.filter((m) => JSON.parse(m.value).kind === 'txn').length, 1);
  assert.equal(c.stats().rejectedCard, 2);
  assert.ok(!out.some((m) => m.value.includes('4111') || m.value.includes('5500')));
});

test('keys follow D-02: tenant, else vendor; the outcome class and message class are derived', async () => {
  const { out, sink } = collect();
  const c = new Capture({ instanceId: 'conn-1', sink, tickMs: 5 });
  c.start();
  c.record(msg());
  c.record(msg({ tenantId: null, mti: '0800', outcomeCode: '00' }));
  c.record(msg({ outcomeCode: '99' }));
  await settle();
  c.stop();
  const events = out.filter((m) => !m.value.includes('"health"'));
  assert.deepEqual(
    events.map((m) => m.key),
    ['t01', 'v1', 't01'],
  );
  assert.deepEqual(
    events.map((m) => JSON.parse(m.value).messageClass),
    ['financial', 'network', 'financial'],
  );
  assert.equal(JSON.parse(events[2].value).outcomeClass, 'unmapped');
});

test('when the buffer is full the new event is dropped and counted, and the sink stuck does not block record() (R-AUTH-03)', async () => {
  let release!: () => void;
  const stuck = new Promise<void>((r) => {
    release = r;
  });
  const c = new Capture({ instanceId: 'conn-1', sink: () => stuck, bufferSize: 50, batchSize: 10, tickMs: 5 });
  c.start();
  for (let i = 0; i < 200; i++) c.record(msg()); // the first batch is taken and stuck in the sink; the rest fill the buffer
  await settle();
  const s = c.stats();
  assert.equal(s.captured + s.dropped, 200);
  assert.ok(s.dropped >= 100, `dropped ${s.dropped}`);
  assert.ok(s.buffered <= 50);
  release();
  c.stop();
});

test('the newest health event is kept while the buffer is full and goes out after the sink recovers (R-OPS-11)', async () => {
  let up = false;
  const out: OutMessage[] = [];
  const c = new Capture({
    instanceId: 'conn-1',
    bufferSize: 20,
    batchSize: 5,
    tickMs: 5,
    healthEveryMs: 20,
    sink: async (m) => {
      if (!up)
        await new Promise((r) => setTimeout(r, 60)).then(() => {
          throw new Error('down');
        });
      out.push(...m);
    },
  });
  c.start();
  for (let i = 0; i < 100; i++) c.record(msg());
  await new Promise((r) => setTimeout(r, 200));
  up = true;
  await new Promise((r) => setTimeout(r, 200));
  c.stop();
  const health = out.map((m) => JSON.parse(m.value)).filter((e) => e.kind === 'health');
  assert.ok(health.length >= 1);
  assert.ok(health[health.length - 1].droppedTotal >= 60, `droppedTotal ${health[health.length - 1].droppedTotal}`);
});

test('with the switch off nothing is captured (the baseline run)', async () => {
  const { out, sink } = collect();
  const c = new Capture({ instanceId: 'conn-1', sink, tickMs: 5, enabled: false });
  c.start();
  c.record(msg());
  await settle();
  c.stop();
  assert.equal(c.stats().captured, 0);
  assert.equal(out.filter((m) => m.value.includes('"txn"')).length, 0);
});

test('a numeric field outside its limits is rejected and counted: a card number sent as a number never leaves capture (R-DATA-02)', async () => {
  const { out, sink } = collect();
  const c = new Capture({ instanceId: 'conn-1', sink, tickMs: 5 });
  c.start();
  const bad: Record<string, unknown>[] = [
    { amountMinor: 4111111111111111 },
    { amountMinor: 1_000_000_000_000 },
    { amountMinor: -1 },
    { amountMinor: 10.5 },
    { amountMinor: NaN },
    { amountMinor: '4111111111111111' },
    { latencyMs: 4111111111111111 },
    { latencyMs: 600_001 },
    { latencyMs: -1 },
    { latencyMs: Infinity },
    { latencyMs: '80' },
  ];
  for (const b of bad) c.record(msg(b));
  c.record(msg({ amountMinor: 0, latencyMs: 0 }));
  c.record(msg({ amountMinor: 999_999_999_999, latencyMs: 600_000 }));
  c.record(msg({ amountMinor: null, latencyMs: null }));
  await settle();
  c.stop();
  const events = out.map((m) => JSON.parse(m.value)).filter((e) => e.kind === 'txn');
  assert.deepEqual(
    events.map((e) => [e.amountMinor, e.latencyMs]),
    [
      [0, 0],
      [999_999_999_999, 600_000],
      [null, null],
    ],
  );
  assert.equal(c.stats().rejectedNumber, bad.length);
  assert.ok(!JSON.stringify(out).includes('4111'));
});

test('latencyMs leaves capture as a whole number, because the column is an integer; null stays null', async () => {
  const { out, sink } = collect();
  const c = new Capture({ instanceId: 'conn-1', sink, tickMs: 5 });
  c.start();
  for (const latencyMs of [85.4, 85.5, 0.2, 599_999.9, null]) c.record(msg({ latencyMs }));
  await settle();
  c.stop();
  const sent = out.map((m) => JSON.parse(m.value)).filter((e) => e.kind === 'txn');
  assert.deepEqual(
    sent.map((e) => e.latencyMs),
    [85, 86, 0, 600_000, null],
  );
});
