import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import type { TxnEvent } from '../../contract/src/index.ts';
import { classifyDbError } from './errors.ts';
import { Fatal, writeResilient } from './write.ts';
import { writeBatch } from './batch.ts';

const dbError = (code: string | undefined, message = 'x') => Object.assign(new Error(message), { code });
const ev = (id = randomUUID(), over: Partial<TxnEvent> = {}): TxnEvent => ({
  kind: 'txn',
  schemaVersion: 1,
  eventId: id,
  eventTime: new Date().toISOString(),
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
  ...over,
});

test('database errors are told apart: availability, bad data, no partition, anything else', () => {
  for (const code of [
    '08006',
    '08001',
    '53300',
    '53100',
    '57P01',
    '57P03',
    '40001',
    '40P01',
    '55P03',
    '25006',
    '57014',
  ])
    assert.equal(classifyDbError(dbError(code)), 'transient', code);
  for (const m of [
    'Connection terminated unexpectedly',
    'timeout exceeded when trying to connect',
    'the database system is starting up',
  ])
    assert.equal(classifyDbError(dbError(undefined, m)), 'transient', m);
  assert.equal(
    classifyDbError(Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' })),
    'transient',
  );
  for (const code of ['22003', '22021', '22P02', '22001', '23502', '23505', '23514'])
    assert.equal(classifyDbError(dbError(code, 'new row violates check constraint')), 'bad_data', code);
  assert.equal(classifyDbError(dbError('23514', 'no partition of relation "txn_event" found for row')), 'no_partition');
  for (const code of ['42P01', '42501', '42601', 'XX000', undefined])
    assert.equal(classifyDbError(dbError(code, 'relation does not exist')), 'unclassified', String(code));
});

test('an unavailable database is retried until it comes back, and nothing is skipped', async () => {
  let calls = 0,
    retries = 0;
  const r = await writeResilient(
    async () => {
      if (++calls < 4) throw dbError('08006');
    },
    [ev(), ev()],
    [],
    { retryDelayMs: 1, onRetry: () => retries++ },
  );
  assert.deepEqual(r.skipped, []);
  assert.equal(calls, 4);
  assert.equal(retries, 3);
});

test('bad data: the batch fails, then each event is tried alone; the good ones go in and the bad one is skipped and counted', async () => {
  const good = [ev(), ev(), ev()],
    bad = ev('11111111-1111-4111-8111-111111111111');
  const written: string[][] = [];
  const write = async (events: TxnEvent[]) => {
    if (events.some((e) => e.eventId === bad.eventId)) throw dbError('22021');
    written.push(events.map((e) => e.eventId));
  };
  const r = await writeResilient(write, [good[0], bad, good[1], good[2]], []);
  assert.deepEqual(r.skipped, [{ id: bad.eventId, code: '22021' }]);
  assert.deepEqual(
    written,
    good.map((g) => [g.eventId]),
  ); // one by one, in order, the batch itself never succeeded
});

test('during the one-by-one pass an unavailable database is still retried, and a missing partition still stops the consumer', async () => {
  const bad = ev(),
    later = ev();
  let calls = 0,
    flaky = true;
  const write = async (events: TxnEvent[]) => {
    calls++;
    if (events.length > 1) throw dbError('22003');
    if (events[0] === bad) throw dbError('22003');
    if (flaky) {
      flaky = false;
      throw dbError('08006');
    }
  };
  const r = await writeResilient(write, [bad, later], [], { retryDelayMs: 1 });
  assert.equal(r.skipped.length, 1);
  assert.equal(calls, 4); // batch, bad, later (fails once), later again
  await assert.rejects(
    writeResilient(
      async () => {
        throw dbError('23514', 'no partition of relation "txn_event" found for row');
      },
      [ev()],
      [],
    ),
    (e: unknown) => e instanceof Fatal && e.reason === 'no_partition',
  );
});

test('an error that is neither bad data nor an availability problem stops the consumer; it is not retried and nothing is skipped', async () => {
  let calls = 0;
  await assert.rejects(
    writeResilient(
      async () => {
        calls++;
        throw dbError('42P01', 'relation "txn_event" does not exist');
      },
      [ev(), ev()],
      [],
    ),
    (e: unknown) => e instanceof Fatal && e.reason === 'unclassified',
  );
  assert.equal(calls, 1);
});

// The real database (the scratch database, never the demo data): a batch with two poisoned events among good ones.
const skip = !process.env.SCRATCH_DB || !process.env.WRITER_PW;
test(
  'against PostgreSQL: poisoned events are skipped, the others are written once, and the rollups follow the events',
  { skip },
  async () => {
    const pool = new pg.Pool({
      host: '127.0.0.1',
      port: 55433,
      database: process.env.SCRATCH_DB,
      user: 'ops_writer',
      password: process.env.WRITER_PW,
      max: 4,
    });
    const vendor = `vt${Date.now() % 100000}`;
    const good = Array.from({ length: 6 }, () => ev(randomUUID(), { vendorId: vendor }));
    const nul = ev(randomUUID(), { vendorId: vendor, tenantId: 't01\u0000' }); // 22021: a NUL byte is not valid text
    const huge = ev(randomUUID(), { vendorId: vendor, amountMinor: 1e30 }); // 22P02: not valid input for a bigint
    try {
      const r = await writeResilient(
        (e, h) => writeBatch(pool, e, h),
        [good[0], nul, good[1], good[2], huge, good[3], good[4], good[5]],
        [],
        { retryDelayMs: 10 },
      );
      assert.deepEqual(r.skipped.map((s) => s.code).sort(), ['22021', '22P02']);
      const c = async (sql: string) => Number((await pool.query(sql, [vendor])).rows[0].n);
      assert.equal(await c('SELECT count(*) n FROM txn_event WHERE vendor_id = $1'), 6);
      assert.equal(await c('SELECT coalesce(sum(n), 0) n FROM txn_rollup_1m WHERE vendor_id = $1'), 6);
      assert.equal(await c('SELECT coalesce(sum(n), 0) n FROM txn_rollup_lat_1m WHERE vendor_id = $1'), 6);
      assert.equal(await c('SELECT coalesce(sum(n), 0) n FROM txn_rollup_fam_1m WHERE vendor_id = $1'), 6);
      // the same events again (a replay) change nothing
      await writeResilient((e, h) => writeBatch(pool, e, h), good, [], { retryDelayMs: 10 });
      assert.equal(await c('SELECT coalesce(sum(n), 0) n FROM txn_rollup_1m WHERE vendor_id = $1'), 6);
    } finally {
      await pool.end();
    }
  },
);
