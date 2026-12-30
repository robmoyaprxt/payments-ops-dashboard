import { forward } from '../proxy.ts';

export const dynamic = 'force-dynamic';

// The simulated incident. The query API refuses it unless the session is a platform operator.
export async function GET(): Promise<Response> {
  return forward('/incident', '');
}
export async function PUT(req: Request): Promise<Response> {
  return forward('/incident', '', { method: 'PUT', body: await req.text() });
}
export async function DELETE(): Promise<Response> {
  return forward('/incident', '', { method: 'DELETE' });
}
