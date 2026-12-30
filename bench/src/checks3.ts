// Checks added after the third review (Claude Code, Claude Opus 5.6).
//   deltacheck: the console's delta polling gives the same figures as a full load; a reload never overwrites minutes a
//               newer poll wrote; late events appear after a reload; the coverage function gives the same answer for a
//               5-minute window as for 24 hours, including drops in the first minute and a 20-minute gap.
//   partcheck:  partition upkeep run by the ingest role, the allowlist, the 24-hour guard, the session time zone, and
//               the lock timeout.
import type pg from 'pg';
import { scoped } from './db.ts';
import { runPage, type PageResponse } from '../../api/src/queries.ts';
import { ViewState } from '../../console/src/merge.ts';
import { pageViews } from './views.ts';
import { startHealthTicker, startWriter } from './background.ts';

type Rec = (check: string, ok: boolean, detail: string) => void;
function recorder() {
  const results: { check: string; ok: boolean; detail: string }[] = [];
  const rec: Rec = (check, ok, detail) => { results.push({ check, ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${check}: ${detail}`); };
  return { results, rec };
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const iso = (t: number) => new Date(t).toISOString();

// ----------------------------------------------------------------------------------------------- deltacheck
export async function deltacheck(ctx: { api: pg.Pool; admin: pg.Pool; writer: pg.Pool; save: (n: string, d: unknown) => void; seedStartedAt: () => Promise<string> }) {
  const { api, admin, writer, save } = ctx;
  const { results, rec } = recorder();

  // A. Ordering rule, on synthetic responses. A reload starts (seq 2), a poll starts later (seq 3) and finishes first,
  // then the reload finishes: the poll's 5 minutes must survive.
  const E = Date.parse('2026-01-01T12:00:00Z');
  const mk = (mode: 'full' | 'poll', end: number, n: number): PageResponse => {
    const from = end - (mode === 'full' ? 24 * 3600e3 : 5 * 60e3);
    const minutes = [];
    for (let t = from; t < end; t += 60e3) minutes.push({ m: iso(t), c: { approved: n }, h: [[30, n]] as [number, number][] });
    return { mode, window: [iso(from), iso(end)], minutes, breakdowns: { vendor: {}, outcome: {}, messageClass: {}, family: {} }, list: [], coverage: [], status: { serverNow: '', newestHealthEvent: null, dataAgeMs: null, vendors: [] } };
  };
  const s = new ViewState();
  s.apply(mk('full', E, 1), 1);
  s.apply(mk('poll', E, 3), 3);
  s.apply(mk('full', E, 2), 2);
  const last5 = [...s.minutes.entries()].filter(([k]) => k >= iso(E - 5 * 60e3));
  const older = [...s.minutes.entries()].filter(([k]) => k < iso(E - 5 * 60e3));
  rec('A reload that started before a poll does not overwrite the poll\'s minutes',
    last5.length === 5 && last5.every(([, v]) => v.v?.c.approved === 3) && older.every(([, v]) => v.v?.c.approved === 2),
    `last 5 minutes from the poll (3): ${last5.map(([, v]) => v.v?.c.approved).join(',')}; older minutes from the reload (2): ${[...new Set(older.map(([, v]) => v.v?.c.approved))].join(',')}`);
  s.apply(mk('full', E, 4), 4);
  rec('A newer reload replaces every minute', [...s.minutes.values()].every((v) => v.v?.c.approved === 4), `${s.minutes.size} minutes`);
  s.apply(mk('poll', E + 10 * 60e3, 5), 5);
  // Held after the poll at E + 10 min: the reload's minutes from E + 10 min - 24 h to E (1430), and the poll's 5 (E + 5 to
  // E + 10 min). E to E + 5 min was never written in this synthetic sequence.
  rec('Minutes older than 24 hours are dropped', s.minutes.size === 1435 && [...s.minutes.keys()].every((k) => k >= iso(E + 10 * 60e3 - 24 * 3600e3)), `${s.minutes.size} minutes held, oldest ${[...s.minutes.keys()].sort()[0]}`);

  // B. Live: four views (two read the rollups, two read the events). Full load, then polls every 2 s for 20 s while
  // the writer inserts 150 rows a second; 150 late events (10 minutes old) inserted at 6 s; a background reload
  // started at 8 s while polls go on. Then the writer stops, one last poll, and the state is compared with a fresh
  // full load: every minute, the totals, the percentiles, the coverage and the list must be equal.
  const views = [pageViews[0], pageViews[2], pageViews[5], pageViews[8]];
  const stopTicker = startHealthTicker(writer, await ctx.seedStartedAt());
  const w = startWriter(writer, 150);
  let seq = 0;
  const states = views.map(() => new ViewState());
  await Promise.all(views.map(async (v, i) => { const n = ++seq; const p = await runPage(api, v, { mode: 'full', sizes: true }); if (p.error) throw new Error(p.error); states[i].apply(p.response!, n); }));
  let lateMinutes: string[] = [];
  let opBeforeReload = 0;
  const reloadInfo: { view: string; keptFromNewerPolls: number }[] = [];
  let reloads: Promise<void>[] = [];
  const opLateCount = () => lateMinutes.reduce((a, k) => a + (states[0].minutes.get(k)?.v?.c.approved ?? 0), 0);
  for (let tick = 0; tick < 10; tick++) {
    const t = performance.now();
    if (tick === 3) {
      const before = Date.now() - 10 * 60e3;
      await w.batch(150, 10 * 60e3);
      lateMinutes = [...new Set([iso(Math.floor((before - 1000) / 60e3) * 60e3), iso(Math.floor(before / 60e3) * 60e3)])];
    }
    if (tick === 4) {
      opBeforeReload = opLateCount();
      reloads = views.map(async (v, i) => {
        const n = ++seq;
        const p = await runPage(api, v, { mode: 'full', sizes: true });
        if (p.error) throw new Error(p.error);
        // Minutes of this reload's last 5 that a poll started after it has already written
        const kept = [...states[i].minutes.entries()].filter(([k, h]) => k >= iso(Date.parse(p.response!.window[1]) - 5 * 60e3) && h.seq > n).length;
        states[i].apply(p.response!, n);
        reloadInfo.push({ view: v.name, keptFromNewerPolls: kept });
      });
    }
    await Promise.all(views.map(async (v, i) => { const n = ++seq; const p = await runPage(api, v, { mode: 'poll', sizes: true }); if (p.error) throw new Error(p.error); states[i].apply(p.response!, n); }));
    await sleep(Math.max(0, 2000 - (performance.now() - t)));
  }
  await Promise.all(reloads);
  w.stop(); stopTicker();
  await sleep(2500);
  await Promise.all(views.map(async (v, i) => { const n = ++seq; const p = await runPage(api, v, { mode: 'poll', sizes: true }); if (p.error) throw new Error(p.error); states[i].apply(p.response!, n); }));
  const opAfter = opLateCount();
  const late = (await admin.query(`SELECT count(*)::int AS n FROM ops_metrics.txn_event WHERE date_trunc('minute', event_time) = ANY($1::timestamptz[])
       AND message_class IN ('authorization', 'financial') AND outcome_class = 'approved'`, [lateMinutes])).rows[0].n;
  for (const [i, v] of views.entries()) {
    const fresh = new ViewState();
    const p = await runPage(api, v, { mode: 'full', sizes: true });
    fresh.apply(p.response!, 0);
    const keys = new Set([...states[i].minutes.keys(), ...fresh.minutes.keys()]);
    let diff = 0, sample = '';
    for (const k of keys) {
      const a = JSON.stringify(states[i].minutes.get(k)?.v ?? null), b = JSON.stringify(fresh.minutes.get(k)?.v ?? null);
      if (a !== b) { diff++; sample ||= `${k}: ${a.slice(0, 80)} vs ${b.slice(0, 80)}`; }
    }
    let cdiff = 0;
    for (const k of new Set([...states[i].coverage.keys(), ...fresh.coverage.keys()])) if (JSON.stringify(states[i].coverage.get(k)?.v ?? null) !== JSON.stringify(fresh.coverage.get(k)?.v ?? null)) cdiff++;
    const ta = states[i].totals(), tb = fresh.totals();
    const listA = states[i].list.map((x) => x.row.event_id).join(), listB = fresh.list.map((x) => x.row.event_id).join();
    rec(`Polls and reloads give the same minutes as a fresh full load: ${v.name}`, diff === 0, diff ? `${diff} minutes differ, e.g. ${sample}` : `${keys.size} minutes equal`);
    rec(`Same totals and window percentiles: ${v.name}`, JSON.stringify(ta) === JSON.stringify(tb), `${JSON.stringify(ta.counts)}, p50/p95/p99 ${ta.p50.toFixed(0)}/${ta.p95.toFixed(0)}/${ta.p99.toFixed(0)} ms`);
    rec(`Same minute coverage: ${v.name}`, cdiff === 0, `${cdiff} minutes differ of ${fresh.coverage.size}`);
    rec(`Same transaction list: ${v.name}`, listA === listB, `${states[i].list.length} rows`);
  }
  rec('Late events (10 minutes old) are missing from polls and appear after the reload', opBeforeReload + 150 === opAfter && opAfter === late,
    `operator view, approved in the late minutes: ${opBeforeReload} before the reload, ${opAfter} after (database ${late})`);
  rec('Information: minutes of the live reload already written by newer polls (kept, not overwritten)', true,
    reloadInfo.map((r) => `${r.view}: ${r.keptFromNewerPolls} of 5 minutes kept from newer polls`).join('; '));

  // C. The coverage function: a 5-minute window gives the same rows as 24 hours, on the minutes they share.
  const anchor = Date.parse((await admin.query(`SELECT v FROM bench.meta WHERE k = 'anchor'`)).rows[0].v);
  const cov = async (c: pg.PoolClient | pg.Pool, from: number, to: number) =>
    (await c.query(`SELECT minute, kafka_partition AS p, health_events AS he, had_drops AS d FROM ops_metrics.minute_coverage($1, $2) ORDER BY 1, 2`, [iso(from), iso(to)])).rows
      .map((r) => ({ m: (r.minute as Date).toISOString(), p: r.p, he: r.he, d: r.d }));
  const H = 3600e3, M = 60e3;
  const ends: [string, number][] = [
    ['window starts on the first drop minute (3 h ago)', anchor - 3 * H + 5 * M],
    ['window starts inside the 4-minute gap (6 h ago)', anchor - 6 * H + 2 * M + 5 * M],
    ['one hour before the seed anchor', anchor - H],
    ['now', Math.floor(Date.now() / M) * M + M],
  ];
  for (const [label, to] of ends) {
    const poll = await cov(admin, to - 5 * M, to);
    const full = (await cov(admin, to - 24 * H, to)).filter((r) => r.m >= iso(to - 5 * M));
    rec(`Coverage, 5 minutes equals 24 hours on the same minutes: ${label}`, JSON.stringify(poll) === JSON.stringify(full),
      `${poll.length} rows; partition 3: ${poll.filter((r) => r.p === 3).map((r) => `${r.he}${r.d ? '+drops' : ''}`).join(' ')}`);
  }
  const dropWin = await cov(admin, anchor - 3 * H, anchor - 3 * H + 5 * M);
  rec('Drops in the first minute of a 5-minute window are counted', dropWin.some((r) => r.p === 3 && r.m === iso(anchor - 3 * H) && r.d),
    dropWin.filter((r) => r.p === 3).map((r) => `${r.m.slice(11, 16)} ${r.d ? 'drops' : '-'}`).join(', '));

  // A 20-minute gap, longer than the 5-minute poll and the 15-minute lookback first proposed: conn-1 sends nothing
  // to partition 1 from T-22 min to T-2 min. Planted inside a transaction and rolled back.
  const T = anchor - H;
  const c = await admin.connect();
  try {
    await c.query('BEGIN');
    const del = await c.query(`DELETE FROM ops_metrics.instance_health WHERE instance_id = 'conn-1' AND kafka_partition = 1 AND sent_at >= $1 AND sent_at < $2`, [iso(T - 22 * M), iso(T - 2 * M)]);
    const poll = (await cov(c, T - 5 * M, T)).filter((r) => r.p === 1);
    const full = (await cov(c, T - 24 * H, T)).filter((r) => r.p === 1);
    const fullTail = full.filter((r) => r.m >= iso(T - 5 * M));
    const gapFull = full.filter((r) => r.m >= iso(T - 22 * M) && r.m < iso(T - 2 * M));
    rec('20-minute gap: the poll marks the gap minutes incomplete, like the 24-hour reload',
      JSON.stringify(poll) === JSON.stringify(fullTail) && poll.length === 5 && poll.slice(0, 3).every((r) => r.he === 0) && poll.slice(3).every((r) => r.he >= 10),
      `${del.rowCount} health events removed; poll, partition 1: ${poll.map((r) => r.he).join(' ')}; reload: same`);
    rec('20-minute gap: the 24-hour reload shows all 20 gap minutes incomplete', gapFull.length === 20 && gapFull.every((r) => r.he === 0), `${gapFull.filter((r) => r.he === 0).length} of ${gapFull.length} minutes at 0`);
  } finally { await c.query('ROLLBACK'); c.release(); }

  // Cost of the coverage query, as the API role
  const time = async (from: number, to: number) => {
    const xs: number[] = [];
    for (let i = 0; i < 12; i++) { const t = performance.now(); await scoped(api, { name: 'p', scope: 'platform' }, (cl) => cl.query(`SELECT minute, min(health_events), bool_or(had_drops) FROM minute_coverage($1, $2) GROUP BY 1`, [iso(from), iso(to)])); if (i >= 2) xs.push(performance.now() - t); }
    xs.sort((a, b) => a - b); return xs[Math.floor(xs.length / 2)];
  };
  const now = Date.now();
  const t5 = await time(now - 5 * M, now), t24 = await time(now - 24 * H, now);
  rec('Coverage for a 5-minute window costs less than for 24 hours', t5 < t24, `median ${t5.toFixed(1)} ms for 5 minutes, ${t24.toFixed(1)} ms for 24 hours (operator, all partitions)`);

  save('deltacheck', results);
  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed} passed, ${failed} failed`);
}

// ------------------------------------------------------------------------------------------------ partcheck
const TABLES = ['txn_event', 'instance_health', 'txn_rollup_1m', 'txn_rollup_lat_1m', 'txn_rollup_fam_1m'];

async function inTx<T>(pool: pg.Pool, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await pool.connect();
  try { await c.query('BEGIN'); return await fn(c); } finally { await c.query('ROLLBACK').catch(() => {}); c.release(); }
}
const err = async (p: Promise<unknown>) => p.then(() => 'allowed', (e) => (e as Error).message);
const partitions = async (c: pg.PoolClient, parent: string) =>
  (await c.query(`SELECT ch.relname FROM pg_inherits i JOIN pg_class ch ON ch.oid = i.inhrelid WHERE i.inhparent = $1::regclass ORDER BY 1`, [`ops_metrics.${parent}`])).rows.map((r) => r.relname as string);
const hourOf = (name: string) => { const s = name.slice(-10); return Date.UTC(+s.slice(0, 4), +s.slice(4, 6) - 1, +s.slice(6, 8), +s.slice(8, 10)); };

export async function partcheck(ctx: { api: pg.Pool; admin: pg.Pool; writer: pg.Pool; save: (n: string, d: unknown) => void }) {
  const { api, admin, writer, save } = ctx;
  const { results, rec } = recorder();

  // 1. The ingest role runs upkeep on all five tables without owning them
  const own = (await admin.query(`SELECT c.relname, r.rolname FROM pg_class c JOIN pg_roles r ON r.oid = c.relowner JOIN pg_namespace n ON n.oid = c.relnamespace
                                   WHERE n.nspname = 'ops_metrics' AND c.relname = ANY($1)`, [TABLES])).rows;
  rec('The five partitioned tables are owned by ops_owner, not by the ingest role', own.length === 5 && own.every((r) => r.rolname === 'ops_owner'), own.map((r) => `${r.relname}: ${r.rolname}`).join(', '));
  for (const t of TABLES) {
    const r = await inTx(writer, async (c) => {
      const made = (await c.query(`SELECT ensure_hourly_partitions($1::regclass, now() + interval '7 hours', now() + interval '8 hours') AS n`, [t])).rows[0].n;
      const gone = (await c.query(`SELECT drop_hourly_partitions_before($1::regclass, now() - interval '24 hours') AS n`, [t])).rows[0].n;
      const owner = (await c.query(`SELECT DISTINCT r.rolname FROM pg_inherits i JOIN pg_class ch ON ch.oid = i.inhrelid JOIN pg_roles r ON r.oid = ch.relowner WHERE i.inhparent = $1::regclass`, [`ops_metrics.${t}`])).rows.map((x) => x.rolname);
      return { made, gone, owner };
    }).catch((e) => ({ error: (e as Error).message }));
    rec(`Ingest role creates and drops partitions: ${t}`, !('error' in r) && r.made >= 1, JSON.stringify(r));
  }
  const p0 = await inTx(admin, (c) => partitions(c, 'txn_event'));
  const direct = await err(inTx(writer, (c) => c.query(`DROP TABLE ops_metrics.${p0[0]}`)));
  rec('The ingest role cannot drop a partition directly (it does not own it)', direct.includes('must be owner'), direct);

  // 2. Allowlist, privileges and guards
  rec('Upkeep refuses a table outside the allowlist (vendor_link)', (await err(writer.query(`SELECT ensure_hourly_partitions('vendor_link', now(), now())`))).includes('not allowed'), await err(writer.query(`SELECT ensure_hourly_partitions('vendor_link', now(), now())`)));
  await admin.query(`CREATE TABLE IF NOT EXISTS ops_metrics.bench_scratch (t timestamptz) PARTITION BY RANGE (t); ALTER TABLE ops_metrics.bench_scratch OWNER TO ops_owner`);
  const scratch = await err(writer.query(`SELECT drop_hourly_partitions_before('ops_metrics.bench_scratch', now() - interval '25 hours')`));
  await admin.query(`DROP TABLE ops_metrics.bench_scratch`);
  rec('Upkeep refuses another partitioned table owned by ops_owner', scratch.includes('not allowed'), scratch);
  const apiCall = await err(api.query(`SELECT ops_metrics.drop_hourly_partitions_before('txn_event', now() - interval '25 hours')`));
  rec('The API role cannot run upkeep', apiCall.includes('permission denied'), apiCall);
  for (const [label, cutoff] of [['now', `now()`], ['23 hours ago', `now() - interval '23 hours'`], ['23 h 59 min ago', `now() - interval '23 hours 59 minutes'`]]) {
    const m = await err(inTx(writer, (c) => c.query(`SELECT drop_hourly_partitions_before('txn_event', ${cutoff})`)));
    rec(`Drop refuses a cutoff newer than 24 hours: ${label}`, m.includes('refusing'), m);
  }
  const ok24 = await err(inTx(writer, (c) => c.query(`SELECT drop_hourly_partitions_before('txn_event', now() - interval '24 hours')`)));
  rec('Drop accepts a cutoff of exactly 24 hours ago', ok24 === 'allowed', ok24);
  const big = await err(inTx(writer, (c) => c.query(`SELECT ensure_hourly_partitions('txn_event', now(), now() + interval '49 hours')`)));
  rec('Ensure refuses more than 48 partitions in one call', big.includes('refusing'), big);

  // 3. Session time zone. In each zone, in a transaction that is rolled back: drop with cutoff now() - 24 h must drop
  // exactly the partitions whose UTC hour ended by the cutoff, and a new partition's bounds must match its name.
  // The first version of the drop function is run the same way (as a temporary function) for comparison.
  const oldDrop = `CREATE FUNCTION pg_temp.old_drop(p_parent regclass, p_cutoff timestamptz) RETURNS integer LANGUAGE plpgsql AS $$
    DECLARE child record; hour_at timestamptz; dropped integer := 0;
    BEGIN
      FOR child IN SELECT c.relname FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid WHERE i.inhparent = p_parent LOOP
        hour_at := to_timestamp(right(child.relname, 10), 'YYYYMMDDHH24') AT TIME ZONE 'UTC';
        IF hour_at + interval '1 hour' <= p_cutoff THEN EXECUTE format('DROP TABLE ops_metrics.%I', child.relname); dropped := dropped + 1; END IF;
      END LOOP;
      RETURN dropped;
    END $$`;
  for (const tz of ['UTC', 'America/Chicago', 'Asia/Kolkata']) {
    for (const version of ['current', 'first'] as const) {
      const pool = version === 'current' ? writer : admin;
      const r = await inTx(pool, async (c) => {
        await c.query(`SELECT set_config('TimeZone', $1, true)`, [tz]);
        if (version === 'first') await c.query(oldDrop);
        const cutoff = (await c.query(`SELECT extract(epoch FROM now() - interval '24 hours') * 1000 AS ms`)).rows[0].ms as number;
        let wrongKept = 0, wrongDropped = 0, expected = 0;
        for (const t of version === 'current' ? TABLES : ['txn_event']) {
          const before = await partitions(c, t);
          if (version === 'current') await c.query(`SELECT drop_hourly_partitions_before($1::regclass, now() - interval '24 hours')`, [t]);
          else await c.query(`SELECT pg_temp.old_drop($1::regclass, now() - interval '24 hours')`, [`ops_metrics.${t}`]);
          const after = new Set(await partitions(c, t));
          for (const p of before) {
            const shouldDrop = hourOf(p) + 3600e3 <= cutoff;
            if (shouldDrop) expected++;
            if (shouldDrop && after.has(p)) wrongKept++;
            if (!shouldDrop && !after.has(p)) wrongDropped++;
          }
        }
        let boundsOk = true, bound = '';
        if (version === 'current') {
          await c.query(`SELECT ensure_hourly_partitions('txn_event', now() + interval '9 hours', now() + interval '9 hours')`);
          await c.query(`SELECT set_config('TimeZone', 'UTC', true)`);
          const parts = await partitions(c, 'txn_event');
          const newest = parts[parts.length - 1];
          bound = (await c.query(`SELECT pg_get_expr(relpartbound, oid) AS b FROM pg_class WHERE relname = $1`, [newest])).rows[0].b;
          const h = new Date(hourOf(newest)).toISOString().slice(0, 13).replace('T', ' ');
          boundsOk = bound.includes(`FROM ('${h}:00:00+00')`);
        }
        return { expected, wrongKept, wrongDropped, boundsOk, bound };
      });
      const ok = r.wrongKept === 0 && r.wrongDropped === 0 && r.boundsOk;
      const detail = `should drop ${r.expected}, kept by mistake ${r.wrongKept}, dropped inside the 24 h window ${r.wrongDropped}${version === 'current' ? `; new partition ${r.bound}` : ''}`;
      if (version === 'current') rec(`Session time zone ${tz}: drop and create are correct`, ok, detail);
      else rec(`First version, for comparison, in ${tz} (expected to be wrong outside UTC)`, true, `${ok ? 'correct' : 'WRONG'}: ${detail}`);
    }
  }

  // 4. Lock timeout. A page query holds its lock on txn_event; upkeep must give up after about 1 s, and a query that
  // arrives while upkeep waits must not wait longer than that.
  for (const action of ['create', 'drop'] as const) {
    const reader = await api.connect();
    try {
      await reader.query('BEGIN READ ONLY');
      await reader.query(`SELECT set_config('app.scope', 'platform', true)`);
      await reader.query(`SELECT count(*) FROM txn_event WHERE event_time > now() - interval '1 minute'`);
      const t = performance.now();
      const upkeep = err(inTx(writer, (c) => c.query(action === 'create'
        ? `SELECT ensure_hourly_partitions('txn_event', now() + interval '10 hours', now() + interval '10 hours')`
        : `SELECT drop_hourly_partitions_before('txn_event', now() - interval '24 hours')`))).then((m) => ({ m, ms: performance.now() - t }));
      await sleep(200);
      const t2 = performance.now();
      await scoped(api, { name: 'p', scope: 'platform' }, (c) => c.query(`SELECT count(*) FROM txn_event WHERE event_time > now() - interval '1 minute'`));
      const otherMs = performance.now() - t2;
      const u = await upkeep;
      rec(`Lock timeout (${action}): upkeep gives up while a page query holds the table`, u.m.includes('lock timeout'), `${u.m} after ${u.ms.toFixed(0)} ms`);
      rec(`Lock timeout (${action}): a query arriving meanwhile waits about 1 s at most`, otherMs < 1500, `${otherMs.toFixed(0)} ms`);
    } finally { await reader.query('ROLLBACK'); reader.release(); }
  }

  save('partcheck', results);
  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed} passed, ${failed} failed`);
}
