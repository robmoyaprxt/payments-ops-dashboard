// Drives headless Chrome through its DevTools protocol, as a given role (the headless --screenshot flag cannot set a cookie).
// For looking at the console and for the live check; it is not part of the product.
import { spawn } from 'node:child_process';

const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

// init: a script that runs in the page before any of its own scripts (the checks use it to make a request fail).
export async function openConsole(role: string, width = 1280, height = 1100, path = '/', init?: string) {
  const port = 9300 + Math.floor(Math.random() * 500);
  const chrome = spawn(
    CHROME,
    [
      '--headless=new',
      '--disable-gpu',
      `--remote-debugging-port=${port}`,
      `--window-size=${width},${height}`,
      `--user-data-dir=/tmp/chrome-cdp-${port}`,
      'about:blank',
    ],
    { stdio: 'ignore' },
  );
  let targets: { webSocketDebuggerUrl: string; type: string }[] = [];
  for (let i = 0; i < 40 && !targets.length; i++) {
    await sleep(250);
    try {
      targets = ((await (await fetch(`http://127.0.0.1:${port}/json`)).json()) as typeof targets).filter(
        (t) => t.type === 'page',
      );
    } catch {
      /* not up yet */
    }
  }
  const ws = new WebSocket(targets[0].webSocketDebuggerUrl);
  await new Promise((r) => {
    ws.onopen = r;
  });
  let id = 0;
  const pending = new Map<number, (v: any) => void>();
  ws.onmessage = (m) => {
    const d = JSON.parse(String(m.data));
    pending.get(d.id)?.(d.result);
  };
  const send = (method: string, params: object = {}) =>
    new Promise<any>((r) => {
      const n = ++id;
      pending.set(n, r);
      ws.send(JSON.stringify({ id: n, method, params }));
    });
  await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
  await send('Network.enable');
  await send('Network.setCookie', {
    name: 'ops_session',
    value: encodeURIComponent(role),
    url: 'http://127.0.0.1:3100/',
  });
  await send('Page.enable');
  if (init) await send('Page.addScriptToEvaluateOnNewDocument', { source: init });
  await send('Page.navigate', { url: `http://127.0.0.1:3100${path}` });
  const evaluate = async (expression: string) =>
    (await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })).result?.value;
  return {
    send,
    evaluate,
    close: () => {
      ws.close();
      chrome.kill();
    },
  };
}
