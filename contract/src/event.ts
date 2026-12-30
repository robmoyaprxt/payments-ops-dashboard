// The Kafka event contract (R-ARCH-01): the only thing capture and ingest share. It changes only by adding optional
// fields; a breaking change uses a new schema version (R-DATA-07).
export const SCHEMA_VERSION = 1;

export const MESSAGE_CLASSES = ['authorization', 'financial', 'advice', 'reversal', 'network'] as const;
export const OUTCOME_CLASSES = ['approved', 'declined', 'system_error', 'format_error', 'timeout', 'unmapped'] as const;
export type MessageClass = (typeof MESSAGE_CLASSES)[number];
export type OutcomeClass = (typeof OUTCOME_CLASSES)[number];

// One message processed by the connector, as it travels on the topic. Only these fields exist (R-DATA-01).
export interface TxnEvent {
  kind: 'txn';
  schemaVersion: number;
  eventId: string;
  eventTime: string; // ISO 8601, set once at capture when processing ends
  tenantId: string | null; // null: heartbeats and unroutable messages (R-DATA-06)
  vendorId: string;
  instanceId: string;
  mti: string;
  messageClass: MessageClass;
  family: string | null;
  outcomeCode: string;
  outcomeClass: OutcomeClass;
  amountMinor: number | null;
  currency: string | null;
  latencyMs: number | null;
}

// Sent every 5 s by each capture instance, with cumulative counters (R-OPS-11).
export interface HealthEvent {
  kind: 'health';
  schemaVersion: number;
  instanceId: string;
  startedAt: string;
  sentAt: string;
  capturedTotal: number;
  droppedTotal: number;
}

export type WireEvent = TxnEvent | HealthEvent;

// The source fields capture copies from a message (R-DATA-01). Everything else on the source is left behind.
export const COPIED_SOURCE_FIELDS = [
  'tenantId',
  'vendorId',
  'mti',
  'family',
  'outcomeCode',
  'amountMinor',
  'currency',
  'latencyMs',
] as const;

// D-02: the key is the tenant id, else the vendor id (heartbeats, unroutable messages). Health events use the instance id,
// so one instance's health events stay on one partition (the prototype judges coverage on all of them; per-partition
// health events are design only, R-OPS-11).
export function partitionKey(e: WireEvent): string | undefined {
  if (e.kind === 'health') return e.instanceId;
  return e.tenantId ?? e.vendorId ?? undefined;
}
