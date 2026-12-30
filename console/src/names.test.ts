import test from 'node:test';
import assert from 'node:assert/strict';
import { vendorName, vendorTitle } from './names.ts';

test('a vendor is named "Vendor 2", and anything else keeps its name', () => {
  assert.equal(vendorName('v2'), 'Vendor 2');
  assert.equal(vendorName('v12'), 'Vendor 12');
  assert.equal(vendorName('unknown'), 'unknown');
});

test('the tooltip explains the status, and only an operator gets the last heartbeat time', () => {
  const at = '2026-12-29T20:00:00.000Z';
  const now = Date.parse(at) + 35000;
  const op = vendorTitle({ vendorId: 'v2', state: 'disconnected', lastHeartbeatAt: at }, true, now);
  assert.match(op, /^Vendor 2\. Disconnected: /);
  assert.match(op, /Last heartbeat .*\(35 s ago\)\.$/);
  const tenant = vendorTitle({ vendorId: 'v2', state: 'disconnected' }, false, now);
  assert.ok(!/heartbeat \d|Last heartbeat/.test(tenant.replace('no heartbeat', '')));
  // even if a heartbeat time were present, a tenant view does not show it
  assert.ok(
    !vendorTitle({ vendorId: 'v2', state: 'connected', lastHeartbeatAt: at }, false, now).includes('Last heartbeat'),
  );
  assert.match(vendorTitle({ vendorId: 'v1', state: 'unknown' }, false, now), /cannot tell/);
});
