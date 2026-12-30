import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const dir = fileURLToPath(new URL('..', import.meta.url));
// By default the checks run against the benchmark database (bench/.env, port 55432). BENCH_ENV_FILE and BENCH_DB_PORT point
// them at another database with the same roles, such as the product stack (../.env, port 55433).
const envFile = process.env.BENCH_ENV_FILE ?? dir + '.env';
const dbPort = Number(process.env.BENCH_DB_PORT ?? 55432);
const env: Record<string, string> = Object.fromEntries(
  readFileSync(envFile, 'utf8').split('\n').filter((l) => l.includes('=')).map((l) => l.split('=') as [string, string]),
);

export type Role = 'api' | 'writer' | 'admin';

// The measurements always run as ops_api (never a superuser), so row-level security is active.
export function makePool(role: Role, max: number): pg.Pool {
  const user = role === 'admin' ? 'postgres' : `ops_${role}`;
  const password = role === 'admin' ? env.PG_ADMIN_PW : role === 'api' ? env.API_PW : env.WRITER_PW;
  return new pg.Pool({ host: '127.0.0.1', port: dbPort, database: 'ops', user, password, max });
}

export interface View {
  name: string;
  scope: 'platform' | 'tenant';
  tenant?: string; // tenant scope: the session's tenant. platform scope: an optional tenant filter
  vendor?: string;
  family?: string;
  minLatency?: number;
  outcomeClass?: string;
}

// One request, as the API does it: a read-only transaction, the scope set for this transaction only
// (set_config(..., true) is SET LOCAL), the work, then commit. Round trips are part of the measurement.
export async function scoped<T>(
  pool: pg.Pool,
  view: View | null,
  fn: (c: pg.PoolClient) => Promise<T>,
): Promise<T> {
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
    try { await c.query('ROLLBACK'); } catch { /* connection may be gone */ }
    throw e;
  } finally {
    c.release();
  }
}
