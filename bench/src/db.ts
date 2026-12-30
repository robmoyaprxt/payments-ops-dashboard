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

// View and scoped() moved to the query API (api/src/scope.ts); the benchmark uses the same per-request scope.
export { scoped, type View } from '../../api/src/scope.ts';
