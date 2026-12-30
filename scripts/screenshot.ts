// node scripts/screenshot.ts <role> <out.png> [--24h] [--wait 9000] [--height 1100] [--path '/?vendor=v3']
import { writeFileSync } from 'node:fs';
import { openConsole, sleep } from './cdp.ts';

const [role = 'platform', out = '/tmp/console.png', ...rest] = process.argv.slice(2);
const opt = (name: string, d: number) => {
  const i = rest.indexOf(`--${name}`);
  return i >= 0 ? Number(rest[i + 1]) : d;
};
const pathArg = rest.indexOf('--path') >= 0 ? rest[rest.indexOf('--path') + 1] : '/';
const page = await openConsole(role, 1280, opt('height', 1100), pathArg);
await sleep(opt('wait', 9000));
if (rest.includes('--24h')) {
  await page.evaluate(
    "[...document.querySelectorAll('.tabs button')].find(b => b.textContent === '24 hours')?.click()",
  );
  await sleep(1500);
}
writeFileSync(out, Buffer.from((await page.send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
page.close();
console.log(`saved ${out}`);
process.exit(0);
