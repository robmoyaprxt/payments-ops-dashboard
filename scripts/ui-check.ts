// Task 7 check, through the real page in headless Chrome: a click on a breakdown row filters and lists its transactions, "Load older"
// pages without a duplicate, the chip removes the filter, a chart segment lists its minutes, and a tenant user has no tenant filter.
//   node scripts/ui-check.ts
import { openConsole, sleep } from './cdp.ts';

let failed = 0;
const rec = (ok: boolean, check: string, detail = '') => {
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${check}${detail ? `: ${detail}` : ''}`);
};

async function main() {
  const page = await openConsole('platform', 1280, 1000);
  const ev = async <T>(expr: string): Promise<T> =>
    JSON.parse((await page.evaluate(`JSON.stringify(${expr})`)) ?? 'null');
  const waitFor = async (expr: string, ms = 15000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      if (await ev<boolean>(`!!(${expr})`)) return true;
      await sleep(250);
    }
    return false;
  };
  const rows = `[...document.querySelectorAll('#transactions tbody tr')].filter(tr => tr.children.length > 3)`;
  const col = (name: string) =>
    `(() => { const h = [...document.querySelectorAll('#transactions thead th')].findIndex(t => t.textContent === '${name}'); return ${rows}.map(tr => tr.children[h].textContent); })()`;
  const chips = `[...document.querySelectorAll('.chip')].map(c => c.firstChild.textContent)`;
  const tableRow = (title: string, key: string) =>
    `[...document.querySelectorAll('.tbl-wrap')].find(w => w.querySelector('h3')?.textContent === '${title}').querySelectorAll('tbody tr')` +
    `.__find(tr => tr.children[0].textContent === '${key}')`;
  await page.evaluate(`NodeList.prototype.__find = function (f) { return [...this].find(f); }`);

  await waitFor(`${rows}.length === 100`);
  rec((await ev<number>(`${rows}.length`)) === 100, 'the page opens with the newest 100 transactions, live');
  rec((await ev<string[]>(chips)).length === 0, 'no filter, no chip');

  // 1. click a breakdown row
  await page.evaluate(`${tableRow('Vendors', 'Vendor 3')}.click()`);
  const filtered = await waitFor(
    `(${chips}).includes('Vendor 3') && ${rows}.length > 0 && (${col('Vendor')}).every(v => v === 'Vendor 3')`,
  );
  const url = await ev<string>('location.search');
  rec(filtered, 'one click on the vendor row v3: a chip "Vendor 3" and 100 transactions, all Vendor 3', `URL ${url}`);
  rec(url === '?vendor=v3', 'the filter is in the URL');

  // 2. paging
  await page.evaluate(`[...document.querySelectorAll('button.more')][0].click()`);
  await waitFor(`${rows}.length === 200`);
  const ids = await ev<string[]>(`${rows}.map(tr => tr.children[1].title)`);
  rec(
    ids.length === 200 && new Set(ids).size === 200,
    '"Load older" adds the next 100 with no duplicate',
    `${ids.length} rows, ${new Set(ids).size} distinct`,
  );
  const times = await ev<string[]>(`${rows}.map(tr => tr.children[0].textContent)`);
  rec(
    times.every((t, i) => i === 0 || t <= times[i - 1] || times[i - 1] < '01:00'),
    'newest first (time never increases down the list)',
  );
  const cols = await ev<string[]>(`[...document.querySelectorAll('#transactions thead th')].map(t => t.textContent)`);
  rec(!cols.some((c) => /card|pan|name|account/i.test(c)), 'no card or customer column', cols.join(', '));

  // 3. remove the chip
  await page.evaluate(`document.querySelector('.chip button').click()`);
  rec(
    await waitFor(`(${chips}).length === 0 && ${rows}.length === 100`),
    'the chip removes the filter and the list is live again',
    `URL "${await ev<string>('location.search')}"`,
  );

  // 4. a chart segment
  const n = await ev<number>(`document.querySelectorAll('rect.seg').length`);
  await page.evaluate(
    `(() => { const s = [...document.querySelectorAll('rect.seg')]; s[Math.max(0, s.length - 40)].dispatchEvent(new MouseEvent('click', { bubbles: true })); })()`,
  );
  const seg = await waitFor(
    `(${chips}).some(c => c.startsWith('Outcome')) && (${chips}).some(c => c.startsWith('Transactions from')) && ${rows}.length > 0`,
  );
  const cs = await ev<string[]>(chips);
  rec(
    seg && n > 0,
    'a click on a chart segment: an outcome chip, a time chip and the transactions of those minutes',
    cs.join(' | '),
  );
  const oc = await ev<string[]>(col('Outcome'));
  const want = cs.find((c) => c.startsWith('Outcome'))!.slice(8);
  rec(
    oc.length > 0 && oc.every((o) => o.replace('_', ' ').startsWith(want)),
    `every listed transaction is "${want}"`,
    `${oc.length} rows`,
  );
  const from = await ev<string>(`new URLSearchParams(location.search).get('from')`),
    to = await ev<string>(`new URLSearchParams(location.search).get('to')`);
  const tt = await ev<string[]>(col('Time'));
  const lo = new Date(from).toLocaleTimeString('en-US', { hour12: false }),
    hi = new Date(to).toLocaleTimeString('en-US', { hour12: false });
  rec(
    tt.length > 0 && tt.every((t) => t.slice(0, 8) >= lo && t.slice(0, 8) <= hi),
    `every transaction is inside ${lo} to ${hi}`,
    `${tt.length} rows`,
  );
  // 5. the operator page: order of the sections, names, tenants, the unroutable row, the tooltips
  await page.evaluate(
    `[...document.querySelectorAll('button.link')].find((b) => b.textContent === 'Clear all')?.click()`,
  );
  await waitFor(`(${chips}).length === 0 && ${rows}.length === 100 && !document.querySelector('.page.stale')`);
  await sleep(1000);
  const heads = await ev<string[]>(`[...document.querySelectorAll('main h2')].map(h => h.textContent)`);
  const order = ['Breakdowns', 'Transactions', 'Pipeline'].map((h) => heads.indexOf(h));
  rec(
    order.every((i) => i >= 0) && order[0] < order[1] && order[1] < order[2],
    'Transactions come right after Breakdowns, and Pipeline is last',
    heads.join(' > '),
  );
  rec(
    await ev<boolean>(`document.querySelector('header').nextElementSibling.classList.contains('incident')`),
    'the simulated incident control is one row right under the header',
  );
  const header = await ev<{ label: string; chips: string[]; titles: string[] }>(
    `({ label: document.querySelector('.conn-label').textContent, chips: [...document.querySelectorAll('.vendors .pill')].map(p => p.textContent), titles: [...document.querySelectorAll('.vendors .pill')].map(p => p.title) })`,
  );
  rec(header.label === 'Vendor connections', 'the status row is labelled "Vendor connections"');
  rec(
    header.chips.length === 5 && header.chips.every((c, i) => c.startsWith(`Vendor ${i + 1}`)),
    'vendors are "Vendor 1" to "Vendor 5", in that order',
    header.chips.join(' | '),
  );
  rec(
    header.titles.every(
      (t) =>
        /Last heartbeat \d\d:\d\d:\d\d \(\d+ s ago\)/.test(t) &&
        /^Vendor \d\. (Connected|Disconnected|Unknown):/.test(t),
    ),
    "an operator's tooltip explains the status and gives the last heartbeat",
    header.titles[0],
  );
  const names = await ev<{ table: string[]; options: string[] }>(
    `({ table: [...[...document.querySelectorAll('.tbl-wrap')].find(w => w.querySelector('h3')?.textContent === 'Vendors').querySelectorAll('tbody tr')].map(tr => tr.children[0].textContent), options: [...document.querySelectorAll('select[aria-label=Vendor] option')].map(o => o.textContent) })`,
  );
  rec(
    names.table.every((t) => /^Vendor \d$/.test(t)) && names.options.slice(1).every((t) => /^Vendor \d$/.test(t)),
    'vendors are "Vendor N" in the breakdown and the filter',
    `${names.table.join(', ')}`,
  );

  const tenants = `[...document.querySelectorAll('.tbl-wrap')].find(w => w.querySelector('h3')?.textContent === 'Tenants')`;
  const tenantNames = () =>
    ev<string[]>(`[...${tenants}.querySelectorAll('tbody tr')].map(tr => tr.children[0].textContent)`);
  const first = await tenantNames();
  rec(
    first.length === 11 && first[10] === 'Unroutable (no tenant)',
    'the Tenants table shows the top 10 and the unroutable row at the foot',
    `${first.length} rows`,
  );
  rec(
    await ev<boolean>(
      `[...${tenants}.querySelectorAll('tbody tr')].slice(0, 10).every(tr => tr.classList.contains('click')) && !${tenants}.querySelectorAll('tbody tr')[10].classList.contains('click')`,
    ),
    'the unroutable row does not look clickable, the others do',
  );
  await page.evaluate(`${tenants}.querySelector('tbody tr:last-child').click()`);
  await sleep(1500);
  rec((await ev<string>('location.search')) === '', 'a click on the unroutable row changes nothing');
  await page.evaluate(`[...${tenants}.querySelectorAll('button')].find(b => b.textContent === 'Show all 50').click()`);
  const all = await tenantNames();
  rec(
    all.length === 51 && all[50] === 'Unroutable (no tenant)' && new Set(all).size === 51,
    'Show all 50 lists every tenant, the unroutable row still last',
    `${all.length} rows`,
  );
  await page.evaluate(
    `[...${tenants}.querySelectorAll('thead th button')].find(b => b.textContent.startsWith('Tenant')).click()`,
  );
  const byName = (await tenantNames()).slice(0, 50);
  rec(
    byName[0] === 't01' && byName[49] === 't50',
    'the sort covers all 50 tenants (by name, t01 to t50)',
    `${byName[0]} .. ${byName[49]}`,
  );
  await page.evaluate(
    `[...${tenants}.querySelectorAll('button')].find(b => b.textContent.startsWith('Show top')).click()`,
  );
  const top = (await tenantNames()).slice(0, 10);
  rec(
    top[0] === 't01' && top[9] === 't10',
    'Show top 10 keeps the sort, so the first ten by name are shown',
    top.join(', '),
  );
  page.close();

  // 6. a full load that fails: nothing from a poll is ever shown as the range
  const failing = await openConsole(
    'platform',
    1280,
    1000,
    '/',
    `(() => { const real = window.fetch.bind(window); let n = 0; window.__tries = []; window.fetch = (u, o) => { const s = String(u); if (s.includes('/api/page') && s.includes('mode=full') && n < 3) { n++; window.__tries.push(Date.now()); return Promise.resolve(new Response('{}', { status: 500 })); } if (s.includes('/api/page')) window.__tries.push(s.includes('mode=poll') ? 'poll' : 'full'); return real(u, o); }; })()`,
  );
  const fev = async <T>(expr: string): Promise<T> =>
    JSON.parse((await failing.evaluate(`JSON.stringify(${expr})`)) ?? 'null');
  await sleep(1500);
  const early = await fev<{ banner: string; cards: number; tries: unknown[] }>(
    `({ banner: document.querySelector('.banner')?.textContent ?? '', cards: document.querySelectorAll('.cards').length, tries: window.__tries })`,
  );
  rec(
    /Cannot load the page: HTTP 500\. Trying again in \d s\./.test(early.banner) && early.cards === 0,
    'a failed first load shows the error and the time of the next try, and no figures',
    early.banner,
  );
  const loadedAfter = await (async () => {
    const t0 = Date.now();
    while (Date.now() - t0 < 25000) {
      if (await fev<boolean>(`document.querySelectorAll('.cards').length === 1`)) return Date.now() - t0;
      await sleep(250);
    }
    return -1;
  })();
  rec(loadedAfter > 0, 'the load is retried with a backoff and works', `${(loadedAfter / 1000).toFixed(1)} s`);
  const vol = await fev<string>(`document.querySelector('.card .value').textContent.replace(/,/g, '')`);
  rec(Number(vol) > 500000, 'the volume shown is the whole range, not the last 5 minutes', `${vol} requests`);
  const tries = await fev<(number | string)[]>('window.__tries');
  rec(
    tries.slice(0, 3).every((t) => typeof t === 'number') && tries[3] === 'full',
    'no poll was made before the full load worked',
    tries.map((t) => (typeof t === 'number' ? 'failed' : t)).join(', '),
  );
  failing.close();

  // 7. a tenant user

  const t = await openConsole('tenant:t10', 1280, 900);
  const tev = async <T>(expr: string): Promise<T> =>
    JSON.parse((await t.evaluate(`JSON.stringify(${expr})`)) ?? 'null');
  await sleep(8000);
  const labels = await tev<string[]>(`[...document.querySelectorAll('.f')].map(f => f.firstChild.textContent)`);
  rec(!labels.includes('Tenant') && labels.includes('Vendor'), 'a tenant user has no tenant filter', labels.join(', '));
  const tips = await tev<string[]>(`[...document.querySelectorAll('.vendors .pill')].map(p => p.title)`);
  rec(
    tips.length === 1 && /^Vendor 5\. /.test(tips[0]) && !/Last heartbeat/.test(tips[0]),
    "a tenant's tooltip explains the status and gives no heartbeat time",
    tips[0],
  );
  rec(
    !(await tev<boolean>(`[...document.querySelectorAll('main h2')].some(h => h.textContent === 'Pipeline')`)),
    'and sees no pipeline panel',
  );
  rec(
    !(await tev<boolean>(
      `[...document.querySelectorAll('#transactions thead th')].some(h => h.textContent === 'Tenant')`,
    )),
    'and no tenant column in the list',
  );
  t.close();
  console.log(failed ? `\n${failed} failed` : '\nall passed');
  process.exit(failed ? 1 : 0);
}
await main();
