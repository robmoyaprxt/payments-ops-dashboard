// The simulated incident (task 8): one vendor's decisions run slower. The control port is reached only through the query API, which
// checks that the user is a platform operator; it is not published outside the compose network.
import http from 'node:http';
import { VENDORS } from './traffic.ts';

export interface Slowdown {
  vendorId: string;
  factor: number;
  since: string;
}

// Load-test hooks (phase 5, tasks 9 and 10), under /test/. The query API passes on /slowdown only, so these are reachable from inside
// the compose network and nowhere else.
//   PUT /test/load    { tps?, capture? }  change the rate or the capture switch without restarting the connector
//   GET /test/stats                       latency and event-loop percentiles since the last reset, and the capture counters
//   DELETE /test/stats                    reset them
//   POST /test/mark   { ...fields }       end one marked message, with these fields laid over a plain approved one
export interface TestHooks {
  load: (o: { tps?: number; capture?: boolean }) => unknown;
  stats: () => unknown;
  reset: () => void;
  mark: (fields: Record<string, unknown>) => void;
}

export function createControl(test?: TestHooks): {
  server: http.Server;
  slowdown: () => Record<string, number>;
  active: () => Slowdown | null;
} {
  let active: Slowdown | null = null;
  const send = (res: http.ServerResponse, status: number, body: unknown) => {
    const t = JSON.stringify(body);
    res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(t) });
    res.end(t);
  };
  const server = http.createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://x').pathname;
    if (test && path.startsWith('/test/')) return handleTest(test, path, req, res);
    if (path !== '/slowdown') return send(res, 404, { error: 'not found' });
    if (req.method === 'GET') return send(res, 200, { active });
    if (req.method === 'DELETE') {
      active = null;
      return send(res, 200, { active });
    }
    if (req.method !== 'PUT') return send(res, 405, { error: 'method not allowed' });
    let raw = '';
    req.on('data', (c) => {
      raw += c;
      if (raw.length > 1024) req.destroy();
    });
    req.on('end', () => {
      try {
        const { vendorId, factor } = JSON.parse(raw) as { vendorId?: unknown; factor?: unknown };
        if (
          typeof vendorId !== 'string' ||
          !VENDORS.includes(vendorId) ||
          !Number.isInteger(factor) ||
          (factor as number) < 2 ||
          (factor as number) > 10
        )
          return send(res, 400, { error: 'invalid slowdown' });
        active = { vendorId, factor: factor as number, since: new Date().toISOString() };
        send(res, 200, { active });
      } catch {
        send(res, 400, { error: 'invalid slowdown' });
      }
    });
  });
  function handleTest(t: TestHooks, path: string, req: http.IncomingMessage, res: http.ServerResponse) {
    let raw = '';
    req.on('data', (c) => {
      raw += c;
      if (raw.length > 4096) req.destroy();
    });
    req.on('end', () => {
      try {
        const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
        if (path === '/test/load' && req.method === 'PUT') return send(res, 200, t.load(body));
        if (path === '/test/stats' && req.method === 'GET') return send(res, 200, t.stats());
        if (path === '/test/stats' && req.method === 'DELETE') {
          t.reset();
          return send(res, 200, { ok: true });
        }
        if (path === '/test/mark' && req.method === 'POST') {
          t.mark(body);
          return send(res, 200, { ok: true });
        }
        send(res, 404, { error: 'not found' });
      } catch {
        send(res, 400, { error: 'invalid request' });
      }
    });
  }
  return { server, slowdown: () => (active ? { [active.vendorId]: active.factor } : {}), active: () => active };
}
