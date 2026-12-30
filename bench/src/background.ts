import type pg from 'pg';
import { randomUUID } from 'node:crypto';

// Health events every 5 s from 2 instances to 6 partitions, and a vendor heartbeat, as the pipeline would send.
// Without them the data-age view (last 10 minutes) would be empty as soon as the seed is 10 minutes old.
// startedAt is the instances' start time from the seed (anchor - 30 h): the same instance runs keep sending. (Before the
// third review it was now() - 30 h on every tick, a new start time each time; the coverage rule now reads started_at.)
export function startHealthTicker(writer: pg.Pool, startedAt: string): () => void {
  const tick = async () => {
    try {
      await writer.query(`INSERT INTO instance_health (instance_id, kafka_partition, started_at, sent_at, captured_total, dropped_total)
        SELECT i, p, $1::timestamptz, date_trunc('second', now()), 1000000, 0
          FROM unnest(ARRAY['conn-1','conn-2']) i, generate_series(0, 5) p ON CONFLICT DO NOTHING`, [startedAt]);
      await writer.query(`UPDATE vendor_link SET last_heartbeat_at = GREATEST(last_heartbeat_at, now())`);
    } catch (e) { console.error('ticker:', (e as Error).message); }
  };
  void tick();
  const h = setInterval(tick, 5000);
  return () => clearInterval(h);
}

const TENANTS = Array.from({ length: 50 }, (_, i) => ({ id: `t${String(i + 1).padStart(2, '0')}`, w: i < 4 ? 15 : 2, v: `v${(i % 5) + 1}` }));
const pick = () => { let r = Math.random() * 152; for (const t of TENANTS) { r -= t.w; if (r < 0) return t; } return TENANTS[49]; };

// The rollup update the writer runs is the product's own (ingest/src/rollup.ts): the same statement, in the same transaction.
import { EVENTS_WITH_ROLLUPS } from '../../ingest/src/batch.ts';

export function startWriter(writer: pg.Pool, rowsPerSecond: number) {
  const lat: number[] = [];
  let inserted = 0, errors = 0, errSample = '';
  // One ingest batch. ageMs > 0 inserts late events (event time ageMs in the past), as after a Kafka outage.
  const batch = async (n: number, ageMs = 0) => {
    const ids: string[] = [], times: string[] = [], tn: string[] = [], vn: string[] = [], fam: string[] = [], lms: number[] = [];
    const now = Date.now() - ageMs;
    for (let i = 0; i < n; i++) {
      const t = pick();
      ids.push(randomUUID()); times.push(new Date(now - Math.random() * 1000).toISOString());
      tn.push(t.id); vn.push(t.v); fam.push(['purchase', 'withdrawal', 'transfer'][Math.floor(Math.random() * 3)]);
      lms.push(Math.max(1, Math.round(80 * Math.exp(0.55 * (Math.random() + Math.random() + Math.random() - 1.5) * 2))));
    }
    // The product's insert, with a plain approved financial request for every row (the event mix does not matter to the load).
    const n_ = ids.length, same = (v: unknown) => Array.from({ length: n_ }, () => v);
    await writer.query(EVENTS_WITH_ROLLUPS, [ids, times, same(1), tn, vn, same('conn-1'), same('0200'), same('financial'), fam, same('00'), same('approved'),
      same(4000), same('USD'), lms]);
    return n_;
  };
  let h: ReturnType<typeof setInterval> | undefined;
  const start = () => {
    h = setInterval(async () => {
      const t0 = performance.now();
      try { inserted += await batch(rowsPerSecond); lat.push(performance.now() - t0); } catch (e) { errors++; errSample = (e as Error).message; }
    }, 1000);
  };
  if (rowsPerSecond > 0) start();
  return { stop: () => clearInterval(h), batch, stats: () => ({ batches: lat.length, inserted, errors, errSample, lat }) };
}
