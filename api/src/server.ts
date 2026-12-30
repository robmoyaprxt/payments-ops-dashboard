// The query API (R-ARCH-01, A-15): the only reader of transaction data. It takes the tenant from the session, never from the
// request, and the database enforces the scope a second time (R-SEC-01, R-SEC-02).
//
// The session is a stub (A-03): the existing console would authenticate the user and send the role in the x-ops-session
// header, "platform" or "tenant:<id>". Anything that can reach this port can claim a role, so in the prototype it is bound to
// localhost and reached through the console's proxy only.
import http from 'node:http';
import type pg from 'pg';
import { runPage } from './queries.ts';
import type { View } from './scope.ts';
import type { Mode } from '../../contract/src/page.ts';

export interface Session { role: 'platform' | 'tenant'; tenant?: string }
export type Logger = (entry: Record<string, unknown>) => void;

const ID = /^[A-Za-z0-9_-]{1,32}$/;
const OUTCOME_CLASSES = new Set(['approved', 'declined', 'system_error', 'format_error', 'timeout', 'unmapped']);

export function parseSession(header: string | undefined): Session | null {
  if (header === 'platform') return { role: 'platform' };
  const m = /^tenant:([A-Za-z0-9_-]{1,32})$/.exec(header ?? '');
  return m ? { role: 'tenant', tenant: m[1] } : null;
}

function send(res: http.ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', 'content-length': Buffer.byteLength(text) });
  res.end(text);
}

export function createApp(pool: pg.Pool, log: Logger = (e) => console.log(JSON.stringify(e))): http.Server {
  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://api');
      if (url.pathname === '/health') return send(res, 200, { ok: true });
      if (req.method !== 'GET' || url.pathname !== '/page') return send(res, 404, { error: 'not found' });

      const session = parseSession(req.headers['x-ops-session'] as string | undefined);
      if (!session) return send(res, 401, { error: 'no session' });

      const q = url.searchParams;
      const tenant = q.get('tenant'), vendor = q.get('vendor'), family = q.get('family'), outcomeClass = q.get('outcomeClass');
      const minLatencyRaw = q.get('minLatency'), mode = (q.get('mode') ?? 'full') as Mode;
      const minLatency = minLatencyRaw === null ? undefined : Number(minLatencyRaw);
      if ((mode !== 'full' && mode !== 'poll') || [tenant, vendor, family].some((v) => v !== null && !ID.test(v))
          || (outcomeClass !== null && !OUTCOME_CLASSES.has(outcomeClass))
          || (minLatency !== undefined && !(Number.isInteger(minLatency) && minLatency >= 0 && minLatency <= 30000))) {
        return send(res, 400, { error: 'invalid parameter' });
      }

      // R-SEC-01: a tenant user naming another tenant is refused and the attempt is logged. Naming its own tenant is fine.
      if (session.role === 'tenant' && tenant !== null && tenant !== session.tenant) {
        log({ level: 'warn', event: 'tenant_mismatch', sessionTenant: session.tenant, requestedTenant: tenant, path: url.pathname });
        return send(res, 403, { error: 'forbidden' });
      }

      const view: View = {
        name: 'page', scope: session.role,
        tenant: session.role === 'tenant' ? session.tenant : (tenant ?? undefined),
        vendor: vendor ?? undefined, family: family ?? undefined, minLatency, outcomeClass: outcomeClass ?? undefined,
      };
      const page = await runPage(pool, view, 'rollup2', mode, undefined, false);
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
