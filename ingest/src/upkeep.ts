// Partition upkeep (D-04): every 10 minutes, one replica at a time (an advisory lock), as the ingest role, through the guarded
// functions of db/schema/003_partitions.sql. It makes partitions 6 hours ahead and drops those older than 24 hours.
import type pg from 'pg';

export const PARTITIONED_TABLES = [
  'txn_event',
  'instance_health',
  'txn_rollup_1m',
  'txn_rollup_lat_1m',
  'txn_rollup_fam_1m',
];
const LOCK_KEY = 7240001;

export async function runUpkeep(pool: pg.Pool): Promise<{ created: number; dropped: number } | 'skipped'> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    if (!(await c.query('SELECT pg_try_advisory_xact_lock($1) AS got', [LOCK_KEY])).rows[0].got) {
      await c.query('ROLLBACK');
      return 'skipped';
    }
    let created = 0,
      dropped = 0;
    for (const t of PARTITIONED_TABLES) {
      created += (
        await c.query(
          `SELECT ensure_hourly_partitions($1::regclass, now() - interval '1 hour', now() + interval '6 hours') AS n`,
          [t],
        )
      ).rows[0].n;
      dropped += (
        await c.query(`SELECT drop_hourly_partitions_before($1::regclass, now() - interval '24 hours') AS n`, [t])
      ).rows[0].n;
    }
    await c.query('COMMIT');
    return { created, dropped };
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}
