import test from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { createControl } from './control.ts';
import { nextMessage } from './traffic.ts';

test('a slowdown is set, read and stopped, and only one vendor at a time', async () => {
  const c = createControl();
  await new Promise<void>((r) => c.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(c.server.address() as AddressInfo).port}/slowdown`;
  const call = async (method: string, body?: unknown) => {
    const r = await fetch(base, { method, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, body: (await r.json()) as { active: { vendorId: string; factor: number } | null } };
  };
  assert.equal((await call('GET')).body.active, null);
  assert.deepEqual(c.slowdown(), {});
  assert.equal((await call('PUT', { vendorId: 'v3', factor: 5 })).status, 200);
  assert.deepEqual(c.slowdown(), { v3: 5 });
  assert.equal((await call('PUT', { vendorId: 'v2', factor: 4 })).body.active?.vendorId, 'v2');
  assert.deepEqual(c.slowdown(), { v2: 4 });
  for (const bad of [
    { vendorId: 'v9', factor: 5 },
    { vendorId: 'v1', factor: 1 },
    { vendorId: 'v1', factor: 50 },
    { vendorId: 'v1', factor: 2.5 },
    { vendorId: 7, factor: 5 },
  ])
    assert.equal((await call('PUT', bad)).status, 400, JSON.stringify(bad));
  assert.deepEqual(c.slowdown(), { v2: 4 });
  assert.equal((await call('DELETE')).body.active, null);
  assert.deepEqual(c.slowdown(), {});
  c.server.close();
});

test("a slowdown makes that vendor's decisions slower and nobody else's", () => {
  const med = (xs: number[]) => xs.sort((a, b) => a - b)[Math.floor(xs.length / 2)];
  const sample = (slow: Record<string, number>) => {
    const by: Record<string, number[]> = {};
    for (let i = 0; i < 6000; i++) {
      const { msg, latencyMs } = nextMessage(Math.random(), slow);
      if (msg.outcomeCode !== 'NR' && msg.tenantId) (by[msg.vendorId] ??= []).push(latencyMs);
    }
    return Object.fromEntries(Object.entries(by).map(([v, xs]) => [v, med(xs)]));
  };
  const normal = sample({}),
    slowed = sample({ v3: 5 });
  assert.ok(slowed.v3 > normal.v3 * 3.5, `v3 ${normal.v3} to ${slowed.v3} ms`);
  for (const v of ['v1', 'v2', 'v4'])
    assert.ok(Math.abs(slowed[v] - normal[v]) / normal[v] < 0.25, `${v} ${normal[v]} to ${slowed[v]} ms`);
});

test('without test hooks there is nothing under /test/, and the slowdown control still answers', async () => {
  const { server } = createControl();
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    for (const [method, path] of [
      ['GET', '/test/stats'],
      ['DELETE', '/test/stats'],
      ['PUT', '/test/load'],
      ['POST', '/test/mark'],
    ])
      assert.equal((await fetch(url + path, { method })).status, 404, `${method} ${path}`);
    assert.equal((await fetch(`${url}/slowdown`)).status, 200);
  } finally {
    server.close();
  }
});
