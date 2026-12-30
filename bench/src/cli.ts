import { mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';
import { makePool, scoped, type View } from './db.ts';
import { bucketValue } from '../../contract/src/histogram.ts';
import { isRollup, percentilesFromHistograms, rollupEligible, runPage, statements, windowNow, type Mode, type PageTiming, type QName, type Variant } from '../../api/src/queries.ts';
import { startHealthTicker, startWriter } from './background.ts';
import { pct, summary, ms } from './stats.ts';
import { pageViews, soakViews, tenantViews } from './views.ts';
import { ViewState } from '../../console/src/merge.ts';
import { deltacheck, partcheck } from './checks3.ts';

const resultsDir = fileURLToPath(new URL('../results/', import.meta.url));
mkdirSync(resultsDir + 'plans', { recursive: true });
const [cmd = 'help', ...rest] = process.argv.slice(2);
const flag = (name: string, d: string) => { const i = rest.indexOf(`--${name}`); return i >= 0 ? rest[i + 1] : d; };
const variant = (flag('variant', 'exact')) as Variant;
const stamp = () => new Date().toISOString().replace(/[:.]/g, '-');
const save = (name: string, data: unknown) => writeFileSync(`${resultsDir}${name}-${stamp()}.json`, JSON.stringify(data, null, 1));

// Measurement runs lift the role's 5 s statement timeout so slow queries show their real duration.
process.env.BENCH_STATEMENT_TIMEOUT ??= flag('timeout-ms', '60000');
const api = makePool('api', 24);
const admin = makePool('admin', 4);
const writer = makePool('writer', 4);

async function windowInfo() {
  const [a, b] = windowNow();
  const r = await admin.query(
    `SELECT (SELECT count(*) FROM ops_metrics.txn_event WHERE event_time >= $1 AND event_time < $2)::int AS rows,
            (SELECT v FROM bench.meta WHERE k = 'anchor') AS anchor`, [a, b]);
  const ageMin = (Date.now() - new Date(r.rows[0].anchor).getTime()) / 60000;
  return { window: [a, b], rowsInWindow: r.rows[0].rows as number, seedAnchor: r.rows[0].anchor as string, seedAgeMin: Math.round(ageMin * 10) / 10 };
}

// A window that ends at the last minute finished at least 10 s ago, so no row inside it is still arriving. The checks that compare
// two reads of the same data need it when the database receives live traffic (the product stack); on the static benchmark
// database it only drops the current minute.
function stableWindow(): [string, string] {
  const end = Math.floor((Date.now() - 10000) / 60000) * 60000;
  return [new Date(end - 24 * 3600e3).toISOString(), new Date(end).toISOString()];
}

// The seeded instances' start time (anchor - 30 h). The health ticker keeps sending for the same instance runs.
async function seedStartedAt(): Promise<string> {
  const r = await admin.query(`SELECT (v::timestamptz - interval '30 hours') AS s FROM bench.meta WHERE k = 'anchor'`);
  return (r.rows[0].s as Date).toISOString();
}

// ---------------------------------------------------------------------------------------------- checks
async function checks() {
  const results: { check: string; ok: boolean; detail: string }[] = [];
  const rec = (check: string, ok: boolean, detail: string) => { results.push({ check, ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${check}: ${detail}`); };
  const roles = await admin.query(`SELECT rolname, rolsuper, rolbypassrls FROM pg_roles WHERE rolname IN ('ops_api','ops_writer','ops_owner')`);
  rec('API role is not a superuser and has no BYPASSRLS',
    roles.rows.filter((r) => r.rolname === 'ops_api').every((r) => !r.rolsuper && !r.rolbypassrls), JSON.stringify(roles.rows.find((r) => r.rolname === 'ops_api')));
  const me = await api.query('SELECT current_user, (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) AS su');
  rec('Connections run as ops_api', me.rows[0].current_user === 'ops_api' && !me.rows[0].su, JSON.stringify(me.rows[0]));

  const total = (await admin.query('SELECT count(*)::int n FROM ops_metrics.txn_event')).rows[0].n;
  const noScope = await scoped(api, null, (c) => c.query('SELECT count(*)::int n FROM txn_event'));
  rec('Query without scope returns zero rows (R-SEC-02)', noScope.rows[0].n === 0, `${noScope.rows[0].n} rows`);
  const plat = await scoped(api, { name: 'p', scope: 'platform' }, (c) => c.query('SELECT count(*)::int n FROM txn_event'));
  rec('Platform scope sees every row, including events with no tenant', plat.rows[0].n === total, `${plat.rows[0].n} of ${total}`);
  const t10 = (await admin.query(`SELECT count(*)::int n FROM ops_metrics.txn_event WHERE tenant_id = 't10'`)).rows[0].n;
  const own = await scoped(api, { name: 't', scope: 'tenant', tenant: 't10' }, (c) => c.query('SELECT count(*)::int n FROM txn_event'));
  rec('Tenant t10 sees exactly its own rows', own.rows[0].n === t10, `${own.rows[0].n} of ${t10}`);
  const cross = await scoped(api, { name: 't', scope: 'tenant', tenant: 't10' }, (c) => c.query(`SELECT count(*)::int n FROM txn_event WHERE tenant_id = 't01'`));
  rec('Tenant t10 asking directly for t01 gets zero rows', cross.rows[0].n === 0, `${cross.rows[0].n} rows`);
  const nul = await scoped(api, { name: 't', scope: 'tenant', tenant: 't10' }, (c) => c.query('SELECT count(*)::int n FROM txn_event WHERE tenant_id IS NULL'));
  rec('Tenant scope never sees events with no tenant', nul.rows[0].n === 0, `${nul.rows[0].n} rows`);

  // A pooled connection must not carry one request's tenant into the next (SET LOCAL semantics)
  const one = makePool('api', 1);
  await scoped(one, { name: 't', scope: 'tenant', tenant: 't10' }, (c) => c.query('SELECT 1'));
  const leak = await scoped(one, null, (c) => c.query('SELECT count(*)::int n FROM txn_event'));
  rec('Scope does not leak through a reused pooled connection', leak.rows[0].n === 0, `${leak.rows[0].n} rows on the same connection`);
  await one.end();

  // Every table, without scope, on a connection that has held a tenant scope before (the setting is then '', not NULL)
  const one2 = makePool('api', 1);
  await scoped(one2, { name: 't', scope: 'tenant', tenant: 't10' }, (c) => c.query('SELECT 1'));
  for (const t of ['txn_event', 'source_registry', 'vendor_link', 'instance_health', 'txn_rollup_1m', 'txn_rollup_lat_1m', 'txn_rollup_fam_1m', 'txn_rollup_wide_1m']) {
    const n = await scoped(one2, null, (c) => c.query(`SELECT count(*)::int n FROM ${t}`)).then((r) => r.rows[0].n, () => -1);
    if (n === -1 && t.startsWith('txn_rollup')) continue; // that rollup table is not built
    rec(`No scope on a reused connection returns zero rows: ${t}`, n === 0, `${n} rows`);
  }
  await one2.end();

  const w = await api.query('INSERT INTO txn_event (event_id, event_time, instance_id, mti, message_class, outcome_code, outcome_class) VALUES (gen_random_uuid(), now(), \'x\', \'0200\', \'financial\', \'00\', \'approved\')').then(() => 'allowed', (e) => (e as Error).message);
  rec('API role cannot write', w !== 'allowed', String(w));

  const ih = await scoped(api, { name: 't', scope: 'tenant', tenant: 't10' }, (c) => c.query('SELECT count(*)::int n FROM instance_health'));
  rec('Tenant cannot read instance_health directly', ih.rows[0].n === 0, `${ih.rows[0].n} rows`);
  const cov = await scoped(api, { name: 't', scope: 'tenant', tenant: 't10' }, (c) => c.query(`SELECT count(*)::int n FROM minute_coverage(now() - interval '24 hours', now())`));
  rec('Tenant can read minute coverage through the function', cov.rows[0].n > 0, `${cov.rows[0].n} minute and partition rows`);
  const covCols = await scoped(api, { name: 't', scope: 'tenant', tenant: 't10' }, (c) => c.query(`SELECT * FROM minute_coverage(now() - interval '5 minutes', now()) LIMIT 1`));
  rec('Coverage function returns minute-level fields only', covCols.fields.map((f) => f.name).join(',') === 'minute,kafka_partition,health_events,had_drops', covCols.fields.map((f) => f.name).join(','));
  const vl = await scoped(api, { name: 't', scope: 'tenant', tenant: 't10' }, (c) => c.query('SELECT vendor_id FROM vendor_link'));
  const reg = await scoped(api, { name: 't', scope: 'tenant', tenant: 't10' }, (c) => c.query('SELECT vendor_id FROM source_registry'));
  rec('Tenant sees only its own vendor link and registry row', vl.rows.length === 1 && reg.rows.length === 1 && vl.rows[0].vendor_id === reg.rows[0].vendor_id, `vendor_link ${JSON.stringify(vl.rows)}, registry ${JSON.stringify(reg.rows)}`);

  // Coverage finds the gap and the drops planted by the seed
  // Completed minutes of the seeded period only: the newest minute is still in progress (judged on events due so far)
  const anchor = (await admin.query(`SELECT v FROM bench.meta WHERE k = 'anchor'`)).rows[0].v as string;
  const part = await scoped(api, { name: 'p', scope: 'platform' }, (c) => c.query(
    `SELECT count(*) FILTER (WHERE health_events < 10)::int AS short, count(*) FILTER (WHERE had_drops)::int AS drops
       FROM minute_coverage($1::timestamptz - interval '24 hours' + interval '1 minute', $1::timestamptz, 3::smallint)`, [anchor]));
  rec('Coverage finds the seeded gap (4 minutes) and drop minutes (2)', part.rows[0].short === 4 && part.rows[0].drops === 2, JSON.stringify(part.rows[0]));

  // Query results equal a direct count on the events, for every page view
  for (const view of pageViews) {
    const win = stableWindow();
    const st = statements(view, win, 'rollup2');
    const rows = await scoped(api, view, (c) => c.query(st.q1![0].text, st.q1![0].values));
    const sum = rows.rows.reduce((a, r) => a + r.n, 0);
    const where = [view.tenant && `tenant_id = '${view.tenant}'`, view.vendor && `vendor_id = '${view.vendor}'`, view.family && `family = '${view.family}'`,
      view.minLatency !== undefined && `latency_ms >= ${view.minLatency}`, view.outcomeClass && `outcome_class = '${view.outcomeClass}'`].filter(Boolean).join(' AND ');
    const direct = (await admin.query(`SELECT count(*)::int n FROM ops_metrics.txn_event WHERE event_time >= $1 AND event_time < $2
      AND message_class IN ('authorization','financial')${where ? ' AND ' + where : ''}`, win)).rows[0].n;
    rec(`Page count matches the events: ${view.name}`, sum === direct, `${sum} vs ${direct}`);
  }
  save('checks', results);
  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed} passed, ${failed} failed`);
}

// ------------------------------------------------------------------------------------------------ page
// One viewer at a time. For each view: the first load (24 hours) and the poll (last 5 minutes), each 30 timed runs
// after warm-up. Targets fixed before measuring (third review): first load p95 under 1 s for views filtered only by
// tenant or vendor; poll p95 under 250 ms for every view. --only 0,1,2 picks views by index.
async function page() {
  const runs = Number(flag('runs', '30')), warm = Number(flag('warmup', '5'));
  const only = flag('only', '');
  const views = only ? only.split(',').map((i) => pageViews[Number(i)]) : pageViews;
  const stopTicker = startHealthTicker(writer, await seedStartedAt());
  const out: unknown[] = [];
  const before = await windowInfo();
  console.log(`variant=${variant} runs=${runs} warmup=${warm} rowsInWindow=${before.rowsInWindow} seedAge=${before.seedAgeMin} min\n`);
  const row = (label: string, xs: number[]) => `${label.padEnd(8)} p50 ${ms(pct(xs, 0.5)).padStart(6)}  p95 ${ms(pct(xs, 0.95)).padStart(6)}  max ${ms(Math.max(...xs)).padStart(6)} ms`;
  for (const view of views) {
    const res: Record<string, unknown> = { view, variant, rollup: rollupEligible(view) };
    for (const mode of ['full', 'poll'] as Mode[]) {
      for (let i = 0; i < warm; i++) await runPage(api, view, variant, mode);
      const pages: PageTiming[] = [];
      for (let i = 0; i < runs; i++) pages.push(await runPage(api, view, variant, mode));
      const ok = pages.filter((p) => !p.error), errs = pages.filter((p) => p.error);
      const names = Object.keys(ok[0]?.parts ?? {});
      const target = mode === 'poll' ? 250 : rollupEligible(view) ? 1000 : undefined;
      const p95 = pct(ok.map((p) => p.total), 0.95);
      const verdict = target === undefined ? 'no target (known exception)' : p95 < target ? `met (< ${target} ms)` : `MISSED (target < ${target} ms)`;
      console.log(`== ${view.name}, ${mode === 'full' ? 'first load (24 h)' : 'poll (5 min)'}  ${ok.length} ok, ${errs.length} errors${errs[0] ? ': ' + errs[0].error : ''}; ${verdict}`);
      console.log('  ' + row('page', ok.map((p) => p.total)) + `   response ${Math.round(pct(ok.map((p) => p.jsonBytes!), 0.5) / 1024)} KB JSON, ${Math.round(pct(ok.map((p) => p.gzipBytes!), 0.5) / 1024)} KB gzip`);
      for (const q of names) console.log('  ' + row(q, ok.map((p) => p.parts[q])) + `   rows ${ok[0]?.rows[q]}`);
      res[mode] = { runs: ok.length, errors: errs.length, errorSample: errs[0]?.error, target, verdict, page: summary(ok.map((p) => p.total)),
        jsonBytes: pct(ok.map((p) => p.jsonBytes!), 0.5), gzipBytes: pct(ok.map((p) => p.gzipBytes!), 0.5),
        queries: Object.fromEntries(names.map((q) => [q, { ...summary(ok.map((p) => p.parts[q])), rows: ok[0]?.rows[q] }])) };
    }
    console.log();
    out.push(res);
  }
  const after = await windowInfo();
  save(`page3-${variant}`, { variant, runs, warmup: warm, before, after, views: out });
  stopTicker();
}

// ---------------------------------------------------------------------------------------------- serial
// Diagnosis only: each query of the page run alone, so its own cost can be told apart from contention
// between the five parallel queries.
async function serial() {
  const runs = Number(flag('runs', '10'));
  const stopTicker = startHealthTicker(writer, await seedStartedAt());
  const out: unknown[] = [];
  for (const view of pageViews) {
    const names = Object.keys(statements(view, windowNow(), variant)) as QName[];
    const times: Record<string, number[]> = Object.fromEntries(names.map((n) => [n, []]));
    for (let r = 0; r < runs + 2; r++) {
      const st = statements(view, windowNow(), variant);
      for (const n of names) {
        const t = performance.now();
        try { await scoped(api, view, async (c) => { await c.query("SELECT set_config('statement_timeout', $1, true)", [process.env.BENCH_STATEMENT_TIMEOUT]); for (const s of st[n]!) await c.query(s.text, s.values); }); } catch (e) { console.log(n, (e as Error).message); }
        if (r >= 2) times[n].push(performance.now() - t);
      }
    }
    console.log(`== ${view.name} (each query alone, ${runs} runs)  ` + names.map((n) => `${n} p50 ${ms(pct(times[n], 0.5))} max ${ms(Math.max(...times[n]))}`).join(' | '));
    out.push({ view: view.name, variant, alone: Object.fromEntries(names.map((n) => [n, summary(times[n])])) });
  }
  save(`serial-${variant}`, out);
  stopTicker();
}

// ----------------------------------------------------------------------------------------- rollupcheck
// The rollup must agree with the events: same groups, same counts, same histograms, same percentiles.
async function rollupcheck() {
  const out: { check: string; ok: boolean; detail: string }[] = [];
  const rec = (check: string, ok: boolean, detail: string) => { out.push({ check, ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${check}: ${detail}`); };
  const split = variant === 'rollup2';
  const cntT = split ? 'txn_rollup_1m' : 'txn_rollup_wide_1m', latT = split ? 'txn_rollup_lat_1m' : 'txn_rollup_wide_1m';
  const H = Array.from({ length: 62 }, (_, i) => `h${i}`);
  console.log(`rollup variant: ${variant} (counts: ${cntT}, histograms: ${latT})`);
  const maxMin = (await admin.query(`SELECT date_trunc('minute', max(event_time)) AS m FROM ops_metrics.txn_event`)).rows[0].m;
  const agg = `SELECT date_trunc('minute', event_time) AS minute, coalesce(tenant_id, '~none') AS tenant_id, vendor_id, message_class, outcome_class, count(*)::int AS n
                 FROM ops_metrics.txn_event WHERE event_time < $1 GROUP BY 1, 2, 3, 4, 5`;
  const mism = await admin.query(`SELECT count(*)::int AS groups_events, (SELECT count(*)::int FROM ops_metrics.${cntT} WHERE minute < $1) AS groups_rollup,
      count(*) FILTER (WHERE e.n IS DISTINCT FROM r.n)::int AS mismatched
      FROM (${agg}) e FULL JOIN (SELECT * FROM ops_metrics.${cntT} WHERE minute < $1) r USING (minute, tenant_id, vendor_id, message_class, outcome_class)`, [maxMin]);
  const m = mism.rows[0];
  rec('Rollup groups and counts equal the events', m.mismatched === 0 && m.groups_events === m.groups_rollup, JSON.stringify(m));
  const tot = await admin.query(`SELECT (SELECT count(*)::int FROM ops_metrics.txn_event WHERE event_time < $1) AS events, (SELECT sum(n)::int FROM ops_metrics.${cntT} WHERE minute < $1) AS rollup`, [maxMin]);
  rec('Total count equals total events', tot.rows[0].events === tot.rows[0].rollup, JSON.stringify(tot.rows[0]));
  const classFilter = split ? `AND e.message_class IN ('authorization', 'financial')` : '';
  const hist = await admin.query(`SELECT
      (SELECT array_agg(c ORDER BY b) FROM (SELECT g.b, count(e.*) AS c FROM generate_series(0, 61) g(b)
         LEFT JOIN ops_metrics.txn_event e ON e.latency_ms IS NOT NULL AND e.event_time < $1 ${classFilter}
          AND width_bucket(ln(greatest(e.latency_ms, 1)::float8), 0, ln(30000::float8), 60) = g.b GROUP BY g.b) x) AS from_events,
      (SELECT ARRAY[${H.map((h) => `sum(${h})`).join(', ')}] FROM ops_metrics.${latT} WHERE minute < $1) AS from_rollup`, [maxMin]);
  const ha = hist.rows[0].from_events.map(Number), hb = hist.rows[0].from_rollup.map(Number);
  rec('Histogram totals equal, bucket by bucket', ha.length === 62 && ha.every((x: number, i: number) => x === hb[i]), `${ha.reduce((x: number, y: number) => x + y, 0)} latencies in 62 buckets`);
  if (split) {
    const lg = await admin.query(`SELECT count(*)::int AS groups_events, (SELECT count(*)::int FROM ops_metrics.txn_rollup_lat_1m WHERE minute < $1) AS groups_rollup,
        count(*) FILTER (WHERE e.n IS DISTINCT FROM r.n OR e.n IS NULL OR r.n IS NULL)::int AS mismatched
        FROM (SELECT date_trunc('minute', event_time) AS minute, coalesce(tenant_id, '~none') AS tenant_id, vendor_id, message_class, count(*) FILTER (WHERE latency_ms IS NOT NULL)::int AS n
                FROM ops_metrics.txn_event WHERE event_time < $1 AND message_class IN ('authorization', 'financial') GROUP BY 1, 2, 3, 4) e
        FULL JOIN (SELECT * FROM ops_metrics.txn_rollup_lat_1m WHERE minute < $1) r USING (minute, tenant_id, vendor_id, message_class)`, [maxMin]);
    rec('Histogram table groups and counts equal the events', lg.rows[0].mismatched === 0 && lg.rows[0].groups_events === lg.rows[0].groups_rollup, JSON.stringify(lg.rows[0]));
    const fg = await admin.query(`SELECT count(*)::int AS groups_events, (SELECT count(*)::int FROM ops_metrics.txn_rollup_fam_1m WHERE minute < $1) AS groups_rollup,
        count(*) FILTER (WHERE e.n IS DISTINCT FROM r.n)::int AS mismatched
        FROM (SELECT date_trunc('minute', event_time) AS minute, coalesce(tenant_id, '~none') AS tenant_id, vendor_id, coalesce(family, '~none') AS family, outcome_class, count(*)::int AS n
                FROM ops_metrics.txn_event WHERE event_time < $1 AND message_class IN ('authorization', 'financial') GROUP BY 1, 2, 3, 4, 5) e
        FULL JOIN (SELECT * FROM ops_metrics.txn_rollup_fam_1m WHERE minute < $1) r USING (minute, tenant_id, vendor_id, family, outcome_class)`, [maxMin]);
    rec('Family rollup groups and counts equal the events (authorization and financial)', fg.rows[0].mismatched === 0 && fg.rows[0].groups_events === fg.rows[0].groups_rollup, JSON.stringify(fg.rows[0]));
    // Page level: the family breakdown and the other breakdowns from the rollups equal the ones from the events
    for (const view of pageViews.filter(rollupEligible)) {
      const win = stableWindow();
      const [r, e] = await Promise.all([runPage(api, view, 'rollup2', 'full', win), runPage(api, view, 'exact', 'full', win)]);
      const a = r.response!.breakdowns, b = e.response!.breakdowns;
      const norm = (x: unknown) => JSON.stringify(x, (_k, v) => (v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort()) : v));
      const famOk = norm(a.family) === norm(b.family);
      // 'exact' reads the events for the same view: the family breakdown must be the same from both paths.
      rec(`Family breakdown from the rollup equals the events: ${view.name}`, famOk, famOk ? `${Object.keys(a.family).length} families` : `${norm(a.family).slice(0, 200)} vs ${norm(b.family).slice(0, 200)}`);
      const rest = (x: typeof a) => norm({ vendor: x.vendor, outcome: x.outcome, messageClass: x.messageClass, tenant: x.tenant });
      rec(`Vendor, outcome, message-class and tenant breakdowns from the rollup equal the events: ${view.name}`, rest(a) === rest(b), rest(a) === rest(b) ? 'equal' : `${rest(a).slice(0, 200)} vs ${rest(b).slice(0, 200)}`);
      const net = a.messageClass.network;
      rec(`Rollup breakdowns exclude network messages: ${view.name}`, net === undefined, net ? JSON.stringify(net) : 'no network row');
    }
  }
  // Page level: counts and percentiles through the API role, rollup against exact
  for (const view of pageViews.filter(rollupEligible)) {
    const win = stableWindow();
    const ex = statements(view, win, 'exact'), ro = statements(view, win, variant);
    const [q1e, q1r, q2e, q2r] = await Promise.all([
      scoped(api, view, (c) => c.query(ex.q1![0].text, ex.q1![0].values)), scoped(api, view, (c) => c.query(ro.q1![0].text, ro.q1![0].values)),
      scoped(api, view, (c) => c.query(ex.q2![0].text, ex.q2![0].values)), scoped(api, view, (c) => c.query(ro.q2![0].text, ro.q2![0].values))]);
    const same = q1e.rows.length === q1r.rows.length && q1e.rows.every((r, i) => r.n === q1r.rows[i].n && String(r.minute) === String(q1r.rows[i].minute) && r.outcome_class === q1r.rows[i].outcome_class);
    rec(`Page counts per minute and outcome class equal: ${view.name}`, same, `${q1e.rows.length} groups`);
    const head = q2e.rows.find((r) => r.minute === null);
    const pr = percentilesFromHistograms(q2r.rows as never).window;
    const err = (x: number, y: number) => `${(Math.abs(x - y) / y * 100).toFixed(1)}%`;
    rec(`Whole-window percentiles from the rollup are close to exact: ${view.name}`,
      [pr.p50 / head.p[0], pr.p95 / head.p[1], pr.p99 / head.p[2]].every((r) => Math.abs(r - 1) < 0.1),
      `p50 ${head.p[0].toFixed(0)} vs ${pr.p50.toFixed(0)} (${err(pr.p50, head.p[0])}), p95 ${head.p[1].toFixed(0)} vs ${pr.p95.toFixed(0)} (${err(pr.p95, head.p[1])}), p99 ${head.p[2].toFixed(0)} vs ${pr.p99.toFixed(0)} (${err(pr.p99, head.p[2])})`);
    if (view.scope === 'tenant') {
      const other = view.tenant === 't01' ? 't02' : 't01';
      for (const t of split ? [cntT, latT, 'txn_rollup_fam_1m'] : [cntT]) {
        const x = await scoped(api, { ...view, tenant: other }, (c) => c.query(`SELECT count(*)::int AS n FROM ${t} WHERE tenant_id = '${view.tenant}'`));
        rec(`Row-level security on ${t}: tenant ${other} reads nothing of ${view.tenant}`, x.rows[0].n === 0, `${x.rows[0].n}`);
      }
    }
  }
  for (const t of split ? [cntT, latT, 'txn_rollup_fam_1m'] : [cntT]) {
    const one = makePool('api', 1);
    await scoped(one, { name: 't', scope: 'tenant', tenant: 't10' }, (c) => c.query('SELECT 1'));
    const nos = await scoped(one, null, (c) => c.query(`SELECT count(*)::int n FROM ${t}`));
    rec(`${t} without scope, on a reused connection, returns zero rows`, nos.rows[0].n === 0, `${nos.rows[0].n}`);
    await one.end();
  }
  save(`rollupcheck-${variant}`, out);
  console.log(`\n${out.filter((r) => r.ok).length} passed, ${out.filter((r) => !r.ok).length} failed`);
}

// -------------------------------------------------------------------------------------------- accuracy
async function accuracy() {
  const out: unknown[] = [];
  for (const view of pageViews) {
    const win = windowNow();
    const ex = statements(view, win, 'exact').q2[0];
    const hi = statements(view, win, 'hist').q2[0];
    const [e, h] = await Promise.all([scoped(api, view, (c) => c.query(ex.text, ex.values)), scoped(api, view, (c) => c.query(hi.text, hi.values))]);
    const exact = new Map<string, { p: number[]; n: number }>(e.rows.map((r) => [String(r.minute), { p: r.p, n: r.n }]));
    const errs: Record<string, number[]> = { p50: [], p95: [], p99: [] };
    const big: Record<string, number[]> = { p50: [], p95: [], p99: [] };
    let headline: Record<string, string> = {};
    for (const r of h.rows) {
      const x = exact.get(String(r.minute));
      if (!x) continue;
      const hv = [bucketValue(r.b50), bucketValue(r.b95), bucketValue(r.b99)];
      ['p50', 'p95', 'p99'].forEach((k, i) => {
        const err = Math.abs(hv[i] - x.p[i]) / x.p[i];
        if (r.minute === null) headline[k] = `exact ${x.p[i].toFixed(0)} ms, histogram ${hv[i].toFixed(0)} ms, error ${(err * 100).toFixed(1)}%`;
        else { errs[k].push(err); if (x.n >= 200) big[k].push(err); }
      });
    }
    const f = (xs: number[]) => (xs.length ? `p95 ${(pct(xs, 0.95) * 100).toFixed(1)}%, max ${(Math.max(...xs) * 100).toFixed(1)}%` : 'n/a');
    console.log(`== ${view.name}\n  whole window: ${JSON.stringify(headline)}`);
    for (const k of ['p50', 'p95', 'p99']) console.log(`  per minute ${k}: all ${errs[k].length} minutes: ${f(errs[k])}; minutes with >=200 events (${big[k].length}): ${f(big[k])}`);
    out.push({ view: view.name, headline, perMinute: Object.fromEntries(['p50', 'p95', 'p99'].map((k) => [k, { minutes: errs[k].length, p95err: pct(errs[k], 0.95), maxErr: Math.max(...errs[k]), minutes200: big[k].length, p95err200: pct(big[k], 0.95), maxErr200: Math.max(...big[k]) }])) });
  }
  save('accuracy', out);
}

// ------------------------------------------------------------------------------------------------ plans
function walk(node: any, f: (n: any) => void) { f(node); for (const c of node.Plans ?? []) walk(c, f); }
async function plans() {
  const stopTicker = startHealthTicker(writer, await seedStartedAt());
  const out: unknown[] = [];
  for (const view of pageViews) {
    const st = statements(view, windowNow(), variant);
    for (const [q, list] of Object.entries(st)) {
      for (const [i, s] of list.entries()) {
        const label = `${variant}-${view.name.replace(/[^a-z0-9]+/gi, '_')}-${q}${list.length > 1 ? '-' + (i + 1) : ''}`;
        const json = await scoped(api, view, (c) => c.query(`EXPLAIN (ANALYZE, BUFFERS, SETTINGS, FORMAT JSON) ${s.text}`, s.values));
        const text = await scoped(api, view, (c) => c.query(`EXPLAIN (ANALYZE, BUFFERS, SETTINGS) ${s.text}`, s.values));
        writeFileSync(`${resultsDir}plans/${label}.txt`, text.rows.map((r) => r['QUERY PLAN']).join('\n') + '\n');
        const root = json.rows[0]['QUERY PLAN'][0];
        let parts = 0, planned = 0, launched = 0; const scanned = new Set<string>(); let subplansRemoved = 0; const nodeTypes = new Set<string>();
        walk(root.Plan, (n) => {
          nodeTypes.add(n['Node Type']);
          if (n['Relation Name'] && /^(txn_event|txn_rollup_1m|txn_rollup_lat_1m|txn_rollup_wide_1m|instance_health)_p/.test(n['Relation Name'])) scanned.add(n['Relation Name']);
          if (n['Subplans Removed']) subplansRemoved += n['Subplans Removed'];
          if (n['Node Type'] === 'Gather' || n['Node Type'] === 'Gather Merge') { planned += n['Workers Planned']; launched += n['Workers Launched'] ?? 0; }
        });
        parts = scanned.size;
        out.push({ label, view: view.name, query: q, execMs: root['Execution Time'], planMs: root['Planning Time'], partitionsScanned: parts, subplansRemovedAtPlanTime: subplansRemoved,
          workersPlanned: planned, workersLaunched: launched, jitMs: root.JIT?.Timing?.Total ?? 0, nodes: [...nodeTypes].join(', ') });
        console.log(`${label.padEnd(70)} exec ${String(Math.round(root['Execution Time'])).padStart(5)} ms  partitions ${String(parts).padStart(2)}  workers ${launched}/${planned}  jit ${Math.round(root.JIT?.Timing?.Total ?? 0)} ms`);
      }
    }
  }
  save(`plans-${variant}`, out);
  stopTicker();
}

// ------------------------------------------------------------------------------------------------- soak
// Many viewers, each on its own view, as the console works after the third review (D-03):
//   - open at a random moment in the first 2 s: a full load (24 hours);
//   - then a poll every 2 s (10 % jitter, measured from the start of each request; a tick is skipped while the previous
//     poll is still running): the last 5 minutes, which replace those minutes in what the viewer holds;
//   - and a full reload every 60 s (10 % jitter) from the open, in the background: polls go on during a reload, and a
//     reload never overwrites minutes a newer poll has written (ViewState). A reload is skipped if one is still running.
// The writer inserts rows per second, with the rollups, in one transaction a second. No cache (R-LOAD-03 rule).
// --set mixed: the 10 phase 2 views. --set tenants: 50 tenants, no filter.
// Targets (fixed before measuring): polls p95 under 1 s and under 1 % of polls skipped; reloads reported, none over 5 s.
async function soak() {
  const set = flag('set', 'mixed');
  const seconds = Number(flag('seconds', '60')), warm = Number(flag('warmup', '10'));
  const rps = Number(flag('rps', '150')), poolSize = Number(flag('pool', '20'));
  const reloadMs = Number(flag('reload-ms', '60000'));
  const views = set === 'tenants' ? tenantViews : soakViews;
  const pool = makePool('api', poolSize);
  const stopTicker = startHealthTicker(writer, await seedStartedAt());
  const w = startWriter(writer, rps, variant === 'rollup2' ? 'split' : variant === 'rollup' ? 'wide' : 'none');
  const before = await windowInfo();
  console.log(`soak: set ${set}, ${views.length} viewers, ${seconds}s (+${warm}s warm-up), polls every 2 s, reload every ${reloadMs / 1000} s, ${rps} rows/s inserted, API pool ${poolSize}, variant ${variant}, rowsInWindow ${before.rowsInWindow}, seedAge ${before.seedAgeMin} min`);
  const t0 = performance.now();
  const measured = () => performance.now() - t0 > warm * 1000;
  let seq = 0;
  type S = { first: number[]; polls: number[]; pollSkipped: number; pollErrors: number; reloads: number[]; reloadSlowest: number[]; reloadSkipped: number;
             reloadErrors: number; errSample: string; fullBytes: number[]; fullGzip: number[]; pollBytes: number[] };
  const stats: S[] = views.map(() => ({ first: [], polls: [], pollSkipped: 0, pollErrors: 0, reloads: [], reloadSlowest: [], reloadSkipped: 0, reloadErrors: 0, errSample: '', fullBytes: [], fullGzip: [], pollBytes: [] }));
  let running = true;
  const timers: ReturnType<typeof setTimeout>[] = [];
  const later = (f: () => void, msDelay: number) => { if (running) timers.push(setTimeout(f, msDelay)); };
  views.forEach((view, i) => {
    const st = stats[i], state = new ViewState();
    let pollBusy = false, reloadBusy = false;
    const poll = () => {
      if (!running) return;
      later(poll, 2000 * (0.9 + Math.random() * 0.2));
      if (pollBusy) { if (measured()) st.pollSkipped++; return; }
      pollBusy = true;
      const n = ++seq, t = performance.now(), m = measured();
      void runPage(pool, view, variant, 'poll').then((p) => {
        pollBusy = false;
        if (p.error) { if (m) { st.pollErrors++; st.errSample = p.error; } return; }
        state.apply(p.response!, n);
        if (m) { st.polls.push(performance.now() - t); st.pollBytes.push(p.jsonBytes!); }
      });
    };
    const reload = () => {
      if (!running) return;
      later(reload, reloadMs * (0.9 + Math.random() * 0.2));
      if (reloadBusy) { if (measured()) st.reloadSkipped++; return; }
      reloadBusy = true;
      const n = ++seq, t = performance.now(), m = measured();
      void runPage(pool, view, variant, 'full').then((p) => {
        reloadBusy = false;
        if (p.error) { if (m) { st.reloadErrors++; st.errSample = p.error; } return; }
        state.apply(p.response!, n);
        if (m) { st.reloads.push(performance.now() - t); st.reloadSlowest.push(Math.max(...Object.values(p.parts))); st.fullBytes.push(p.jsonBytes!); st.fullGzip.push(p.gzipBytes!); }
      });
    };
    const open = () => {
      const n = ++seq, t = performance.now();
      void runPage(pool, view, variant, 'full').then((p) => {
        st.first.push(performance.now() - t);
        if (p.error) { st.reloadErrors++; st.errSample = p.error; } else { state.apply(p.response!, n); st.fullBytes.push(p.jsonBytes!); st.fullGzip.push(p.gzipBytes!); }
        poll();
        later(reload, reloadMs * (0.9 + Math.random() * 0.2) - (performance.now() - t));
      });
    };
    later(open, Math.random() * 2000);
  });
  await new Promise((r) => setTimeout(r, (warm + seconds) * 1000));
  running = false;
  timers.forEach(clearTimeout);
  await new Promise((r) => setTimeout(r, 3000)); // let requests in flight finish
  w.stop();
  const ws = w.stats();
  const all = (f: (s: S) => number[]) => stats.flatMap(f);
  const polls = all((s) => s.polls), reloads = all((s) => s.reloads), first = all((s) => s.first);
  const pollSkipped = stats.reduce((a, s) => a + s.pollSkipped, 0), pollErrors = stats.reduce((a, s) => a + s.pollErrors, 0);
  const reloadErrors = stats.reduce((a, s) => a + s.reloadErrors, 0), reloadSkipped = stats.reduce((a, s) => a + s.reloadSkipped, 0);
  const over5 = all((s) => s.reloadSlowest).filter((x) => x >= 5000).length;
  const skipPct = (100 * pollSkipped) / Math.max(1, polls.length + pollSkipped + pollErrors);
  const ps = summary(polls), rs = summary(reloads), fs = summary(first);
  console.log('\nview'.padEnd(26) + 'polls  p50    p95    max  skip  reloads  reload ms');
  views.forEach((v, i) => { const s = stats[i]; console.log(v.name.padEnd(24) + String(s.polls.length).padStart(6) + ms(pct(s.polls, 0.5)).padStart(7) + ms(pct(s.polls, 0.95)).padStart(7) + ms(Math.max(...s.polls)).padStart(7) + String(s.pollSkipped).padStart(5) + String(s.reloads.length).padStart(8) + '  ' + s.reloads.map((x) => ms(x)).join(', ')); });
  console.log(`\nPOLLS: ${polls.length} done (${(polls.length / seconds).toFixed(1)}/s, demand ${(views.length / 2).toFixed(1)}/s), p50 ${ms(ps.p50)}, p95 ${ms(ps.p95)}, max ${ms(ps.max)} ms; skipped ${pollSkipped} (${skipPct.toFixed(2)}%), errors ${pollErrors}`);
  console.log(`  target p95 < 1000 ms: ${ps.p95 < 1000 ? 'met' : 'MISSED'}; target skipped < 1%: ${skipPct < 1 ? 'met' : 'MISSED'}`);
  console.log(`RELOADS (measured period): ${reloads.length}, p50 ${ms(rs.p50)}, p95 ${ms(rs.p95)}, max ${ms(rs.max)} ms; slowest query >= 5 s in ${over5}; errors ${reloadErrors}${reloadErrors ? ' (' + stats.find((s) => s.errSample)?.errSample + ')' : ''}; skipped ${reloadSkipped}`);
  console.log(`FIRST LOADS (warm-up): ${first.length}, p50 ${ms(fs.p50)}, p95 ${ms(fs.p95)}, max ${ms(fs.max)} ms`);
  const fb = all((s) => s.fullBytes), fg = all((s) => s.fullGzip), pb = all((s) => s.pollBytes);
  console.log(`response size: full p50 ${Math.round(pct(fb, 0.5) / 1024)} KB JSON (max ${Math.round(Math.max(...fb) / 1024)}), ${Math.round(pct(fg, 0.5) / 1024)} KB gzip (max ${Math.round(Math.max(...fg) / 1024)}); poll p50 ${Math.round(pct(pb, 0.5) / 1024)} KB JSON`);
  console.log(`writer: ${ws.batches} batches, ${ws.inserted} rows inserted, ${ws.errors} errors${ws.errors ? ' (' + ws.errSample + ')' : ''}, batch p50 ${ms(pct(ws.lat, 0.5))} ms, p95 ${ms(pct(ws.lat, 0.95))} ms, max ${ms(Math.max(...ws.lat))} ms`);
  const after = await windowInfo();
  save(`soak3-${variant}-${set}`, { variant, set, viewers: views.length, seconds, warm, rps, poolSize, reloadMs, before, after,
    polls: { ...ps, done: polls.length, perSecond: polls.length / seconds, demandPerSecond: views.length / 2, skipped: pollSkipped, skippedPct: skipPct, errors: pollErrors },
    reloads: { ...rs, slowestQueryOver5s: over5, errors: reloadErrors, skipped: reloadSkipped }, firstLoads: fs,
    sizes: { fullJsonP50: pct(fb, 0.5), fullJsonMax: Math.max(...fb), fullGzipP50: pct(fg, 0.5), fullGzipMax: Math.max(...fg), pollJsonP50: pct(pb, 0.5) },
    perView: views.map((v, i) => ({ view: v.name, polls: summary(stats[i].polls), pollSkipped: stats[i].pollSkipped, reloads: stats[i].reloads, first: stats[i].first })),
    writer: { batches: ws.batches, inserted: ws.inserted, errors: ws.errors, p50: pct(ws.lat, 0.5), p95: pct(ws.lat, 0.95), max: Math.max(...ws.lat) } });
  stopTicker();
  await pool.end();
}

// Commands that write (the writer inserts rows, the health ticker adds health events, partcheck creates and drops partitions)
// never run against the default database, the phase 2 benchmark database, which is kept as the record of the measurements.
// Name the target on purpose: BENCH_DB_PORT=55433 BENCH_ENV_FILE=../.env for the product stack, or BENCH_DB_PORT=55432 to
// rerun the phase 2 benchmark on purpose.
if (['soak', 'deltacheck', 'partcheck', 'page', 'serial', 'plans'].includes(cmd) && !process.env.BENCH_DB_PORT) {
  console.error(`${cmd} writes to the database (rows or health events). Set BENCH_DB_PORT (and BENCH_ENV_FILE) to choose the target.`);
  process.exit(2);
}

try {
  if (cmd === 'checks') await checks();
  else if (cmd === 'page') await page();
  else if (cmd === 'serial') await serial();
  else if (cmd === 'rollupcheck') await rollupcheck();
  else if (cmd === 'accuracy') await accuracy();
  else if (cmd === 'plans') await plans();
  else if (cmd === 'soak') await soak();
  else if (cmd === 'deltacheck') await deltacheck({ api, admin, writer, save, seedStartedAt });
  else if (cmd === 'partcheck') await partcheck({ api, admin, writer, save });
  else console.log('usage: node src/cli.ts checks | page | serial | accuracy | plans | soak | deltacheck | partcheck [--variant exact|hist|rollup|rollup2] [--runs N] [--only i,j] [--set mixed|tenants] [--seconds N] [--rps N] [--pool N]');
} finally {
  await Promise.all([api.end(), admin.end(), writer.end()]);
}
