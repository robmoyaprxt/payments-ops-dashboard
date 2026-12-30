import {
  MESSAGE_CLASSES,
  OUTCOME_CLASSES,
  SCHEMA_VERSION,
  type HealthEvent,
  type MessageClass,
  type OutcomeClass,
  type TxnEvent,
  type WireEvent,
} from './event.ts';
import { validAmountMinor, validLatencyMs } from './limits.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const str = (v: unknown): v is string => typeof v === 'string' && v.length > 0;
const strOrNull = (v: unknown): v is string | null => v === null || typeof v === 'string';
const numOrNull = (v: unknown): v is number | null => v === null || (typeof v === 'number' && Number.isFinite(v));

// Ingest does not trust the topic: a message that is not valid JSON, has a newer schema version than this code knows, or
// lacks a required field is rejected (null). Optional fields added later by newer producers are ignored (R-DATA-07).
export function parseWireEvent(raw: Buffer | string): WireEvent | null {
  let o: Record<string, unknown>;
  try {
    o = JSON.parse(raw.toString());
  } catch {
    return null;
  }
  if (!o || typeof o !== 'object' || typeof o.schemaVersion !== 'number' || o.schemaVersion > SCHEMA_VERSION)
    return null;
  if (o.kind === 'health') {
    if (
      !str(o.instanceId) ||
      !str(o.startedAt) ||
      !str(o.sentAt) ||
      !numOrNull(o.capturedTotal) ||
      !numOrNull(o.droppedTotal)
    )
      return null;
    if (Number.isNaN(Date.parse(o.sentAt)) || Number.isNaN(Date.parse(o.startedAt))) return null;
    return {
      kind: 'health',
      schemaVersion: o.schemaVersion,
      instanceId: o.instanceId,
      startedAt: o.startedAt,
      sentAt: o.sentAt,
      capturedTotal: o.capturedTotal ?? 0,
      droppedTotal: o.droppedTotal ?? 0,
    } satisfies HealthEvent;
  }
  if (o.kind !== 'txn') return null;
  if (
    !str(o.eventId) ||
    !UUID.test(o.eventId) ||
    !str(o.eventTime) ||
    Number.isNaN(Date.parse(o.eventTime)) ||
    !strOrNull(o.tenantId) ||
    !str(o.vendorId) ||
    !str(o.instanceId) ||
    !str(o.mti) ||
    !(MESSAGE_CLASSES as readonly string[]).includes(o.messageClass as string) ||
    !strOrNull(o.family) ||
    !str(o.outcomeCode) ||
    !(OUTCOME_CLASSES as readonly string[]).includes(o.outcomeClass as string) ||
    !validAmountMinor(o.amountMinor) ||
    !strOrNull(o.currency) ||
    !validLatencyMs(o.latencyMs)
  )
    return null;
  return {
    kind: 'txn',
    schemaVersion: o.schemaVersion,
    eventId: o.eventId,
    eventTime: o.eventTime,
    tenantId: o.tenantId,
    vendorId: o.vendorId,
    instanceId: o.instanceId,
    mti: o.mti,
    messageClass: o.messageClass as MessageClass,
    family: o.family,
    outcomeCode: o.outcomeCode,
    outcomeClass: o.outcomeClass as OutcomeClass,
    amountMinor: o.amountMinor,
    currency: o.currency,
    latencyMs: o.latencyMs,
  };
}
