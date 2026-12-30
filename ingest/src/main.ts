// The ingest service (R-ARCH-01): reads the topic in batches of about 1 s and writes each batch in one transaction.
// Offsets are marked as processed only after the database commit, so a crash replays a batch and the unique key and the
// rollup rule make the replay harmless (R-DATA-03, R-OPS-03).
import pg from 'pg';
import { KafkaJS } from '@confluentinc/kafka-javascript';
import { parseWireEvent, type TxnEvent } from '../../contract/src/index.ts';
import { writeBatch, type HealthRow } from './batch.ts';
import { Fatal, writeResilient } from './write.ts';
import { runUpkeep } from './upkeep.ts';

const brokers = process.env.KAFKA_BROKERS ?? 'localhost:59092';
const topic = 'txn-metrics';
const DAY_MS = 24 * 3600e3,
  FUTURE_MS = 5 * 60e3; // D-04: older than 24 h, or more than 5 minutes ahead, is outside the view

const pool = new pg.Pool({ max: 4 }); // PGHOST, PGUSER, PGPASSWORD, PGDATABASE from the environment: the ingest role
const stats = { batches: 0, events: 0, health: 0, invalid: 0, outsideWindow: 0, skippedBadData: 0, dbRetries: 0 };
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

async function upkeep(): Promise<void> {
  try {
    const r = await runUpkeep(pool);
    console.log(
      `[ingest] upkeep ${r === 'skipped' ? 'skipped (another replica holds the lock)' : `created ${r.created}, dropped ${r.dropped} partitions`}`,
    );
  } catch (e) {
    console.error(`[ingest] upkeep failed, will retry in 10 minutes: ${(e as Error).message}`);
  }
}
await upkeep();
setInterval(() => void upkeep(), 10 * 60e3);

const kafka = new KafkaJS.Kafka({
  kafkaJS: { brokers: [brokers], clientId: 'ops-ingest', logLevel: KafkaJS.logLevel.ERROR },
});
const consumer = kafka.consumer({
  kafkaJS: { groupId: 'ops-ingest', fromBeginning: true, autoCommit: true, autoCommitInterval: 1000 },
  'fetch.wait.max.ms': 1000,
  'fetch.min.bytes': 100000, // a fetch returns after about 1 s, or sooner with a backlog
  'js.consumer.max.batch.size': -1,
});
await consumer.connect();
await consumer.subscribe({ topic });

await consumer.run({
  eachBatchAutoResolve: true, // offsets are marked processed only when this handler returns, that is after the commit
  eachBatch: async ({ batch, heartbeat }) => {
    const events: TxnEvent[] = [],
      health: HealthRow[] = [];
    const now = Date.now();
    for (const m of batch.messages) {
      const e = m.value ? parseWireEvent(m.value) : null;
      if (!e) {
        stats.invalid++;
        continue;
      }
      if (e.kind === 'health') {
        health.push({ event: e, partition: batch.partition });
        continue;
      }
      const t = Date.parse(e.eventTime);
      if (t < now - DAY_MS || t > now + FUTURE_MS) {
        stats.outsideWindow++;
        continue;
      }
      events.push(e);
    }
    try {
      const { skipped } = await writeResilient((e, h) => writeBatch(pool, e, h), events, health, {
        onRetry: (e) => {
          stats.dbRetries++;
          console.error(`[ingest] database not available, retrying the batch: ${(e as Error).message}`);
          void heartbeat();
        },
      });
      stats.skippedBadData += skipped.length;
      // Ids and SQLSTATE codes only: no payloads in the logs (R-OPS-06).
      for (const k of skipped.slice(0, 20))
        console.error(`[ingest] skipped an event the database refused: ${k.id} (SQLSTATE ${k.code})`);
    } catch (e) {
      if (!(e instanceof Fatal)) throw e;
      // No partition for an event inside the window, or an error that is neither bad data nor an availability problem: stop without
      // committing offsets and alert. Kafka keeps the events (D-04).
      console.error(`[ingest] ALERT: stopping without committing offsets. ${e.message}`);
      process.exit(1);
    }
    stats.batches++;
    stats.events += events.length;
    stats.health += health.length;
  },
});

setInterval(() => {
  console.log(`[ingest] ${JSON.stringify(stats)}`);
}, 10000);
for (const sig of ['SIGTERM', 'SIGINT'] as const)
  process.on(sig, () => {
    void consumer.disconnect().finally(() => process.exit(0));
  });
