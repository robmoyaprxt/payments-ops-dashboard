// One ingest batch, one database transaction (D-06, R-DATA-03, R-DATA-11): the events with the three rollups, the vendor
// heartbeats (forward only) and the health events. Only rows actually inserted count toward the rollups, so a replayed batch
// changes nothing.
import type pg from 'pg';
import type { HealthEvent, TxnEvent } from '../../contract/src/index.ts';
import { ROLLUP_UPSERT } from './rollup.ts';

export interface HealthRow {
  event: HealthEvent;
  partition: number;
}

const INSERT_EVENTS = `INSERT INTO txn_event (event_id, event_time, schema_version, tenant_id, vendor_id, instance_id, mti, message_class, family,
                                  outcome_code, outcome_class, amount_minor, currency, latency_ms)
  SELECT * FROM unnest($1::uuid[], $2::timestamptz[], $3::smallint[], $4::text[], $5::text[], $6::text[], $7::text[], $8::text[], $9::text[],
                       $10::text[], $11::text[], $12::bigint[], $13::text[], $14::int[])
  ON CONFLICT (event_id, event_time) DO NOTHING
  RETURNING event_time, tenant_id, vendor_id, message_class, family, outcome_class, latency_ms`;

export const EVENTS_WITH_ROLLUPS = `WITH ins AS (${INSERT_EVENTS}), ${ROLLUP_UPSERT.trimStart()}`;

// A heartbeat only moves the vendor's last heartbeat forward in time, so a replayed or late one never moves it back (R-VIEW-08).
const UPSERT_HEARTBEATS = `INSERT INTO vendor_link (vendor_id, last_heartbeat_at)
  SELECT * FROM unnest($1::text[], $2::timestamptz[])
  ON CONFLICT (vendor_id) DO UPDATE SET last_heartbeat_at = GREATEST(vendor_link.last_heartbeat_at, EXCLUDED.last_heartbeat_at)`;

const INSERT_HEALTH = `INSERT INTO instance_health (instance_id, kafka_partition, started_at, sent_at, captured_total, dropped_total)
  SELECT * FROM unnest($1::text[], $2::smallint[], $3::timestamptz[], $4::timestamptz[], $5::bigint[], $6::bigint[])
  ON CONFLICT DO NOTHING`;

export async function writeBatch(pool: pg.Pool, events: TxnEvent[], health: HealthRow[]): Promise<void> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    if (events.length) {
      await c.query(EVENTS_WITH_ROLLUPS, [
        events.map((e) => e.eventId),
        events.map((e) => e.eventTime),
        events.map((e) => e.schemaVersion),
        events.map((e) => e.tenantId),
        events.map((e) => e.vendorId),
        events.map((e) => e.instanceId),
        events.map((e) => e.mti),
        events.map((e) => e.messageClass),
        events.map((e) => e.family),
        events.map((e) => e.outcomeCode),
        events.map((e) => e.outcomeClass),
        events.map((e) => e.amountMinor),
        events.map((e) => e.currency),
        events.map((e) => e.latencyMs),
      ]);
      const beat = new Map<string, string>();
      for (const e of events)
        if (e.messageClass === 'network' && (beat.get(e.vendorId) ?? '') < e.eventTime)
          beat.set(e.vendorId, e.eventTime);
      if (beat.size) await c.query(UPSERT_HEARTBEATS, [[...beat.keys()], [...beat.values()]]);
    }
    if (health.length) {
      await c.query(INSERT_HEALTH, [
        health.map((h) => h.event.instanceId),
        health.map((h) => h.partition),
        health.map((h) => h.event.startedAt),
        health.map((h) => h.event.sentAt),
        health.map((h) => h.event.capturedTotal),
        health.map((h) => h.event.droppedTotal),
      ]);
    }
    await c.query('COMMIT');
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}
