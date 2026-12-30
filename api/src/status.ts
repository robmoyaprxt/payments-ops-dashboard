// The status the query API derives for a page (R-VIEW-06, R-VIEW-08, R-VIEW-10).
import type { InstanceHealth, PageStatus, VendorStatus } from '../../contract/src/page.ts';

// Health events arrive every 5 s. Without one for 3 intervals the pipeline cannot tell what the vendors are doing.
export const HEALTH_STALE_MS = 15000;
const HEARTBEAT_INTERVALS = 3;

export interface StatusRows {
  vendors: { vendor_id: string; last_heartbeat_at: Date; heartbeat_interval_s: number }[];
  dataAge?: { newest: Date | null; server_now: Date };
  instances?: {
    instance_id: string;
    kafka_partition: number;
    sent_at: Date;
    captured_total: string | number;
    dropped_total: string | number;
  }[];
}

// Vendor state (R-VIEW-08):
//   unknown       the health events are missing, so the pipeline cannot tell (Kafka or ingest stopped);
//   disconnected  health events keep arriving but the vendor's heartbeats stopped for 3 intervals;
//   connected     otherwise.
// The prototype judges health on all health events, not on the vendor's own partition (design 2a).
export function vendorState(heartbeatAgeMs: number, intervalS: number, healthFresh: boolean): VendorStatus['state'] {
  if (!healthFresh) return 'unknown';
  return heartbeatAgeMs > HEARTBEAT_INTERVALS * intervalS * 1000 ? 'disconnected' : 'connected';
}

export function deriveStatus(r: StatusRows, platform: boolean): PageStatus {
  const serverNow = r.dataAge?.server_now ?? new Date();
  const newest = r.dataAge?.newest ?? null;
  const dataAgeMs = newest ? serverNow.getTime() - newest.getTime() : null;
  const healthFresh = dataAgeMs !== null && dataAgeMs <= HEALTH_STALE_MS;
  const vendors: VendorStatus[] = [...r.vendors]
    .sort((a, b) => a.vendor_id.localeCompare(b.vendor_id))
    .map((v) => ({
      vendorId: v.vendor_id,
      state: vendorState(serverNow.getTime() - v.last_heartbeat_at.getTime(), v.heartbeat_interval_s, healthFresh),
      ...(platform ? { lastHeartbeatAt: v.last_heartbeat_at.toISOString() } : {}), // heartbeat rows never reach a tenant (R-VIEW-10)
    }));
  const status: PageStatus = {
    serverNow: serverNow.toISOString(),
    newestHealthEvent: newest?.toISOString() ?? null,
    dataAgeMs,
    vendors,
  };
  if (platform) {
    status.instances = (r.instances ?? []).map((i): InstanceHealth => ({
      instanceId: i.instance_id,
      partition: i.kafka_partition,
      sentAt: i.sent_at.toISOString(),
      capturedTotal: Number(i.captured_total),
      droppedTotal: Number(i.dropped_total),
    }));
  }
  return status;
}
