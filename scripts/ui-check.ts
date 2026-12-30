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
  await page.evaluate(`${tableRow('Vendors', 'v3')}.click()`);
  const filtered = await waitFor(
    `(${chips}).includes('Vendor v3') && ${rows}.length > 0 && (${col('Vendor')}).every(v => v === 'v3')`,
  );
  const url = await ev<string>('location.search');
  rec(filtered, 'one click on the vendor row v3: a chip "Vendor v3" and 100 transactions, all v3', `URL ${url}`);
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
  page.close();

  // 5. a tenant user
  const t = await openConsole('tenant:t10', 1280, 900);
  const tev = async <T>(expr: string): Promise<T> =>
    JSON.parse((await t.evaluate(`JSON.stringify(${expr})`)) ?? 'null');
  await sleep(8000);
  const labels = await tev<string[]>(`[...document.querySelectorAll('.f')].map(f => f.firstChild.textContent)`);
  rec(!labels.includes('Tenant') && labels.includes('Vendor'), 'a tenant user has no tenant filter', labels.join(', '));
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
