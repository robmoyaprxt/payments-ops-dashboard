// Task 5 check: with the simulator running, the numbers on the page keep changing as new events arrive. Opens the page as a
// platform operator, reads the 24 h volume and the data age every 250 ms for 20 s, and reports how often the volume changed.
import { openConsole, sleep } from './cdp.ts';

const page = await openConsole(process.argv[2] ?? 'platform');
await sleep(6000);
const read = () =>
  page.evaluate(
    "JSON.stringify({ volume: document.querySelector('.card .value')?.textContent, age: document.querySelector('.pill b')?.textContent, bars: document.querySelectorAll('svg.chart rect').length })",
  );
const t0 = Date.now();
const changes: number[] = [];
let last = '';
while (Date.now() - t0 < 20000) {
  const s = JSON.parse((await read()) ?? '{}');
  if (s.volume && s.volume !== last) {
    if (last) changes.push(Date.now() - t0);
    last = s.volume;
  }
  await sleep(250);
}
const gaps = changes.slice(1).map((t, i) => t - changes[i]);
console.log(
  `volume card changed ${changes.length} times in 20 s; gaps between changes (ms): ${gaps.join(', ')}; largest ${Math.max(...gaps)} ms`,
);
console.log(`last reading: ${last}, data age ${JSON.parse((await read()) ?? '{}').age}`);
page.close();
process.exit(0);
