import { mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';
import { makePool, scoped, type View } from './db.ts';
import { percentilesFromHistograms, rollupEligible, runPage, statements, windowNow, type Mode, type PageTiming } from '../../api/src/queries.ts';
import { startHealthTicker, startWriter } from './background.ts';
import { pct, summary, ms } from './stats.ts';
import { pageViews, soakViews, tenantViews } from './views.ts';
import { ViewState } from '../../console/src/merge.ts';
import { deltacheck, partcheck } from './checks3.ts';

const resultsDir = fileURLToPath(new URL('../results/', import.meta.url));
mkdirSync(resultsDir, { recursive: true });
const [cmd = 'help', ...rest] = process.argv.slice(2);
const flag = (name: string, d: string) => { const i = rest.indexOf(`--${name}`); return i >= 0 ? rest[i + 1] : d; };
const stamp = () => new Date().toISOString().replace(/[:.]/g, '-');
const save = (name: string, data: unknown) => writeFileSync(`${resultsDir}${name}-${stamp()}.json`, JSON.stringify(data, null, 1));

// Measurement runs lift the API role's 5 s statement timeout so slow queries show their real duration.
const api = makePool('api', 24, Number(flag('timeout-ms', '60000')));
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

  // Counts that are compared with each other stop at events older than 10 s, so rows still arriving through ingest cannot make
  // two reads of the same data differ (the product database receives live traffic).
  const cutoff = new Date(Date.now() - 10000).toISOString();
  const total = (await admin.query('SELECT count(*)::int n FROM ops_metrics.txn_event WHERE event_time < $1', [cutoff])).rows[0].n;
  const noScope = await scoped(api, null, (c) => c.query('SELECT count(*)::int n FROM txn_event'));
  rec('Query without scope returns zero rows (R-SEC-02)', noScope.rows[0].n === 0, `${noScope.rows[0].n} rows`);
  const plat = await scoped(api, { name: 'p', scope: 'platform' }, (c) => c.query('SELECT count(*)::int n FROM txn_event WHERE event_time < $1', [cutoff]));
  rec('Platform scope sees every row, including events with no tenant', plat.rows[0].n === total, `${plat.rows[0].n} of ${total}`);
  const t10 = (await admin.query(`SELECT count(*)::int n FROM ops_metrics.txn_event WHERE tenant_id = 't10' AND event_time < $1`, [cutoff])).rows[0].n;
  const own = await scoped(api, { name: 't', scope: 'tenant', tenant: 't10' }, (c) => c.query('SELECT count(*)::int n FROM txn_event WHERE event_time < $1', [cutoff]));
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
  for (const t of ['txn_event', 'source_registry', 'vendor_link', 'instance_health', 'txn_rollup_1m', 'txn_rollup_lat_1m', 'txn_rollup_fam_1m']) {
    const n = await scoped(one2, null, (c) => c.query(`SELECT count(*)::int n FROM ${t}`)).then((r) => r.rows[0].n, () => -1);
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
    const st = statements(view, win);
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
  console.log(`runs=${runs} warmup=${warm} rowsInWindow=${before.rowsInWindow} seedAge=${before.seedAgeMin} min\n`);
  const row = (label: string, xs: number[]) => `${label.padEnd(8)} p50 ${ms(pct(xs, 0.5)).padStart(6)}  p95 ${ms(pct(xs, 0.95)).padStart(6)}  max ${ms(Math.max(...xs)).padStart(6)} ms`;
  for (const view of views) {
    const res: Record<string, unknown> = { view, rollup: rollupEligible(view) };
    for (const mode of ['full', 'poll'] as Mode[]) {
      for (let i = 0; i < warm; i++) await runPage(api, view, { mode, sizes: true, shareCoverage: false });
      const pages: PageTiming[] = [];
      for (let i = 0; i < runs; i++) pages.push(await runPage(api, view, { mode, sizes: true, shareCoverage: false })); // one viewer: nothing shared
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
  save('page3', { runs, warmup: warm, before, after, views: out });
  stopTicker();
}

// ----------------------------------------------------------------------------------------- rollupcheck
// The rollups must agree with the events: same groups, same counts, same histograms, same breakdowns, close percentiles.
async function rollupcheck() {
  const out: { check: string; ok: boolean; detail: string }[] = [];
  const rec = (check: string, ok: boolean, detail: string) => { out.push({ check, ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${check}: ${detail}`); };
  const H = Array.from({ length: 62 }, (_, i) => `h${i}`);
  const maxMin = (await admin.query(`SELECT date_trunc('minute', max(event_time)) AS m FROM ops_metrics.txn_event`)).rows[0].m;
  const agg = `SELECT date_trunc('minute', event_time) AS minute, coalesce(tenant_id, '~none') AS tenant_id, vendor_id, message_class, outcome_class, count(*)::int AS n
                 FROM ops_metrics.txn_event WHERE event_time < $1 GROUP BY 1, 2, 3, 4, 5`;
  const mism = await admin.query(`SELECT count(*)::int AS groups_events, (SELECT count(*)::int FROM ops_metrics.txn_rollup_1m WHERE minute < $1) AS groups_rollup,
      count(*) FILTER (WHERE e.n IS DISTINCT FROM r.n)::int AS mismatched
      FROM (${agg}) e FULL JOIN (SELECT * FROM ops_metrics.txn_rollup_1m WHERE minute < $1) r USING (minute, tenant_id, vendor_id, message_class, outcome_class)`, [maxMin]);
  const m = mism.rows[0];
  rec('Rollup groups and counts equal the events', m.mismatched === 0 && m.groups_events === m.groups_rollup, JSON.stringify(m));
  const tot = await admin.query(`SELECT (SELECT count(*)::int FROM ops_metrics.txn_event WHERE event_time < $1) AS events, (SELECT sum(n)::int FROM ops_metrics.txn_rollup_1m WHERE minute < $1) AS rollup`, [maxMin]);
  rec('Total count equals total events', tot.rows[0].events === tot.rows[0].rollup, JSON.stringify(tot.rows[0]));
  const hist = await admin.query(`SELECT
      (SELECT array_agg(c ORDER BY b) FROM (SELECT g.b, count(e.*) AS c FROM generate_series(0, 61) g(b)
         LEFT JOIN ops_metrics.txn_event e ON e.latency_ms IS NOT NULL AND e.event_time < $1 AND e.message_class IN ('authorization', 'financial')
          AND width_bucket(ln(greatest(e.latency_ms, 1)::float8), 0, ln(30000::float8), 60) = g.b GROUP BY g.b) x) AS from_events,
      (SELECT ARRAY[${H.map((h) => `sum(${h})`).join(', ')}] FROM ops_metrics.txn_rollup_lat_1m WHERE minute < $1) AS from_rollup`, [maxMin]);
  const ha = hist.rows[0].from_events.map(Number), hb = hist.rows[0].from_rollup.map(Number);
  rec('Histogram totals equal, bucket by bucket', ha.length === 62 && ha.every((x: number, i: number) => x === hb[i]), `${ha.reduce((x: number, y: number) => x + y, 0)} latencies in 62 buckets`);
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

  // Page level, through the API role: the rollup path against the events path for the same view and window.
  const norm = (x: unknown) => JSON.stringify(x, (_k, v) => (v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort()) : v));
  for (const view of pageViews.filter(rollupEligible)) {
    const win = stableWindow();
    const [ro, ev] = await Promise.all([runPage(api, view, { win }), runPage(api, view, { win, fromEvents: true })]);
    const a = ro.response!, b = ev.response!;
    rec(`Page counts per minute and outcome class equal: ${view.name}`, norm(a.minutes.map((x) => [x.m, x.c])) === norm(b.minutes.map((x) => [x.m, x.c])), `${a.minutes.length} minutes`);
    rec(`Page histograms per minute equal, bucket by bucket: ${view.name}`, norm(a.minutes.map((x) => [x.m, x.h])) === norm(b.minutes.map((x) => [x.m, x.h])), `${a.minutes.length} minutes`);
    rec(`Family breakdown from the rollup equals the events: ${view.name}`, norm(a.breakdowns.family) === norm(b.breakdowns.family), `${Object.keys(a.breakdowns.family).length} families`);
    const rest = (x: typeof a.breakdowns) => norm({ vendor: x.vendor, messageClass: x.messageClass, tenant: x.tenant });
    rec(`Vendor, message-class and tenant breakdowns from the rollup equal the events: ${view.name}`, rest(a.breakdowns) === rest(b.breakdowns), rest(a.breakdowns) === rest(b.breakdowns) ? 'equal' : `${rest(a.breakdowns).slice(0, 200)} vs ${rest(b.breakdowns).slice(0, 200)}`);
    rec(`Rollup breakdowns exclude network messages: ${view.name}`, a.breakdowns.messageClass.network === undefined, a.breakdowns.messageClass.network ? JSON.stringify(a.breakdowns.messageClass.network) : 'no network row');

    // The "last 5 min" breakdowns of a poll, with the latency histograms per vendor and per tenant, over a finished 5-minute window.
    const end = Math.floor((Date.now() - 10000) / 60000) * 60000, pollWin: [string, string] = [new Date(end - 300000).toISOString(), new Date(end).toISOString()];
    const [pr5, pe5] = await Promise.all([runPage(api, view, { mode: 'poll', win: pollWin }), runPage(api, view, { mode: 'poll', win: pollWin, fromEvents: true })]);
    rec(`Poll breakdowns and latency histograms per vendor and tenant from the rollup equal the events: ${view.name}`,
      norm(pr5.response!.breakdowns) === norm(pe5.response!.breakdowns) && !!pr5.response!.breakdowns.latency,
      `${Object.keys(pr5.response!.breakdowns.latency?.vendor ?? {}).length} vendors, ${Object.keys(pr5.response!.breakdowns.latency?.tenant ?? {}).length} tenants`);

    // Whole-window percentiles: merged rollup histograms against the exact percentile_cont of the events.
    const where = [view.tenant && 'tenant_id = $3', view.vendor && `vendor_id = $${view.tenant ? 4 : 3}`].filter(Boolean).join(' AND ');
    const exact = await scoped(api, view, (c) => c.query(`SELECT percentile_cont(ARRAY[0.5, 0.95, 0.99]) WITHIN GROUP (ORDER BY latency_ms) AS p FROM txn_event
        WHERE event_time >= $1 AND event_time < $2 AND message_class IN ('authorization', 'financial') AND latency_ms IS NOT NULL${where ? ' AND ' + where : ''}`,
        [...win, ...[view.tenant, view.vendor].filter(Boolean)]));
    const lat = await scoped(api, view, (c) => c.query(`SELECT minute, ARRAY[${H.map((h) => `sum(${h})`).join(', ')}]::bigint[] AS hist FROM txn_rollup_lat_1m
        WHERE minute >= $1 AND minute < $2 AND message_class IN ('authorization', 'financial')${where ? ' AND ' + where : ''} GROUP BY minute`, [...win, ...[view.tenant, view.vendor].filter(Boolean)]));
    const pr = percentilesFromHistograms(lat.rows as never).window, ex = exact.rows[0].p as number[];
    const err = (x: number, y: number) => `${(Math.abs(x - y) / y * 100).toFixed(1)}%`;
    rec(`Whole-window percentiles from the rollup are close to exact: ${view.name}`, [pr.p50 / ex[0], pr.p95 / ex[1], pr.p99 / ex[2]].every((r) => Math.abs(r - 1) < 0.1),
      `p50 ${ex[0].toFixed(0)} vs ${pr.p50.toFixed(0)} (${err(pr.p50, ex[0])}), p95 ${ex[1].toFixed(0)} vs ${pr.p95.toFixed(0)} (${err(pr.p95, ex[1])}), p99 ${ex[2].toFixed(0)} vs ${pr.p99.toFixed(0)} (${err(pr.p99, ex[2])})`);
    if (view.scope === 'tenant') {
      const other = view.tenant === 't01' ? 't02' : 't01';
      for (const t of ['txn_rollup_1m', 'txn_rollup_lat_1m', 'txn_rollup_fam_1m']) {
        const x = await scoped(api, { ...view, tenant: other }, (c) => c.query(`SELECT count(*)::int AS n FROM ${t} WHERE tenant_id = '${view.tenant}'`));
        rec(`Row-level security on ${t}: tenant ${other} reads nothing of ${view.tenant}`, x.rows[0].n === 0, `${x.rows[0].n}`);
      }
    }
  }
  for (const t of ['txn_rollup_1m', 'txn_rollup_lat_1m', 'txn_rollup_fam_1m']) {
    const one = makePool('api', 1);
    await scoped(one, { name: 't', scope: 'tenant', tenant: 't10' }, (c) => c.query('SELECT 1'));
    const nos = await scoped(one, null, (c) => c.query(`SELECT count(*)::int n FROM ${t}`));
    rec(`${t} without scope, on a reused connection, returns zero rows`, nos.rows[0].n === 0, `${nos.rows[0].n}`);
    await one.end();
  }
  save('rollupcheck', out);
  console.log(`\n${out.filter((r) => r.ok).length} passed, ${out.filter((r) => !r.ok).length} failed`);
}

// ------------------------------------------------------------------------------------------------- soak
// Many viewers, each on its own view, as the console works after the third review (D-03):
//   - open at a random moment in the first 2 s: a full load (24 hours);
//   - then a poll every 2 s (10 % jitter, measured from the start of each request; a tick is skipped while the previous
//     poll is still running): the last 5 minutes, which replace those minutes in what the viewer holds;
//   - and a full reload in the background, the first at a random point in the 60 s after the first load (D-03), then every
//     60 s (10 % jitter): polls go on during a reload, and a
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
  const pool = makePool('api', poolSize, Number(flag('timeout-ms', '60000'))); // a slow query shows its time; 5 s is counted below
  const stopTicker = startHealthTicker(writer, await seedStartedAt());
  const w = startWriter(writer, rps);
  const before = await windowInfo();
  console.log(`soak: set ${set}, ${views.length} viewers, ${seconds}s (+${warm}s warm-up), polls every 2 s, reload every ${reloadMs / 1000} s, ${rps} rows/s inserted, API pool ${poolSize}, rowsInWindow ${before.rowsInWindow}, seedAge ${before.seedAgeMin} min`);
  const t0 = performance.now();
  const measured = () => performance.now() - t0 > warm * 1000;
  let seq = 0;
  type S = { firstParts: Record<string, number>; first: number[]; polls: number[]; pollSkipped: number; pollErrors: number; reloads: number[]; reloadSlowest: number[]; reloadSkipped: number;
             reloadErrors: number; errSample: string; fullBytes: number[]; fullGzip: number[]; pollBytes: number[] };
  const stats: S[] = views.map(() => ({ firstParts: {}, first: [], polls: [], pollSkipped: 0, pollErrors: 0, reloads: [], reloadSlowest: [], reloadSkipped: 0, reloadErrors: 0, errSample: '', fullBytes: [], fullGzip: [], pollBytes: [] }));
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
      void runPage(pool, view, { mode: 'poll', sizes: true }).then((p) => {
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
      void runPage(pool, view, { mode: 'full', sizes: true }).then((p) => {
        reloadBusy = false;
        if (p.error) { if (m) { st.reloadErrors++; st.errSample = p.error; } return; }
        state.apply(p.response!, n);
        if (m) { st.reloads.push(performance.now() - t); st.reloadSlowest.push(Math.max(...Object.values(p.parts))); st.fullBytes.push(p.jsonBytes!); st.fullGzip.push(p.gzipBytes!); }
      });
    };
    const open = () => {
      const n = ++seq, t = performance.now();
      void runPage(pool, view, { mode: 'full', sizes: true }).then((p) => {
        st.first.push(performance.now() - t);
        st.firstParts = p.parts;
        if (p.error) { st.reloadErrors++; st.errSample = p.error; } else { state.apply(p.response!, n); st.fullBytes.push(p.jsonBytes!); st.fullGzip.push(p.gzipBytes!); }
        poll();
        later(reload, reloadMs * Math.random()); // as console/src/loader.ts: a random point after the first load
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
  // Each query's time in the first loads, against the 5 s statement timeout of the API role.
  const firstQueries = Object.fromEntries(Object.keys(stats[0].firstParts).map((q) => [q, summary(all((s) => [s.firstParts[q]]))]));
  const firstOver5 = all((s) => [Math.max(...Object.values(s.firstParts))]).filter((x) => x >= 5000).length;
  console.log(`FIRST LOADS by query (p50 / max ms): ${Object.entries(firstQueries).map(([q, x]) => `${q} ${ms(x.p50)}/${ms(x.max)}`).join(', ')}; first loads with a query at 5 s or more: ${firstOver5}`);
  const fb = all((s) => s.fullBytes), fg = all((s) => s.fullGzip), pb = all((s) => s.pollBytes);
  console.log(`response size: full p50 ${Math.round(pct(fb, 0.5) / 1024)} KB JSON (max ${Math.round(Math.max(...fb) / 1024)}), ${Math.round(pct(fg, 0.5) / 1024)} KB gzip (max ${Math.round(Math.max(...fg) / 1024)}); poll p50 ${Math.round(pct(pb, 0.5) / 1024)} KB JSON`);
  console.log(`writer: ${ws.batches} batches, ${ws.inserted} rows inserted, ${ws.errors} errors${ws.errors ? ' (' + ws.errSample + ')' : ''}, batch p50 ${ms(pct(ws.lat, 0.5))} ms, p95 ${ms(pct(ws.lat, 0.95))} ms, max ${ms(Math.max(...ws.lat))} ms`);
  const after = await windowInfo();
  save(`soak3-${set}`, { set, viewers: views.length, seconds, warm, rps, poolSize, reloadMs, before, after,
    polls: { ...ps, done: polls.length, perSecond: polls.length / seconds, demandPerSecond: views.length / 2, skipped: pollSkipped, skippedPct: skipPct, errors: pollErrors },
    reloads: { ...rs, slowestQueryOver5s: over5, errors: reloadErrors, skipped: reloadSkipped }, firstLoads: fs, firstQueries, firstLoadsWithQueryOver5s: firstOver5,
    sizes: { fullJsonP50: pct(fb, 0.5), fullJsonMax: Math.max(...fb), fullGzipP50: pct(fg, 0.5), fullGzipMax: Math.max(...fg), pollJsonP50: pct(pb, 0.5) },
    perView: views.map((v, i) => ({ view: v.name, polls: summary(stats[i].polls), pollSkipped: stats[i].pollSkipped, reloads: stats[i].reloads, first: stats[i].first, firstParts: stats[i].firstParts })),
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

// Commands that write (the writer inserts rows, the health ticker adds health events, partcheck creates and drops partitions)
// never run against the default database, the phase 2 benchmark database, which is kept as the record of the measurements.
// Name the target on purpose: BENCH_DB_PORT=55433 BENCH_ENV_FILE=../.env for the product stack, or BENCH_DB_PORT=55432 to
// rerun the phase 2 benchmark on purpose. BENCH_DB_NAME names another database on the same server (default ops).
if (['soak', 'deltacheck', 'partcheck', 'page'].includes(cmd) && !process.env.BENCH_DB_PORT) {
  console.error(`${cmd} writes to the database (rows or health events). Set BENCH_DB_PORT (and BENCH_ENV_FILE) to choose the target.`);
  process.exit(2);
}

try {
  if (cmd === 'checks') await checks();
  else if (cmd === 'page') await page();
  else if (cmd === 'rollupcheck') await rollupcheck();
  else if (cmd === 'soak') await soak();
  else if (cmd === 'deltacheck') await deltacheck({ api, admin, writer, save, seedStartedAt });
  else if (cmd === 'partcheck') await partcheck({ api, admin, writer, save });
  else console.log('usage: node src/cli.ts checks | rollupcheck | page [--only i,j] [--runs N] | soak [--set mixed|tenants] [--seconds N] [--rps N] | deltacheck | partcheck');
} finally {
  await Promise.all([api.end(), admin.end(), writer.end()]);
}
