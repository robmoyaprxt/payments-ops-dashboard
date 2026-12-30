// How the page names things for people. The internal id "v2" stays in the URL and the API; the page says "Vendor 2".
import type { VendorState, VendorStatus } from '../../contract/src/page.ts';

export const vendorName = (id: string): string => (/^v\d+$/.test(id) ? `Vendor ${id.slice(1)}` : id);

export const CONNECTIONS_MEANING =
  "Each vendor's link to the platform, judged from the heartbeats it sends about once a minute, and from the health events that show whether the pipeline can tell.";

export const STATE_MEANING: Record<VendorState, string> = {
  connected: 'Connected: heartbeats from this vendor are arriving.',
  disconnected:
    'Disconnected: health events keep arriving but this vendor has sent no heartbeat for 3 intervals, so its link is probably down.',
  unknown:
    'Unknown: health events are missing, so the pipeline cannot tell. Kafka or ingest may be stopped; it does not mean the vendor is down.',
};

// The tooltip of a vendor's status. Only platform operators get the time of the last heartbeat; a tenant user never sees heartbeat
// data (R-VIEW-10), and the API does not send it.
export function vendorTitle(v: VendorStatus, platform: boolean, nowMs: number): string {
  const base = `${vendorName(v.vendorId)}. ${STATE_MEANING[v.state]}`;
  if (!platform || !v.lastHeartbeatAt) return base;
  const at = new Date(v.lastHeartbeatAt);
  const age = Math.max(0, Math.round((nowMs - at.getTime()) / 1000));
  return `${base} Last heartbeat ${at.toLocaleTimeString('en-US', { hour12: false })} (${age} s ago).`;
}
