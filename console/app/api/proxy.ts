// Stands in for the existing console's backend (A-03, A-15): it reads the role the role switcher chose and passes it to the query API
// as the session. The browser never talks to the query API directly.
import { cookies } from 'next/headers';

const SESSION = /^(platform|tenant:[A-Za-z0-9_-]{1,32})$/;

export async function forward(
  path: string,
  search: string,
  init: { method?: string; body?: string } = {},
): Promise<Response> {
  // No cookie: the demo opens as a platform operator. A cookie that is not a valid role is refused, never widened.
  const raw = (await cookies()).get('ops_session')?.value ?? 'platform';
  if (!SESSION.test(raw)) return Response.json({ error: 'invalid session' }, { status: 401 });
  try {
    const upstream = await fetch(`${process.env.API_URL ?? 'http://127.0.0.1:4100'}${path}${search}`, {
      method: init.method ?? 'GET',
      body: init.body,
      cache: 'no-store',
      headers: { 'x-ops-session': raw, ...(init.body ? { 'content-type': 'application/json' } : {}) },
    });
    return new Response(upstream.body, {
      status: upstream.status,
      headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
    });
  } catch {
    return Response.json({ error: 'query API unreachable' }, { status: 502 });
  }
}
