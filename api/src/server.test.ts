// Task 4 checks against the running product database (R-SEC-01, R-SEC-02, R-SEC-03, R-DATA-06, R-VIEW-10). Needs the stack
// from ./start.sh and the .env it wrote (npm test reads it). Skipped when the passwords are not in the environment.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type http from 'node:http';
import pg from 'pg';
import { createApp } from './server.ts';
import type { PageResponse } from '../../contract/src/page.ts';

const skip = !process.env.API_PW || !process.env.PG_ADMIN_PW;
const conn = (user: string, password: string) => new pg.Pool({ host: '127.0.0.1', port: Number(process.env.APP_DB_PORT ?? 55433), database: 'ops', user, password, max: 8 });
let apiPool: pg.Pool, admin: pg.Pool, server: http.Server, base: string;
const logs: Record<string, unknown>[] = [];

before(async () => {
  if (skip) return;
  apiPool = conn('ops_api', process.env.API_PW!); admin = conn('postgres', process.env.PG_ADMIN_PW!);
  server = createApp(apiPool, (e) => logs.push(e));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(async () => { if (skip) return; server.close(); await apiPool.end(); await admin.end(); });

const get = async (path: string, session?: string) => {
  const r = await fetch(base + path, { headers: session ? { 'x-ops-session': session } : {} });
  return { status: r.status, body: (await r.json()) as PageResponse & { error?: string } };
};
// Minutes that ended at least 10 s ago, so no event of them is still arriving through ingest.
const cut = () => Math.floor((Date.now() - 10000) / 60000) * 60000;
const counted = (r: PageResponse, until: number) => r.minutes.filter((m) => Date.parse(m.m) < until).reduce((a, m) => a + Object.values(m.c).reduce((x, y) => x + y, 0), 0);
const direct = async (where: string, r: PageResponse, until: number) => (await admin.query(
  `SELECT count(*)::int n FROM ops_metrics.txn_event WHERE event_time >= $1 AND event_time < $2 AND message_class IN ('authorization','financial') ${where}`,
  [r.window[0], new Date(until).toISOString()])).rows[0].n as number;

test('no session: 401', { skip }, async () => { assert.equal((await get('/page')).status, 401); assert.equal((await get('/page', 'admin')).status, 401); });

test('a tenant gets its own page in both modes: no other tenant, no tenant breakdown, no instance details (R-VIEW-10)', { skip }, async () => {
  for (const mode of ['full', 'poll']) {
    const { status, body } = await get(`/page?mode=${mode}`, 'tenant:t10');
    assert.equal(status, 200); assert.equal(body.mode, mode);
    assert.equal(body.breakdowns.tenant, undefined);
    assert.deepEqual(Object.keys(body.breakdowns.vendor), ['v5']);   // t10 uses v5 (A-11)
    assert.equal(body.status.instances, undefined);
    assert.equal(body.breakdowns.latency?.tenant, undefined);   // no per-tenant latency for a tenant user
    if (mode === 'poll') assert.deepEqual(Object.keys(body.breakdowns.latency?.vendor ?? {}), ['v5']);
    else assert.equal(body.breakdowns.latency, undefined);      // the full load carries no 5-minute latency
    assert.equal(body.status.vendors.length, 1);
    assert.equal('lastHeartbeatAt' in body.status.vendors[0], false);
  }
  const full = (await get('/page?mode=full', 'tenant:t10')).body;
  const until = cut();
  assert.equal(counted(full, until), await direct(`AND tenant_id = 't10'`, full, until));
  assert.ok(full.minutes.length > 1000);
});

test('a tenant naming another tenant gets 403 and the attempt is logged; naming its own, or none, is fine (R-SEC-01)', { skip }, async () => {
  logs.length = 0;
  const bad = await get('/page?tenant=t01', 'tenant:t10');
  assert.equal(bad.status, 403);
  assert.equal(logs.length, 1);
  assert.deepEqual([logs[0].event, logs[0].sessionTenant, logs[0].requestedTenant], ['tenant_mismatch', 't10', 't01']);
  assert.equal((await get('/page?tenant=t10&mode=poll', 'tenant:t10')).status, 200);
  assert.equal((await get('/page?mode=poll', 'tenant:t10')).status, 200);
  assert.equal(logs.length, 1);
});

test('the platform scope sees every tenant and the events with no tenant (R-SEC-03, R-DATA-06)', { skip }, async () => {
  const { status, body } = await get('/page?mode=full', 'platform');
  assert.equal(status, 200);
  const tenants = Object.keys(body.breakdowns.tenant ?? {});
  assert.ok(tenants.includes('~none'), 'unroutable traffic');
  assert.equal(tenants.filter((t) => t !== '~none').length, 50);
  assert.ok((body.status.instances?.length ?? 0) >= 1);
  const poll = (await get('/page?mode=poll', 'platform')).body;
  assert.equal(Object.keys(poll.breakdowns.latency?.vendor ?? {}).length, 5);
  assert.ok(Object.keys(poll.breakdowns.latency?.tenant ?? {}).length >= 50);
  assert.ok(body.status.vendors.every((v) => v.lastHeartbeatAt));
  const until = cut();
  assert.equal(counted(body, until), await direct('', body, until));
  const one = (await get('/page?tenant=t01', 'platform')).body;   // a platform operator can filter on a tenant
  assert.equal(one.breakdowns.tenant, undefined);
  assert.equal(counted(one, until), await direct(`AND tenant_id = 't01'`, one, until));
});

test('filters: vendor, family, outcome class and minimum latency match a direct count', { skip }, async () => {
  const f = (await get('/page?vendor=v2&family=withdrawal&outcomeClass=declined&minLatency=100', 'platform')).body;
  const until = cut();
  assert.equal(counted(f, until), await direct(`AND vendor_id = 'v2' AND family = 'withdrawal' AND outcome_class = 'declined' AND latency_ms >= 100`, f, until));
});

test('invalid parameters: 400', { skip }, async () => {
  for (const q of ['mode=weekly', 'minLatency=abc', 'outcomeClass=bad', "tenant=t01';drop", 'vendor=' + 'x'.repeat(40)]) assert.equal((await get(`/page?${q}`, 'platform')).status, 400, q);
});

test('a query without scope returns zero rows, on every table, on a connection that held a scope before (R-SEC-02)', { skip }, async () => {
  await get('/page?mode=poll', 'tenant:t10');
  const c = await apiPool.connect();
  try {
    for (const t of ['txn_event', 'txn_rollup_1m', 'txn_rollup_lat_1m', 'txn_rollup_fam_1m', 'instance_health', 'vendor_link', 'source_registry']) {
      assert.equal((await c.query(`SELECT count(*)::int n FROM ${t}`)).rows[0].n, 0, t);
    }
  } finally { c.release(); }
});
