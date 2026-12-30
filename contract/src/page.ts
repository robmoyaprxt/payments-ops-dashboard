// What the query API sends to the console for one page (D-03). Shared by the API, the console and the benchmark harness.
export type Mode = 'full' | 'poll';
export type Window = [string, string];   // start and end as ISO strings, aligned to the minute

// Counts by outcome class and a sparse latency histogram ([bucket, count] pairs) per minute, authorization and financial
// requests only. The console sums and merges them into the totals, rates and window percentiles, so a poll that replaces
// the last 5 minutes keeps every figure consistent.
export interface MinuteData { m: string; c: Record<string, number>; h: [number, number][] }

export interface Breakdowns {
  vendor: Record<string, { all: number; af: number }>;
  outcome: Record<string, { all: number; af: number }>;
  messageClass: Record<string, { all: number; af: number }>;
  tenant?: Record<string, { all: number; af: number }>;   // platform operators only
  family: Record<string, Record<string, number>>;         // family -> outcome class -> count, authorization and financial only
}

// Health events received in the minute (12 are expected) and whether drops were counted in it (R-VIEW-09).
export interface CoverageMinute { m: string; he: number; d: boolean }

export type VendorState = 'connected' | 'disconnected' | 'unknown';
export interface VendorStatus { vendorId: string; state: VendorState; lastHeartbeatAt?: string }   // lastHeartbeatAt: platform only
export interface InstanceHealth { instanceId: string; partition: number; sentAt: string; capturedTotal: number; droppedTotal: number }

// Derived by the query API (R-VIEW-06, R-VIEW-08). Heartbeat rows and instance details never reach a tenant user (R-VIEW-10).
export interface PageStatus {
  serverNow: string;
  newestHealthEvent: string | null;
  dataAgeMs: number | null;
  vendors: VendorStatus[];
  instances?: InstanceHealth[];   // platform operators only
}

export interface PageResponse {
  mode: Mode;
  window: Window;
  minutes: MinuteData[];
  breakdowns: Breakdowns;
  list: Record<string, unknown>[];
  coverage: CoverageMinute[];
  status: PageStatus;
}
