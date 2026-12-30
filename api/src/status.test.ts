import test from 'node:test';
import assert from 'node:assert/strict';
import { deriveStatus, vendorState, HEALTH_STALE_MS } from './status.ts';

const NOW = new Date('2026-12-29T20:00:00.000Z');
const ago = (s: number) => new Date(NOW.getTime() - s * 1000);
const vendors = (heartbeatAgeS: number) => [
  { vendor_id: 'v1', last_heartbeat_at: ago(heartbeatAgeS), heartbeat_interval_s: 60 },
];
const status = (heartbeatAgeS: number, healthAgeS: number | null, platform = true) =>
  deriveStatus(
    {
      vendors: vendors(heartbeatAgeS),
      dataAge: { newest: healthAgeS === null ? null : ago(healthAgeS), server_now: NOW },
    },
    platform,
  );

test('heartbeats stopped for 3 intervals while health events keep arriving: disconnected (R-VIEW-08)', () => {
  assert.equal(status(200, 3).vendors[0].state, 'disconnected');
  assert.equal(status(181, 5).vendors[0].state, 'disconnected');
});

test('the same silence with the health events missing too: unknown, not disconnected (R-VIEW-08)', () => {
  assert.equal(status(200, 60).vendors[0].state, 'unknown');
  assert.equal(status(200, null).vendors[0].state, 'unknown');
  assert.equal(status(5, 60).vendors[0].state, 'unknown'); // Kafka stopped: even a recent heartbeat cannot be trusted
});

test('fresh heartbeats with fresh health events: connected; the 3-interval boundary is inclusive', () => {
  assert.equal(status(10, 3).vendors[0].state, 'connected');
  assert.equal(status(180, 3).vendors[0].state, 'connected');
  assert.equal(vendorState(180_001, 60, true), 'disconnected');
  assert.equal(status(10, HEALTH_STALE_MS / 1000).vendors[0].state, 'connected');
  assert.equal(status(10, HEALTH_STALE_MS / 1000 + 1).vendors[0].state, 'unknown');
});

test('data age grows with the newest health event (R-VIEW-06)', () => {
  assert.equal(status(10, 7).dataAgeMs, 7000);
  assert.equal(status(10, null).dataAgeMs, null);
});

test('a tenant never gets heartbeat times or instance details (R-VIEW-10)', () => {
  const t = deriveStatus(
    {
      vendors: vendors(10),
      dataAge: { newest: ago(2), server_now: NOW },
      instances: [{ instance_id: 'conn-1', kafka_partition: 3, sent_at: ago(2), captured_total: 5, dropped_total: 1 }],
    },
    false,
  );
  assert.equal('lastHeartbeatAt' in t.vendors[0], false);
  assert.equal(t.instances, undefined);
  const p = deriveStatus(
    {
      vendors: vendors(10),
      dataAge: { newest: ago(2), server_now: NOW },
      instances: [
        { instance_id: 'conn-1', kafka_partition: 3, sent_at: ago(2), captured_total: '5', dropped_total: '1' },
      ],
    },
    true,
  );
  assert.equal(p.instances?.[0].droppedTotal, 1);
  assert.ok(p.vendors[0].lastHeartbeatAt);
});

test('vendors are sorted by name', () => {
  const rows = ['v3', 'v1', 'v5', 'v2', 'v4'].map((v) => ({
    vendor_id: v,
    last_heartbeat_at: ago(10),
    heartbeat_interval_s: 60,
  }));
  const s = deriveStatus({ vendors: rows, dataAge: { newest: ago(2), server_now: NOW } }, true);
  assert.deepEqual(
    s.vendors.map((v) => v.vendorId),
    ['v1', 'v2', 'v3', 'v4', 'v5'],
  );
});
