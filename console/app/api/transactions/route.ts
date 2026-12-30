import { forward } from '../proxy.ts';

export const dynamic = 'force-dynamic';

export async function GET(req: Request): Promise<Response> {
  return forward('/transactions', new URL(req.url).search);
}
