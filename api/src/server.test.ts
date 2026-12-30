// Task 4 checks against the running product database (R-SEC-01, R-SEC-02, R-SEC-03, R-DATA-06, R-VIEW-10). Needs the stack
// from ./start.sh and the .env it wrote (npm test reads it). Skipped when the passwords are not in the environment.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import http from 'node:http';
import pg from 'pg';
import { createApp } from './server.ts';
import type { PageResponse } from '../../contract/src/page.ts';

const skip = !process.env.API_PW || !process.env.PG_ADMIN_PW;
const conn = (user: string, password: string) =>
  new pg.Pool({
    host: '127.0.0.1',
    port: Number(process.env.APP_DB_PORT ?? 55433),
    database: 'ops',
    user,
    password,
    max: 8,
  });
let apiPool: pg.Pool, admin: pg.Pool, server: http.Server, base: string;
const logs: Record<string, unknown>[] = [];

before(async () => {
  if (skip) return;
  apiPool = conn('ops_api', process.env.API_PW!);
  admin = conn('postgres', process.env.PG_ADMIN_PW!);
  server = createApp(apiPool, (e) => logs.push(e));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(async () => {
  if (skip) return;
  server.close();
  await apiPool.end();
  await admin.end();
});

const get = async (path: string, session?: string) => {
  const r = await fetch(base + path, { headers: session ? { 'x-ops-session': session } : {} });
  return { status: r.status, body: (await r.json()) as PageResponse & { error?: string } };
};
// Minutes that ended at least 10 s ago, so no event of them is still arriving through ingest.
const cut = () => Math.floor((Date.now() - 10000) / 60000) * 60000;
const counted = (r: PageResponse, until: number) =>
  r.minutes
    .filter((m) => Date.parse(m.m) < until)
    .reduce((a, m) => a + Object.values(m.c).reduce((x, y) => x + y, 0), 0);
const direct = async (where: string, r: PageResponse, until: number) =>
  (
    await admin.query(
      `SELECT count(*)::int n FROM ops_metrics.txn_event WHERE event_time >= $1 AND event_time < $2 AND message_class IN ('authorization','financial') ${where}`,
      [r.window[0], new Date(until).toISOString()],
    )
  ).rows[0].n as number;

test('no session: 401', { skip }, async () => {
  assert.equal((await get('/page')).status, 401);
  assert.equal((await get('/page', 'admin')).status, 401);
});

test(
  'a tenant gets its own page in both modes: no other tenant, no tenant breakdown, no instance details (R-VIEW-10)',
  { skip },
  async () => {
    for (const mode of ['full', 'poll']) {
      const { status, body } = await get(`/page?mode=${mode}`, 'tenant:t10');
      assert.equal(status, 200);
      assert.equal(body.mode, mode);
      assert.equal(body.breakdowns.tenant, undefined);
      assert.deepEqual(Object.keys(body.breakdowns.vendor), ['v5']); // t10 uses v5 (A-11)
      assert.equal(body.status.instances, undefined);
      assert.equal(body.breakdowns.latency?.tenant, undefined); // no per-tenant latency for a tenant user
      if (mode === 'poll') assert.deepEqual(Object.keys(body.breakdowns.latency?.vendor ?? {}), ['v5']);
      else assert.equal(body.breakdowns.latency, undefined); // the full load carries no 5-minute latency
      assert.equal(body.status.vendors.length, 1);
      assert.equal('lastHeartbeatAt' in body.status.vendors[0], false);
    }
    const full = (await get('/page?mode=full', 'tenant:t10')).body;
    const until = cut();
    assert.equal(counted(full, until), await direct(`AND tenant_id = 't10'`, full, until));
    assert.ok(full.minutes.length > 1000);
  },
);

test(
  'a tenant naming another tenant gets 403 and the attempt is logged; naming its own, or none, is fine (R-SEC-01)',
  { skip },
  async () => {
    logs.length = 0;
    const bad = await get('/page?tenant=t01', 'tenant:t10');
    assert.equal(bad.status, 403);
    assert.equal(logs.length, 1);
    assert.deepEqual(
      [logs[0].event, logs[0].sessionTenant, logs[0].requestedTenant],
      ['tenant_mismatch', 't10', 't01'],
    );
    assert.equal((await get('/page?tenant=t10&mode=poll', 'tenant:t10')).status, 200);
    assert.equal((await get('/page?mode=poll', 'tenant:t10')).status, 200);
    assert.equal(logs.length, 1);
  },
);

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
  const one = (await get('/page?tenant=t01', 'platform')).body; // a platform operator can filter on a tenant
  assert.equal(one.breakdowns.tenant, undefined);
  assert.equal(counted(one, until), await direct(`AND tenant_id = 't01'`, one, until));
});

// R-VIEW-02: any combination returns only what matches all the filters. Each filter alone, and one combination of all of them.
const FILTER_CASES: [string, string][] = [
  ['tenant=t03', `AND tenant_id = 't03'`],
  ['vendor=v2', `AND vendor_id = 'v2'`],
  ['mti=0200', `AND mti = '0200'`],
  ['family=transfer', `AND family = 'transfer'`],
  ['outcomeClass=declined', `AND outcome_class = 'declined'`],
  ['outcomeCode=51', `AND outcome_code = '51'`],
  ['minLatency=300', `AND latency_ms >= 300`],
  ['range=1h', ''],
  ['range=6h', ''],
  [
    'tenant=t01&vendor=v1&mti=0200&family=purchase&outcomeClass=approved&outcomeCode=00&minLatency=50&range=6h',
    `AND tenant_id = 't01' AND vendor_id = 'v1' AND mti = '0200' AND family = 'purchase' AND outcome_class = 'approved' AND outcome_code = '00' AND latency_ms >= 50`,
  ],
];
for (const [query, where] of FILTER_CASES) {
  test(
    `filter ${query.length > 40 ? 'combination of all filters' : query}: counts equal a direct count`,
    { skip },
    async () => {
      const { status, body } = await get(`/page?${query}`, 'platform');
      assert.equal(status, 200);
      const until = cut();
      const n = counted(body, until);
      assert.equal(n, await direct(where, body, until));
      if (!query.includes('&')) assert.ok(n > 0 || query === 'tenant=t03', `${query} should match something`);
      if (query.startsWith('range='))
        assert.ok(Date.parse(body.window[1]) - Date.parse(body.window[0]) === Number(query.slice(6, -1)) * 3600e3);
    },
  );
}

const COLUMNS = [
  'event_id',
  'event_time',
  'tenant_id',
  'vendor_id',
  'mti',
  'family',
  'outcome_code',
  'outcome_class',
  'amount_minor',
  'currency',
  'latency_ms',
];
test(
  'the transaction list pages by (event_time, event_id) with no duplicate and no gap, and shows no card or customer identity (R-VIEW-03, R-SEC-06)',
  { skip },
  async () => {
    const to = encodeURIComponent(new Date(Date.now() - 15000).toISOString());
    const ids: string[] = [];
    let next: string | null = null;
    for (let i = 0; i < 3; i++) {
      const r: { status: number; body: { rows: Record<string, unknown>[]; next: string | null } } = await (async () => {
        const x = await fetch(
          `${base}/transactions?vendor=v2&to=${to}${next ? `&before=${encodeURIComponent(next)}` : ''}`,
          { headers: { 'x-ops-session': 'platform' } },
        );
        return { status: x.status, body: await x.json() };
      })();
      assert.equal(r.status, 200);
      assert.equal(r.body.rows.length, 100);
      for (const row of r.body.rows) {
        assert.deepEqual(Object.keys(row), COLUMNS);
        ids.push(String(row.event_id));
      }
      next = r.body.next;
      assert.ok(next);
    }
    assert.equal(new Set(ids).size, 300);
    const expected = (
      await admin.query(
        `SELECT event_id FROM ops_metrics.txn_event WHERE vendor_id = 'v2' AND message_class <> 'network' AND event_time < $1
      AND event_time >= now() - interval '24 hours' ORDER BY event_time DESC, event_id DESC LIMIT 300`,
        [decodeURIComponent(to)],
      )
    ).rows.map((x) => x.event_id);
    assert.deepEqual(ids, expected);
  },
);

test(
  'the transaction list obeys the same scope: a tenant sees only its own rows and cannot name another (R-SEC-01)',
  { skip },
  async () => {
    logs.length = 0;
    const own = await fetch(`${base}/transactions`, { headers: { 'x-ops-session': 'tenant:t10' } });
    const rows = ((await own.json()) as { rows: { tenant_id: string }[] }).rows;
    assert.equal(own.status, 200);
    assert.ok(rows.length > 0);
    assert.ok(rows.every((r) => r.tenant_id === 't10'));
    assert.equal(
      (await fetch(`${base}/transactions?tenant=t01`, { headers: { 'x-ops-session': 'tenant:t10' } })).status,
      403,
    );
    assert.equal(logs.at(-1)?.event, 'tenant_mismatch');
    assert.equal(
      (await fetch(`${base}/transactions?before=nonsense`, { headers: { 'x-ops-session': 'platform' } })).status,
      400,
    );
    assert.equal(
      (await fetch(`${base}/transactions?from=yesterday`, { headers: { 'x-ops-session': 'platform' } })).status,
      400,
    );
  },
);

test('invalid parameters: 400', { skip }, async () => {
  for (const q of [
    'mode=weekly',
    'minLatency=abc',
    'outcomeClass=bad',
    "tenant=t01';drop",
    'vendor=' + 'x'.repeat(40),
    'mti=02',
    'outcomeCode=toolong',
    'range=7d',
  ])
    assert.equal((await get(`/page?${q}`, 'platform')).status, 400, q);
});

test(
  'a query without scope returns zero rows, on every table, on a connection that held a scope before (R-SEC-02)',
  { skip },
  async () => {
    await get('/page?mode=poll', 'tenant:t10');
    const c = await apiPool.connect();
    try {
      for (const t of [
        'txn_event',
        'txn_rollup_1m',
        'txn_rollup_lat_1m',
        'txn_rollup_fam_1m',
        'instance_health',
        'vendor_link',
        'source_registry',
      ]) {
        assert.equal((await c.query(`SELECT count(*)::int n FROM ${t}`)).rows[0].n, 0, t);
      }
    } finally {
      c.release();
    }
  },
);

// The simulated incident (task 8): operators only. A fake simulator stands in for the control port.
test(
  'the simulated incident: a tenant gets 403 on every method, a platform operator reaches the simulator, bad input gets 400',
  { skip },
  async () => {
    const seen: { method: string; body: string }[] = [];
    const fake = http.createServer((req, res) => {
      let b = '';
      req.on('data', (c) => (b += c));
      req.on('end', () => {
        seen.push({ method: req.method ?? '', body: b });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ active: req.method === 'PUT' ? JSON.parse(b) : null }));
      });
    });
    await new Promise<void>((r) => fake.listen(0, '127.0.0.1', r));
    const app = createApp(apiPool, (e) => logs.push(e), {
      simulatorUrl: `http://127.0.0.1:${(fake.address() as AddressInfo).port}`,
    });
    await new Promise<void>((r) => app.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${(app.address() as AddressInfo).port}/incident`;
    const call = (method: string, session?: string, body?: unknown) =>
      fetch(url, {
        method,
        headers: { ...(session ? { 'x-ops-session': session } : {}) },
        body: body === undefined || method !== 'PUT' ? undefined : JSON.stringify(body),
      });
    try {
      logs.length = 0;
      for (const m of ['GET', 'PUT', 'DELETE'])
        assert.equal((await call(m, 'tenant:t10', { vendorId: 'v1', factor: 5 })).status, 403, `tenant ${m}`);
      assert.equal(seen.length, 0, 'nothing reached the simulator');
      assert.equal(logs.filter((l) => l.event === 'incident_refused').length, 3);
      assert.equal((await call('GET')).status, 401);
      assert.equal((await call('PUT', 'platform', { vendorId: 'v3', factor: 5 })).status, 200);
      assert.deepEqual(seen.at(-1), { method: 'PUT', body: JSON.stringify({ vendorId: 'v3', factor: 5 }) });
      assert.equal((await call('GET', 'platform')).status, 200);
      assert.equal((await call('DELETE', 'platform')).status, 200);
      assert.deepEqual(
        seen.map((x) => x.method),
        ['PUT', 'GET', 'DELETE'],
      );
      for (const bad of [
        { vendorId: 'v3', factor: 1 },
        { vendorId: 'v3', factor: 99 },
        { vendorId: "v3';x", factor: 5 },
        { vendorId: 'v3' },
      ])
        assert.equal((await call('PUT', 'platform', bad)).status, 400, JSON.stringify(bad));
      assert.equal(seen.length, 3, 'bad input never reached the simulator');
      assert.equal((await call('POST', 'platform')).status, 405);
    } finally {
      app.close();
      fake.close();
    }
    // with no simulator configured the endpoint says so
    const bare = createApp(apiPool, (e) => logs.push(e));
    await new Promise<void>((r) => bare.listen(0, '127.0.0.1', r));
    try {
      assert.equal(
        (
          await fetch(`http://127.0.0.1:${(bare.address() as AddressInfo).port}/incident`, {
            headers: { 'x-ops-session': 'platform' },
          })
        ).status,
        501,
      );
    } finally {
      bare.close();
    }
  },
);
