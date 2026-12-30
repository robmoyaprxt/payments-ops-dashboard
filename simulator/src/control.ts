// The simulated incident (task 8): one vendor's decisions run slower. The control port is reached only through the query API, which
// checks that the user is a platform operator; it is not published outside the compose network.
import http from 'node:http';
import { VENDORS } from './traffic.ts';

export interface Slowdown {
  vendorId: string;
  factor: number;
  since: string;
}

export function createControl(): {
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
    if (new URL(req.url ?? '/', 'http://x').pathname !== '/slowdown') return send(res, 404, { error: 'not found' });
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
  return { server, slowdown: () => (active ? { [active.vendorId]: active.factor } : {}), active: () => active };
}
