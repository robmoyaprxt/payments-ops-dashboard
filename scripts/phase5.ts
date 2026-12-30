// Phase 5 tests against the running product stack (tasks 9 and 10). Each command is one run of one test and writes its raw
// figures to bench/results/phase5-<name>-<time>.json. The page-time and load figures of test 4 come from bench/ instead.
//   node --env-file=.env scripts/phase5.ts delay | replay | card | kafka-down | burst
// All but replay need the simulator's test hooks: TEST_HOOKS=1 docker compose up -d simulator
// It changes the simulator's rate, stops and starts containers and resets the consumer offsets: never point it at anything
// but the local product stack.
import { execFile, execFileSync, spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import pg from 'pg';
import { ViewState } from '../console/src/merge.ts';
import { buildSeries } from '../console/src/series.ts';
import { openConsole, sleep } from './cdp.ts';
import type { PageResponse } from '../contract/src/page.ts';

const root = new URL('..', import.meta.url).pathname;
const out = process.env.SHOTS_DIR ?? '/tmp';
const db = new pg.Pool({
  host: '127.0.0.1',
  port: 55433,
  database: 'ops',
  user: 'postgres',
  password: process.env.PG_ADMIN_PW,
  max: 2,
});
const compose = (...args: string[]) =>
  execFileSync('docker', ['compose', ...args], {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 1 << 28,
  });
const run = promisify(execFile);
const iso = (t: number) => new Date(t).toISOString();
const clock = (t: number) => new Date(t).toLocaleTimeString('en-US', { hour12: false });
const say = (s: string) => console.log(`${clock(Date.now())}  ${s}`);
const result: Record<string, unknown> = {};

// The simulator's test hooks, called from inside its own container.
async function sim<T = any>(method: string, path: string, body?: unknown): Promise<T> {
  const init = JSON.stringify({ method, body: body === undefined ? undefined : JSON.stringify(body) });
  const js = `fetch('http://127.0.0.1:4200${path}', ${init}).then(async r => { if (!r.ok) process.exit(1); console.log(await r.text()) })`;
  const { stdout } = await run('docker', ['compose', 'exec', '-T', 'simulator', 'node', '-e', js], { cwd: root });
  return JSON.parse(stdout) as T;
}
const load = (tps: number, capture = true) => sim('PUT', '/test/load', { tps, capture });
const stats = () => sim('GET', '/test/stats');
const reset = () => sim('DELETE', '/test/stats');

// Messages on the topic that ingest has not yet committed.
async function lag(): Promise<number> {
  const { stdout } = await run(
    'docker',
    'compose exec -T kafka /opt/kafka/bin/kafka-consumer-groups.sh --bootstrap-server localhost:9092 --describe --group ops-ingest'.split(
      ' ',
    ),
    { cwd: root },
  );
  const rows = stdout.split('\n').map((l) => l.trim().split(/\s+/));
  const col = rows.find((r) => r.includes('LAG'))!.indexOf('LAG');
  return rows.filter((r) => r[1] === 'txn-metrics').reduce((a, r) => a + (Number(r[col]) || 0), 0);
}
async function drained(): Promise<void> {
  for (let i = 0; i < 90; i++) {
    const s = await stats();
    if (s.capture.buffered === 0 && (await lag()) === 0) return;
    await sleep(2000);
  }
  throw new Error('the pipeline did not drain');
}

async function page(mode = 'full'): Promise<PageResponse> {
  const r = await fetch(`http://127.0.0.1:4100/page?mode=${mode}`, { headers: { 'x-ops-session': 'platform' } });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return (await r.json()) as PageResponse;
}
// What the console would draw for each minute of a time span, using the console's own functions.
async function minutes(from: number, to: number) {
  const vs = new ViewState();
  vs.apply(await page(), 1);
  return buildSeries(vs, 1, 30, Date.now())
    .filter((b) => b.startMs + 60000 > from && b.startMs < to)
    .map((b) => ({ minute: clock(b.startMs), startMs: b.startMs, state: b.state, shown: b.total }));
}
async function screenshot(file: string) {
  const p = await openConsole('platform', 1280, 1100);
  await sleep(8000);
  const pills = await p.evaluate(`[...document.querySelectorAll('.pill')].map(e => e.textContent).join(' | ')`);
  writeFileSync(file, Buffer.from((await p.send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
  p.close();
  return pills as string;
}

// ------------------------------------------------------------------ test 4, last part: event-to-screen delay (A-06)
// Marked events (family "marker") end in the running connector, go through capture, Kafka, ingest and the database, and
// appear as a row of the Families table on the unfiltered operator page. Both times are read on this computer's clock:
// when the mark is sent, and when the page's count reaches it.
async function delay() {
  const n = 100;
  await load(152);
  if ((await db.query(`SELECT count(*)::int n FROM ops_metrics.txn_event WHERE family = 'marker'`)).rows[0].n)
    throw new Error('marked events already exist: reseed first');
  const p = await openConsole('platform', 1280, 1100);
  await sleep(15000);
  await p.evaluate(`(() => {
    window.__seen = [];
    const read = () => {
      const tbl = [...document.querySelectorAll('.tbl-wrap')].find(w => w.querySelector('h3')?.textContent === 'Families');
      const row = tbl && [...tbl.querySelectorAll('tbody tr')].find(tr => tr.children[0].textContent === 'marker');
      const n = row ? Number(row.children[1].textContent.replace(/,/g, '')) : 0;
      while (window.__seen.length < n) window.__seen.push(Date.now());
    };
    new MutationObserver(read).observe(document.body, { subtree: true, childList: true, characterData: true });
  })()`);
  const js = `(async () => { for (let i = 0; i < ${n}; i++) { await new Promise(r => setTimeout(r, 500 + Math.random() * 2500)); console.log('mark');
    await fetch('http://127.0.0.1:4200/test/mark', { method: 'POST' }); } })()`;
  const child = spawn('docker', ['compose', 'exec', '-T', 'simulator', 'node', '-e', js], { cwd: root });
  const sent: number[] = [];
  createInterface({ input: child.stdout }).on('line', () => sent.push(Date.now()));
  await new Promise((r) => child.on('close', r));
  await sleep(10000);
  const seen = JSON.parse((await p.evaluate('JSON.stringify(window.__seen)')) as string) as number[];
  p.close();
  const d = seen.map((t, i) => (t - sent[i]) / 1000).sort((a, b) => a - b);
  const q = (x: number) => d[Math.min(d.length - 1, Math.ceil(x * d.length) - 1)];
  Object.assign(result, {
    marks: sent.length,
    seen: seen.length,
    p50: q(0.5),
    p95: q(0.95),
    max: d[d.length - 1],
    delays: d,
  });
  say(`sent ${sent.length}, on screen ${seen.length}: delay p50 ${q(0.5)} s, p95 ${q(0.95)} s, max ${d.at(-1)} s`);
}

// ------------------------------------------------------------------ test 3: a replayed batch changes no count
async function replay() {
  compose('stop', 'simulator');
  for (let i = 0; i < 60 && (await lag()); i++) await sleep(2000);
  await sleep(5000);
  compose('stop', 'ingest');
  const cutoff = iso(Date.now() - 23 * 3600e3); // upkeep at the restart drops partitions older than 24 h
  const counts = async () => {
    const r: Record<string, unknown> = {};
    for (const [t, col, sum] of [
      ['txn_event', 'event_time', 'count(*)'],
      ['txn_rollup_1m', 'minute', 'sum(n)'],
      ['txn_rollup_lat_1m', 'minute', 'sum(n)'],
      ['txn_rollup_fam_1m', 'minute', 'sum(n)'],
    ])
      r[t] = (
        await db.query(
          `SELECT count(*)::int AS rows, ${sum}::bigint AS total, md5(string_agg(x, ',' ORDER BY x)) AS content
             FROM (SELECT md5(t::text) AS x${sum === 'sum(n)' ? ', n' : ''} FROM ops_metrics.${t} t WHERE ${col} >= $1) s`,
          [cutoff],
        )
      ).rows[0];
    return r;
  };
  const before = await counts();
  const since = iso(Date.now() - 10 * 60000).replace('Z', '');
  // The group empties a few seconds after ingest stops; offsets can only be reset then.
  await sleep(10000);
  compose(
    ...'exec -T kafka /opt/kafka/bin/kafka-consumer-groups.sh --bootstrap-server localhost:9092 --group ops-ingest --topic txn-metrics --reset-offsets --execute --to-datetime'.split(
      ' ',
    ),
    since,
  );
  const replayed = await lag();
  say(`offsets reset to 10 minutes ago: ${replayed} messages to read again`);
  const started = iso(Date.now());
  compose('start', 'ingest');
  await sleep(5000);
  for (let i = 0; i < 90 && (await lag()); i++) await sleep(2000);
  await sleep(12000); // one more stats line
  const log = compose('logs', '--since', started, 'ingest')
    .split('\n')
    .filter((l) => l.includes('"batches"'));
  const after = await counts();
  compose('start', 'simulator');
  const same = JSON.stringify(before) === JSON.stringify(after);
  Object.assign(result, {
    replayedMessages: replayed,
    lagAfter: await lag(),
    ingestStats: log.at(-1),
    before,
    after,
    same,
  });
  say(`ingest after the replay: ${log.at(-1)?.split('|')[1]?.trim()}`);
  console.table({ before: flat(before), after: flat(after) });
  say(same ? 'PASS  no count or row changed' : 'FAIL  the replay changed the data');
}
const flat = (r: Record<string, any>) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, Number(v.total)]));

// ------------------------------------------------------------------ test 5: a card number does not reach Kafka
async function card() {
  const pan = '4111111111111111'; // the standard Visa test number: it passes the Luhn check
  await load(20);
  const startedAt = iso(Date.now() - 5000);
  const cases: [string, Record<string, unknown>][] = [
    ['extra fields', { family: 'card_extra', pan, cardNumber: pan, track2: `${pan}=2912`, rawMessage: `0200${pan}` }],
    ['tenantId', { tenantId: pan }],
    ['vendorId', { vendorId: pan }],
    ['family', { family: '4111 1111 1111 1111' }],
    ['outcomeCode', { outcomeCode: pan }],
    ['currency', { currency: '4111-1111-1111-1111' }],
    ['amountMinor (a number)', { family: 'card_amount', amountMinor: Number(pan) }],
    ['latencyMs (a number)', { family: 'card_latency', latencyMs: Number(pan) }],
  ];
  const rows = [];
  for (const [name, fields] of cases) {
    const count = async () => {
      const c = (await stats()).capture;
      return c.rejectedCard + c.rejectedNumber;
    };
    const before = await count();
    await sim('POST', '/test/mark', fields);
    await sleep(1500);
    rows.push({ name, rejected: (await count()) - before });
  }
  await sleep(3000);
  // Everything still on the topic (one hour of retention), searched for the number in each written form. The reader stops after
  // 10 s without a message, so the simulator is stopped first: its health events would keep it open for ever.
  const counted = (await stats()).capture;
  compose('stop', 'simulator');
  const { stdout } = await run(
    'bash',
    [
      '-c',
      `docker compose exec -T kafka /opt/kafka/bin/kafka-console-consumer.sh --bootstrap-server localhost:9092 --topic txn-metrics --from-beginning --timeout-ms 10000 2>/dev/null | grep -E '4111[ -]?1111[ -]?1111[ -]?1111|card_extra' || true`,
    ],
    { cwd: root, maxBuffer: 1 << 26, timeout: 180000 },
  );
  compose('start', 'simulator');
  const found = stdout.split('\n').filter(Boolean);
  const withPan = found
    .filter((l) => /4111[ -]?1111/.test(l))
    .map((l) => JSON.parse(l))
    .filter((e) => e.eventTime >= startedAt);
  const stripped = found.filter(
    (l) => l.includes('card_extra') && !/4111/.test(l) && JSON.parse(l).eventTime >= startedAt,
  );
  // How many messages on the topic hold the number in the field of each case.
  const table = rows.map((r) => ({
    ...r,
    onTopic: withPan.filter((e) => /4111/.test(String(e[r.name.split(' ')[0]] ?? ''))).length,
  }));
  Object.assign(result, {
    cases: table,
    capture: counted,
    strippedEventArrived: stripped.length,
    strippedEvent: stripped[0],
    messagesWithPan: withPan,
  });
  console.table(table);
  say(`the event with card fields added arrived without them: ${stripped.length === 1 ? 'yes' : 'NO'}`);
  say(`messages on the topic that hold the card number: ${withPan.length}`);
}

// ------------------------------------------------------------------ test 1: Kafka stopped for 2 minutes
async function kafkaDown() {
  await load(0);
  await drained();
  const count = async (from: number) =>
    (
      await db.query(
        `SELECT count(*)::int n FROM ops_metrics.txn_event WHERE instance_id = 'conn-1' AND event_time >= $1`,
        [iso(from)],
      )
    ).rows[0].n as number;
  const t0 = Date.now();
  const c0 = (await stats()).capture;
  await load(152);
  await sleep(30000);
  say('baseline: 120 s with Kafka up');
  await reset();
  await sleep(120000);
  const up = await stats();
  say('stopping Kafka for 120 s');
  await reset();
  const downAt = Date.now();
  compose('stop', 'kafka');
  await sleep(90000 - (Date.now() - downAt));
  const vendorsDown = (await page('poll')).status;
  const pillsDown = await screenshot(`${out}/kafka-down.png`);
  await sleep(Math.max(0, 120000 - (Date.now() - downAt)));
  const down = await stats();
  const duringMinutes = await minutes(downAt, Date.now());
  const upAt = Date.now();
  compose('start', 'kafka');
  say('Kafka started again');
  let recovered: number | null = null;
  for (let i = 0; i < 90 && recovered === null; i++) {
    await sleep(2000);
    const s = await stats();
    const status = (await page('poll')).status;
    if (
      s.capture.buffered === 0 &&
      (await lag().catch(() => 1e9)) < 500 &&
      status.vendors.every((v) => v.state === 'connected')
    )
      recovered = (Date.now() - upAt) / 1000;
  }
  say(`recovered ${recovered} s after the start command`);
  await sleep(90000);
  await load(0);
  await drained();
  const c1 = (await stats()).capture;
  const inDb = await count(t0);
  const after = await minutes(downAt, upAt);
  await load(152);
  await screenshot(`${out}/kafka-recovered.png`);
  const delta = (k: string) => c1[k] - c0[k];
  Object.assign(result, {
    downAt: iso(downAt),
    upAt: iso(upAt),
    kafkaUp: up,
    kafkaDown: down,
    vendorsDown: vendorsDown.vendors.map((v) => v.state),
    dataAgeDownMs: vendorsDown.dataAgeMs,
    pillsDown,
    recoveredSeconds: recovered,
    duringMinutes,
    afterMinutes: after,
    capture: { captured: delta('captured'), dropped: delta('dropped'), sent: delta('sent'), inDatabase: inDb },
  });
  console.table(
    [up, down].map((s, i) => ({
      run: i ? 'Kafka down' : 'Kafka up',
      msgPerS: Math.round(s.handled / s.seconds),
      addedP99: s.addedMs.p99,
      latencyP99: s.latencyMs.p99,
      loopP99: s.loopDelayMs.p99,
      dropped: s.capture.dropped,
    })),
  );
  console.log(`vendors during the outage: ${result.vendorsDown}; page: ${pillsDown}`);
  console.log('minutes while Kafka was down, as drawn during the outage:');
  console.table(duringMinutes.map(({ startMs, ...m }) => m));
  console.log('the same minutes after recovery:');
  console.table(after.map(({ startMs, ...m }) => m));
  console.log(`capture: ${JSON.stringify(result.capture)}`);
}

// ------------------------------------------------------------------ test 6: 5 times the peak for 60 s
async function burst() {
  const measure = async (capture: boolean) => {
    await load(152, capture);
    await sleep(30000);
    const lagBefore = await lag();
    say(`750 TPS for 60 s, capture ${capture ? 'on' : 'off'}`);
    const from = Date.now();
    await load(750, capture);
    await reset();
    await sleep(30000);
    const lagDuring = await lag();
    await sleep(30000 - 500);
    const s = await stats();
    await load(152, capture);
    return { s, from, to: Date.now(), lagBefore, lagDuring };
  };
  const off = await measure(false);
  const c0 = off.s.capture;
  const on = await measure(true);
  const samples: { secondsAfter: number; lag: number; buffered: number; dataAgeMs: number | null }[] = [];
  const t = Date.now();
  while (Date.now() - t < 60000) {
    const [l, s, p] = await Promise.all([lag(), stats(), page('poll')]);
    samples.push({
      secondsAfter: Math.round((Date.now() - on.to) / 1000),
      lag: l,
      buffered: s.capture.buffered,
      dataAgeMs: p.status.dataAgeMs,
    });
    await sleep(5000);
  }
  const insert = (
    await db.query(
      `SELECT count(*)::int AS events,
              percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM ingested_at - event_time)) AS p50,
              percentile_cont(0.95) WITHIN GROUP (ORDER BY extract(epoch FROM ingested_at - event_time)) AS p95,
              max(extract(epoch FROM ingested_at - event_time))::float AS max
         FROM ops_metrics.txn_event WHERE event_time >= $1 AND event_time < $2 AND instance_id = 'conn-1'`,
      [iso(on.from), iso(on.to)],
    )
  ).rows[0];
  Object.assign(result, {
    captureOff: off,
    captureOn: on,
    droppedInBurst: on.s.capture.dropped - c0.dropped,
    after: samples,
    insertDelaySeconds: insert,
  });
  console.table(
    [off, on].map((r, i) => ({
      run: i ? 'capture on' : 'capture off',
      msgPerS: Math.round(r.s.handled / r.s.seconds),
      addedP50: r.s.addedMs.p50,
      addedP99: r.s.addedMs.p99,
      latencyP99: r.s.latencyMs.p99,
      loopP99: r.s.loopDelayMs.p99,
      lagBefore: r.lagBefore,
      lagDuring: r.lagDuring,
    })),
  );
  console.log(
    `dropped during the capture-on burst: ${result.droppedInBurst}; insert delay (s): ${JSON.stringify(insert)}`,
  );
  console.table(samples);
}

const tests: Record<string, () => Promise<void>> = { delay, replay, card, 'kafka-down': kafkaDown, burst };
const name = process.argv[2];
if (!tests[name]) {
  console.error(`usage: phase5.ts ${Object.keys(tests).join(' | ')}`);
  process.exit(2);
}
if (name !== 'replay') {
  const status = compose(
    'exec',
    '-T',
    'simulator',
    'node',
    '-e',
    `fetch('http://127.0.0.1:4200/test/stats').then(r => console.log(r.status))`,
  ).trim();
  if (status !== '200') {
    console.error(
      `The simulator's test hooks are off (/test/stats answered ${status}). Start it with:\n  TEST_HOOKS=1 docker compose up -d simulator`,
    );
    process.exit(2);
  }
}
await tests[name]();
mkdirSync(`${root}bench/results`, { recursive: true });
writeFileSync(
  `${root}bench/results/phase5-${name}-${iso(Date.now()).replace(/[:.]/g, '-')}.json`,
  JSON.stringify(result, null, 1),
);
await db.end();
process.exit(0);
