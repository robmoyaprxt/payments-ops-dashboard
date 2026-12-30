import type pg from 'pg';

export interface View {
  name: string;
  scope: 'platform' | 'tenant';
  tenant?: string; // tenant scope: the session's tenant. platform scope: an optional tenant filter
  vendor?: string;
  family?: string;
  minLatency?: number;
  outcomeClass?: string;
  mti?: string; // message type
  outcomeCode?: string; // the vendor's response code
}

// One request, as the API does it: a read-only transaction, the scope set for this transaction only
// (set_config(..., true) is SET LOCAL), the work, then commit. Round trips are part of the measurement.
export async function scoped<T>(pool: pg.Pool, view: View | null, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN READ ONLY');
    if (view) {
      await c.query("SELECT set_config('app.scope', $1, true), set_config('app.tenant_id', $2, true)", [
        view.scope,
        view.scope === 'tenant' ? (view.tenant ?? '') : '',
      ]);
    }
    const r = await fn(c);
    await c.query('COMMIT');
    return r;
  } catch (e) {
    try {
      await c.query('ROLLBACK');
    } catch {
      /* connection may be gone */
    }
    throw e;
  } finally {
    c.release();
  }
}
