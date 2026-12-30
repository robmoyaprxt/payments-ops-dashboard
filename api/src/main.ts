import pg from 'pg';
import { createApp } from './server.ts';

// PGHOST, PGUSER, PGPASSWORD and PGDATABASE come from the environment: the API role, which cannot write and is subject to
// row-level security (db/schema/000_roles.sql). Its role settings apply the 5 s statement timeout and work_mem.
const pool = new pg.Pool({ max: 24 });
const port = Number(process.env.PORT ?? 4000);
createApp(pool, undefined, { simulatorUrl: process.env.SIMULATOR_URL }).listen(port, '0.0.0.0', () =>
  console.log(JSON.stringify({ level: 'info', event: 'listening', port })),
);
for (const sig of ['SIGTERM', 'SIGINT'] as const)
  process.on(sig, () => {
    void pool.end().finally(() => process.exit(0));
  });
