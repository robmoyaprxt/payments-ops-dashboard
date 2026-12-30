// The stand-in connector: generates authorization decisions at about 152 TPS and hands each one to the capture module when
// its processing ends, as the real connector would (A-11, R-AUTH-03). Logs event-loop delay and the lateness of each
// simulated decision every 10 s, so capture on and capture off can be compared (R-AUTH-01).
//   CAPTURE=on|off   the global capture switch (R-AUTH-04, prototype)
//   TPS=<n>          messages a second, shared between tenants as in A-10. Default 152, the peak. ./start.sh sets SIM_TPS so the
//                    live traffic matches the end of the seeded history; the load tests use 152 and 750 (SIM_TPS=750 docker compose up -d simulator).
import { createHistogram, monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { Capture } from '../../capture/src/capture.ts';
import { createKafkaSink } from '../../capture/src/kafka-sink.ts';
import { PEAK_TPS, VENDORS, heartbeat, nextMessage, poisson } from './traffic.ts';
import { createControl, type TestHooks } from './control.ts';

const brokers = process.env.KAFKA_BROKERS ?? 'localhost:59092';
const instanceId = process.env.INSTANCE_ID ?? 'conn-1';
let captureOn = (process.env.CAPTURE ?? 'on') !== 'off';
let tps = Number(process.env.TPS) > 0 ? Number(process.env.TPS) : PEAK_TPS;

const { sink } = createKafkaSink(brokers, 'txn-metrics');
const capture = new Capture({ instanceId, sink, enabled: captureOn });
capture.start();

// Whole-run figures for the load tests: the 10 s log lines below cannot give a percentile of a whole run.
const run = {
  since: performance.now(),
  handled: 0,
  added: createHistogram(), // microseconds a decision took beyond its own latency, capture included
  total: createHistogram(), // microseconds from the start of a decision until it was handed to capture
  loop: monitorEventLoopDelay({ resolution: 5 }),
};
run.loop.enable();

// The simulated-incident control, reached through the query API only. The load-test hooks under /test/ are off unless the
// simulator is started with TEST_HOOKS=1, and then reachable from the compose network only.
const hooks: TestHooks = {
  load: (o) => {
    if (typeof o.tps === 'number' && o.tps >= 0 && o.tps <= 2000) tps = o.tps;
    if (typeof o.capture === 'boolean') capture.setEnabled((captureOn = o.capture));
    return { tps, capture: captureOn };
  },
  stats: () => {
    const p = (h: typeof run.added, q: number) => h.percentile(q) / 1000;
    const loopMs = (ns: number) => Math.max(0, ns - RES_NS) / 1e6;
    return {
      seconds: (performance.now() - run.since) / 1000,
      handled: run.handled,
      addedMs: { p50: p(run.added, 50), p99: p(run.added, 99), max: run.added.max / 1000 },
      latencyMs: { p50: p(run.total, 50), p99: p(run.total, 99) },
      loopDelayMs: {
        p50: loopMs(run.loop.percentile(50)),
        p99: loopMs(run.loop.percentile(99)),
        max: loopMs(run.loop.max),
      },
      capture: capture.stats(),
    };
  },
  reset: () => {
    run.since = performance.now();
    run.handled = 0;
    run.added.reset();
    run.total.reset();
    run.loop.reset();
  },
  mark: (fields) =>
    capture.record({
      tenantId: 't01',
      vendorId: 'v1',
      mti: '0200',
      family: 'marker',
      outcomeCode: '00',
      amountMinor: 100,
      currency: 'USD',
      latencyMs: 50,
      ...fields,
    } as Parameters<Capture['record']>[0]),
};
const control = createControl(process.env.TEST_HOOKS === '1' ? hooks : undefined);
control.server.listen(Number(process.env.CONTROL_PORT ?? 4200), '0.0.0.0');

const loop = monitorEventLoopDelay({ resolution: 5 });
loop.enable();
let late = createHistogram(),
  cost = createHistogram(); // microseconds
let handled = 0;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

async function decide(): Promise<void> {
  const { msg, latencyMs } = nextMessage(Math.random(), control.slowdown());
  const t0 = performance.now();
  await sleep(latencyMs); // the decision takes latencyMs
  late.record(Math.max(1, Math.round((performance.now() - t0 - latencyMs) * 1000))); // how late the event loop let it finish
  const c0 = performance.now();
  capture.record(msg); // processing has ended: hand the event to capture
  const done = performance.now();
  cost.record(Math.max(1, Math.round((done - c0) * 1000)));
  handled++;
  run.added.record(Math.max(1, Math.round((done - t0 - latencyMs) * 1000)));
  run.total.record(Math.max(1, Math.round((done - t0) * 1000)));
  run.handled++;
}

let last = performance.now();
setInterval(() => {
  const now = performance.now();
  const dt = (now - last) / 1000;
  last = now;
  for (let n = poisson(tps * dt); n > 0; n--) void decide();
}, 10);
// A network-management heartbeat from each vendor every 60 s, staggered, the first one at start (A-14).
VENDORS.forEach((v, i) =>
  setTimeout(
    () => {
      capture.record(heartbeat(v));
      setInterval(() => capture.record(heartbeat(v)), 60000);
    },
    1000 + i * 12000,
  ),
);

const RES_NS = 5e6; // monitorEventLoopDelay reports the timer resolution as part of every sample; shown net of it
const ms = (ns: number) => (Math.max(0, ns - RES_NS) / 1e6).toFixed(2),
  us = (x: number) => (x / 1000).toFixed(2);
setInterval(() => {
  const s = capture.stats();
  console.log(
    `[sim ${instanceId}] target ${tps} TPS, capture ${captureOn ? 'on' : 'off'} | ${(handled / 10).toFixed(0)} msg/s | loop delay ms p50 ${ms(loop.percentile(50))} p99 ${ms(loop.percentile(99))} max ${ms(loop.max)}` +
      ` | decision lateness ms p50 ${us(late.percentile(50))} p99 ${us(late.percentile(99))} | record() us p99 ${cost.percentile(99)}` +
      `${control.active() ? ` | SIMULATED INCIDENT: ${control.active()!.vendorId} ${control.active()!.factor}x slower` : ''}` +
      ` | captured ${s.captured} dropped ${s.dropped} rejected ${s.rejectedCard + s.rejectedMti + s.rejectedNumber} sent ${s.sent} buffered ${s.buffered}`,
  );
  handled = 0;
  loop.reset();
  late = createHistogram();
  cost = createHistogram();
}, 10000);

for (const sig of ['SIGTERM', 'SIGINT'] as const)
  process.on(sig, () => {
    capture.stop();
    process.exit(0);
  });
