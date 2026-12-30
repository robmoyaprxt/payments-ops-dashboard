// Task 8 demo check, through the real page in headless Chrome: start a slowdown on one vendor, spot the vendor in the breakdown, click it,
// and reach its slow transactions. Reports how long each step took. Stops the incident at the end, and also when a step fails.
//   node scripts/demo-check.ts [vendor]
import { openConsole, sleep } from './cdp.ts';

const vendor = process.argv[2] ?? 'v3';
const label = `Vendor ${vendor.slice(1)}`; // the page names a vendor "Vendor 3"; the URL and the API use "v3"
let failed = 0;
const rec = (ok: boolean, check: string, detail = '') => {
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${check}${detail ? `: ${detail}` : ''}`);
};

async function main() {
  const page = await openConsole('platform', 1280, 1000);
  const ev = async <T>(expr: string): Promise<T> =>
    JSON.parse((await page.evaluate(`JSON.stringify(${expr})`)) ?? 'null');
  const waitFor = async (expr: string, ms = 20000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      if (await ev<boolean>(`!!(${expr})`)) return Date.now() - t0;
      await sleep(200);
    }
    return -1;
  };
  const vendors = `[...document.querySelectorAll('.tbl-wrap')].find(w => w.querySelector('h3')?.textContent === 'Vendors')`;
  const p95s = `Object.fromEntries([...${vendors}.querySelectorAll('tbody tr')].map(tr => [tr.children[0].textContent, parseFloat(tr.children[4].textContent)]))`;
  const rows = `[...document.querySelectorAll('#transactions tbody tr')].filter(tr => tr.children.length > 3)`;
  const chips = `[...document.querySelectorAll('.chip')].map(c => c.firstChild.textContent)`;
  const clickText = (sel: string, text: string) =>
    `[...document.querySelectorAll('${sel}')].find(b => b.textContent.startsWith('${text}')).click()`;
  const stop = async () => {
    await page.evaluate(`fetch('/api/incident', { method: 'DELETE' }).then(r => r.status)`);
  };

  try {
    await stop();
    await waitFor(`Object.keys(${p95s}).length === 5 && Object.values(${p95s}).every(x => x > 0)`);
    const base = await ev<Record<string, number>>(p95s);
    console.log(`baseline p95 over the last 5 minutes (ms): ${JSON.stringify(base)}`);
    rec(!(await ev<boolean>(`!!document.querySelector('.incident.active')`)), 'no incident banner before');

    // sort the vendors by p95, as the operator would
    await page.evaluate(`${vendors}.querySelector('th button[title="Sort by p95"]').click()`);
    const sortedFirst = await ev<string>(`${vendors}.querySelector('tbody tr').children[0].textContent`);

    // choose the vendor to slow down: the one given on the command line, not the one the page proposes
    await page.evaluate(
      `(() => { const s = document.querySelector('select[aria-label="Vendor to slow down"]'); Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(s, '${vendor}'); s.dispatchEvent(new Event('change', { bubbles: true })); })()`,
    );
    const proposed = await ev<string>(
      `[...document.querySelectorAll('.incident button')].find(b => b.textContent.startsWith('Slow down')).textContent`,
    );
    rec(proposed.includes(label), `the incident control is set to ${label}`, proposed);

    const t0 = Date.now();
    await page.evaluate(clickText('.incident button', 'Slow down'));
    const bannerMs = await waitFor(
      `document.querySelector('.incident.active')?.textContent.includes('SIMULATED INCIDENT') && document.querySelector('.incident.active')?.textContent.includes('${label}')`,
      10000,
    );
    rec(
      bannerMs >= 0,
      `the "SIMULATED INCIDENT" banner names ${label}`,
      `${((Date.now() - t0) / 1000).toFixed(1)} s after the click`,
    );

    const risen = await waitFor(`${p95s}['${label}'] > 2 * ${base[label]}`, 90000);
    const tRise = Date.now() - t0;
    rec(
      risen >= 0,
      `the p95 of ${label} in the breakdown doubles`,
      `${(tRise / 1000).toFixed(1)} s after the click, ${(await ev<Record<string, number>>(p95s))[label]} ms against ${base[label]} ms`,
    );
    const first = await waitFor(`${vendors}.querySelector('tbody tr').children[0].textContent === '${label}'`, 30000);
    const tFirst = Date.now() - t0;
    rec(
      first >= 0,
      `${label} is the first row of the Vendors table sorted by p95`,
      `${(tFirst / 1000).toFixed(1)} s after the click (it was ${sortedFirst} before)`,
    );
    const others = await ev<Record<string, number>>(p95s);
    rec(
      Object.entries(others)
        .filter(([k]) => k !== label)
        .every(([k, v]) => v < 2 * base[k] + 50),
      'the other vendors are not slower',
      JSON.stringify(others),
    );

    // click the row, then ask for the slow ones
    await page.evaluate(
      `[...${vendors}.querySelectorAll('tbody tr')].find(tr => tr.children[0].textContent === '${label}').click()`,
    );
    rec(
      (await waitFor(`(${chips}).includes('${label}') && ${rows}.length === 100`)) >= 0,
      `one click on the row ${label}: its chip and its 100 newest transactions`,
    );
    await page.evaluate(
      `(() => { const s = document.querySelector('select[aria-label="Min latency"]'); Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(s, '500'); s.dispatchEvent(new Event('change', { bubbles: true })); })()`,
    );
    const slow = await waitFor(
      `(${chips}).includes('Latency ≥ 500 ms') && ${rows}.length > 0 && ${rows}.every(tr => parseInt(tr.children[tr.children.length - 1].textContent) >= 500)`,
    );
    const lat = await ev<number[]>(`${rows}.map(tr => parseInt(tr.children[tr.children.length - 1].textContent))`);
    const vend = await ev<string[]>(`${rows}.map(tr => tr.children[3].textContent)`);
    rec(
      slow >= 0 && vend.every((v) => v === label),
      `with "Min latency 500 ms": ${label}'s slow transactions`,
      `${lat.length} rows, latencies ${Math.min(...lat)} to ${Math.max(...lat)} ms, vendors ${[...new Set(vend)].join(',')}`,
    );
    console.log(
      `\nfrom the page to the slow transactions: 1 click on the row and 1 selection of the latency filter (the sort is one more click)`,
    );

    // stop
    await page.evaluate(clickText('.incident button', 'Stop the incident'));
    rec(
      (await waitFor(`!document.querySelector('.incident.active')`, 10000)) >= 0,
      'the incident stops and the banner goes',
    );
    console.log(
      `\nSUMMARY  ${label}: banner ${(bannerMs / 1000).toFixed(1)} s, p95 doubled after ${(tRise / 1000).toFixed(1)} s, first row after ${(tFirst / 1000).toFixed(1)} s`,
    );
  } finally {
    await stop();
    page.close();
  }

  // a tenant user gets 403 from the incident endpoint and has no panel
  const t = await openConsole('tenant:t10', 1280, 900);
  await sleep(6000);
  const status = async (m: string) =>
    (await t.evaluate(
      `fetch('/api/incident', { method: '${m}', body: ${m === 'PUT' ? `JSON.stringify({ vendorId: 'v3', factor: 5 })` : 'undefined'} }).then(r => r.status)`,
    )) as number;
  const codes = [await status('GET'), await status('PUT'), await status('DELETE')];
  rec(
    codes.every((c) => c === 403),
    'a tenant user gets 403 from the incident endpoint (GET, PUT, DELETE)',
    codes.join(', '),
  );
  rec(!(await t.evaluate(`!!document.querySelector('.incident')`)), 'and sees no incident control');
  t.close();
  console.log(failed ? `\n${failed} failed` : '\nall passed');
  process.exit(failed ? 1 : 0);
}
await main();
