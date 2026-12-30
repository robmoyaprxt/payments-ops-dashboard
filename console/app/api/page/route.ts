import { forward } from '../proxy.ts';

export const dynamic = 'force-dynamic';

// The time window of the transaction list belongs to the list only: the page queries never get it.
export async function GET(req: Request): Promise<Response> {
  const u = new URL(req.url);
  u.searchParams.delete('from');
  u.searchParams.delete('to');
  return forward('/page', u.search);
}
