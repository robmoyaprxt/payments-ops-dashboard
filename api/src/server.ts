// The query API (R-ARCH-01, A-15): the only reader of transaction data. It takes the tenant from the session, never from the
// request, and the database enforces the scope a second time (R-SEC-01, R-SEC-02).
//
// The session is a stub (A-03): the existing console would authenticate the user and send the role in the x-ops-session
// header, "platform" or "tenant:<id>". Anything that can reach this port can claim a role, so in the prototype it is bound to
// localhost and reached through the console's proxy only.
import http from 'node:http';
import type pg from 'pg';
import { runPage, runTransactions } from './queries.ts';
import type { View } from './scope.ts';
import type { Mode } from '../../contract/src/page.ts';

export interface Session {
  role: 'platform' | 'tenant';
  tenant?: string;
}
export type Logger = (entry: Record<string, unknown>) => void;

const ID = /^[A-Za-z0-9_-]{1,32}$/;
const MTI = /^\d{4}$/;
const CODE = /^[A-Za-z0-9]{1,4}$/;
const CURSOR = /^\d{4}-\d{2}-\d{2}T[\d:.]+Z\|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const OUTCOME_CLASSES = new Set(['approved', 'declined', 'system_error', 'format_error', 'timeout', 'unmapped']);
const RANGES: Record<string, number> = { '1h': 1, '6h': 6, '24h': 24 };

export function parseSession(header: string | undefined): Session | null {
  if (header === 'platform') return { role: 'platform' };
  const m = /^tenant:([A-Za-z0-9_-]{1,32})$/.exec(header ?? '');
  return m ? { role: 'tenant', tenant: m[1] } : null;
}

function send(res: http.ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(text),
  });
  res.end(text);
}

// The filters of a request, checked, as the scope the queries run in. A tenant user's scope is its own tenant; naming another one is
// refused with 403 and logged (R-SEC-01). Naming its own, or none, is fine.
type Read = { view: View; hours: number; q: URLSearchParams } | { status: number; body: unknown };
function readView(url: URL, session: Session, log: Logger): Read {
  const q = url.searchParams;
  const tenant = q.get('tenant'),
    vendor = q.get('vendor'),
    family = q.get('family'),
    outcomeClass = q.get('outcomeClass');
  const mti = q.get('mti'),
    outcomeCode = q.get('outcomeCode'),
    minLatencyRaw = q.get('minLatency'),
    range = q.get('range');
  const minLatency = minLatencyRaw === null ? undefined : Number(minLatencyRaw);
  const bad =
    [tenant, vendor, family].some((v) => v !== null && !ID.test(v)) ||
    (outcomeClass !== null && !OUTCOME_CLASSES.has(outcomeClass)) ||
    (mti !== null && !MTI.test(mti)) ||
    (outcomeCode !== null && !CODE.test(outcomeCode)) ||
    (range !== null && !(range in RANGES)) ||
    (minLatency !== undefined && !(Number.isInteger(minLatency) && minLatency >= 0 && minLatency <= 30000));
  if (bad) return { status: 400, body: { error: 'invalid parameter' } };
  if (session.role === 'tenant' && tenant !== null && tenant !== session.tenant) {
    log({
      level: 'warn',
      event: 'tenant_mismatch',
      sessionTenant: session.tenant,
      requestedTenant: tenant,
      path: url.pathname,
    });
    return { status: 403, body: { error: 'forbidden' } };
  }
  const view: View = {
    name: 'page',
    scope: session.role,
    tenant: session.role === 'tenant' ? session.tenant : (tenant ?? undefined),
    vendor: vendor ?? undefined,
    family: family ?? undefined,
    minLatency,
    outcomeClass: outcomeClass ?? undefined,
    mti: mti ?? undefined,
    outcomeCode: outcomeCode ?? undefined,
  };
  return { view, hours: RANGES[range ?? '24h'], q };
}

const isoOrNull = (v: string | null): string | null | undefined => {
  if (v === null) return null;
  const t = Date.parse(v);
  return Number.isFinite(t) ? new Date(t).toISOString() : undefined;
};

const readBody = (req: http.IncomingMessage): Promise<string> =>
  new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (c) => {
      raw += c;
      if (raw.length > 1024) {
        reject(new Error('body too large'));
        req.destroy();
      }
    });
    req.on('end', () => resolve(raw));
    req.on('error', reject);
  });

// The simulated incident (task 8): operators only. The query API checks the role and passes the request to the simulator's control port.
async function incident(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  session: Session,
  log: Logger,
  simulatorUrl: string | undefined,
): Promise<void> {
  if (session.role !== 'platform') {
    log({ level: 'warn', event: 'incident_refused', sessionTenant: session.tenant, method: req.method });
    return send(res, 403, { error: 'forbidden' });
  }
  if (!simulatorUrl) return send(res, 501, { error: 'no simulator configured' });
  if (!['GET', 'PUT', 'DELETE'].includes(req.method ?? '')) return send(res, 405, { error: 'method not allowed' });
  let body: string | undefined;
  if (req.method === 'PUT') {
    body = await readBody(req);
    try {
      const { vendorId, factor } = JSON.parse(body);
      if (!ID.test(vendorId) || !Number.isInteger(factor) || factor < 2 || factor > 10) throw new Error('invalid');
    } catch {
      return send(res, 400, { error: 'invalid parameter' });
    }
    log({ level: 'info', event: 'incident_start', request: JSON.parse(body) });
  } else if (req.method === 'DELETE') log({ level: 'info', event: 'incident_stop' });
  try {
    const r = await fetch(`${simulatorUrl}/slowdown`, { method: req.method, body, signal: AbortSignal.timeout(3000) });
    send(res, r.status, await r.json());
  } catch {
    send(res, 502, { error: 'simulator unreachable' });
  }
}

export function createApp(
  pool: pg.Pool,
  log: Logger = (e) => console.log(JSON.stringify(e)),
  options: { simulatorUrl?: string } = {},
): http.Server {
  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://api');
      if (url.pathname === '/health') return send(res, 200, { ok: true });
      const known =
        url.pathname === '/incident' ||
        (req.method === 'GET' && (url.pathname === '/page' || url.pathname === '/transactions'));
      if (!known) return send(res, 404, { error: 'not found' });

      const session = parseSession(req.headers['x-ops-session'] as string | undefined);
      if (!session) return send(res, 401, { error: 'no session' });
      if (url.pathname === '/incident') return await incident(req, res, session, log, options.simulatorUrl);
      const read = readView(url, session, log);
      if ('status' in read) return send(res, read.status, read.body);
      const { view, hours, q } = read;

      if (url.pathname === '/transactions') {
        const from = isoOrNull(q.get('from')),
          to = isoOrNull(q.get('to')),
          before = q.get('before');
        if (from === undefined || to === undefined || (before !== null && !CURSOR.test(before)))
          return send(res, 400, { error: 'invalid parameter' });
        return send(
          res,
          200,
          await runTransactions(pool, view, {
            from: from ?? undefined,
            to: to ?? undefined,
            before: before ?? undefined,
            hours,
          }),
        );
      }

      const mode = (q.get('mode') ?? 'full') as Mode;
      if (mode !== 'full' && mode !== 'poll') return send(res, 400, { error: 'invalid parameter' });
      const page = await runPage(pool, view, { mode, hours });
      if (page.error) {
        log({ level: 'error', event: 'query_failed', error: page.error });
        return send(res, /timeout/i.test(page.error) ? 504 : 500, { error: 'query failed' });
      }
      send(res, 200, page.response);
    } catch (e) {
      log({ level: 'error', event: 'request_failed', error: (e as Error).message });
      send(res, 500, { error: 'internal error' });
    }
  });
}
