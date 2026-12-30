// The capture module (D-05, R-AUTH-01 to R-AUTH-03). It runs inside the connector process.
//
// Inside a message's processing, record() only copies the allowlisted fields into a preallocated ring of slots. It does no
// JSON, no network, no logging, no card check and no code mapping. A producer loop, every 50 ms or when 500 events are waiting,
// derives the rest, checks for card numbers, serializes one batch, hands it to the sink and yields before the next batch.
import { randomUUID } from 'node:crypto';
import {
  SCHEMA_VERSION,
  classifyOutcome,
  containsCardNumber,
  messageClassOf,
  partitionKey,
  validAmountMinor,
  validLatencyMs,
  type HealthEvent,
  type TxnEvent,
} from '../../contract/src/index.ts';

// What the connector knows when processing of a message ends. Only the fields named below are copied; any other
// property of the source object (a card number, a raw message, a new field) is left behind (R-DATA-01, R-DATA-02).
export interface SourceMessage {
  tenantId?: string | null;
  vendorId: string;
  mti: string;
  family?: string | null;
  outcomeCode: string;
  amountMinor?: number | null;
  currency?: string | null;
  latencyMs?: number | null;
  [other: string]: unknown;
}
export interface OutMessage {
  key?: string;
  value: string;
}
export type Sink = (messages: OutMessage[]) => Promise<void>;

interface Slot {
  eventId: string;
  eventTimeMs: number;
  tenantId: string | null;
  vendorId: string;
  mti: string;
  family: string | null;
  outcomeCode: string;
  amountMinor: number | null;
  currency: string | null;
  latencyMs: number | null;
}
const emptySlot = (): Slot => ({
  eventId: '',
  eventTimeMs: 0,
  tenantId: null,
  vendorId: '',
  mti: '',
  family: null,
  outcomeCode: '',
  amountMinor: null,
  currency: null,
  latencyMs: null,
});

export interface CaptureOptions {
  instanceId: string;
  sink: Sink;
  bufferSize?: number; // R-AUTH-03: 10,000 events
  batchSize?: number; // 500 events per batch
  tickMs?: number; // 50 ms
  healthEveryMs?: number; // R-OPS-11: 5 s
  enabled?: boolean; // the global on/off switch (R-AUTH-04, prototype)
}

export interface CaptureStats {
  captured: number;
  dropped: number;
  rejectedCard: number;
  rejectedMti: number;
  rejectedNumber: number; // amountMinor or latencyMs outside its limits
  sent: number;
  buffered: number;
}

export class Capture {
  readonly instanceId: string;
  readonly startedAt = new Date().toISOString();
  private readonly sink: Sink;
  private readonly slots: Slot[];
  private readonly batchSize: number;
  private readonly tickMs: number;
  private readonly healthEveryMs: number;
  private enabled: boolean;
  private head = 0;
  private tail = 0;
  private count = 0;
  private captured = 0;
  private dropped = 0;
  private rejectedCard = 0;
  private rejectedMti = 0;
  private rejectedNumber = 0;
  private sent = 0;
  private draining = false;
  private kicked = false;
  private health: HealthEvent | null = null; // the reserved slot: only the newest health event is kept, buffer full or not
  private timers: ReturnType<typeof setInterval>[] = [];

  constructor(o: CaptureOptions) {
    this.instanceId = o.instanceId;
    this.sink = o.sink;
    this.slots = Array.from({ length: o.bufferSize ?? 10000 }, emptySlot);
    this.batchSize = o.batchSize ?? 500;
    this.tickMs = o.tickMs ?? 50;
    this.healthEveryMs = o.healthEveryMs ?? 5000;
    this.enabled = o.enabled ?? true;
  }

  setEnabled(on: boolean): void {
    this.enabled = on;
  }

  // Called when processing of any message ends, whatever its result (R-AUTH-03). Never throws, never waits.
  record(m: SourceMessage): void {
    if (!this.enabled) return;
    if (this.count === this.slots.length) {
      this.dropped++;
      return;
    } // buffer full: drop the new event and count it
    const s = this.slots[this.head];
    s.eventId = randomUUID();
    s.eventTimeMs = Date.now();
    s.tenantId = m.tenantId ?? null;
    s.vendorId = m.vendorId;
    s.mti = m.mti;
    s.family = m.family ?? null;
    s.outcomeCode = m.outcomeCode;
    s.amountMinor = m.amountMinor ?? null;
    s.currency = m.currency ?? null;
    s.latencyMs = m.latencyMs ?? null;
    this.head = (this.head + 1) % this.slots.length;
    this.count++;
    this.captured++;
    if (this.count >= this.batchSize && !this.kicked) {
      this.kicked = true;
      setImmediate(() => {
        this.kicked = false;
        void this.drain();
      });
    }
  }

  start(): void {
    this.timers.push(setInterval(() => void this.drain(), this.tickMs));
    this.timers.push(
      setInterval(() => {
        this.health = this.healthEvent();
      }, this.healthEveryMs),
    );
    this.health = this.healthEvent();
  }

  stop(): void {
    this.timers.forEach(clearInterval);
    this.timers = [];
  }

  stats(): CaptureStats {
    return {
      captured: this.captured,
      dropped: this.dropped,
      rejectedCard: this.rejectedCard,
      rejectedMti: this.rejectedMti,
      rejectedNumber: this.rejectedNumber,
      sent: this.sent,
      buffered: this.count,
    };
  }

  private healthEvent(): HealthEvent {
    return {
      kind: 'health',
      schemaVersion: SCHEMA_VERSION,
      instanceId: this.instanceId,
      startedAt: this.startedAt,
      sentAt: new Date().toISOString(),
      capturedTotal: this.captured,
      droppedTotal: this.dropped,
    };
  }

  // Derives the remaining fields and applies the card guard, outside the message's processing.
  private toMessage(s: Slot): OutMessage | null {
    const messageClass = messageClassOf(s.mti);
    if (!messageClass) {
      this.rejectedMti++;
      return null;
    }
    if (
      [s.tenantId, s.vendorId, s.mti, s.family, s.outcomeCode, s.currency].some(
        (v) => v != null && containsCardNumber(v),
      )
    ) {
      this.rejectedCard++;
      return null;
    }
    // The numeric fields could carry a card number as a number: only values within their limits pass.
    if (!validAmountMinor(s.amountMinor) || !validLatencyMs(s.latencyMs)) {
      this.rejectedNumber++;
      return null;
    }
    const e: TxnEvent = {
      kind: 'txn',
      schemaVersion: SCHEMA_VERSION,
      eventId: s.eventId,
      eventTime: new Date(s.eventTimeMs).toISOString(),
      tenantId: s.tenantId,
      vendorId: s.vendorId,
      instanceId: this.instanceId,
      mti: s.mti,
      messageClass,
      family: s.family,
      outcomeCode: s.outcomeCode,
      outcomeClass: classifyOutcome(s.vendorId, s.outcomeCode),
      amountMinor: s.amountMinor,
      currency: s.currency,
      latencyMs: s.latencyMs === null ? null : Math.round(s.latencyMs), // the column is an integer
    };
    return { key: partitionKey(e), value: JSON.stringify(e) };
  }

  // One batch at a time. While the sink is stuck (Kafka down) the next batch is not taken, so the buffer fills and then
  // drops new events; after recovery the buffered events go out, older first.
  private async drain(): Promise<void> {
    if (this.draining) return;
    this.draining = true;
    try {
      while (this.count > 0 || this.health) {
        const batch: OutMessage[] = [];
        let events = 0;
        for (let n = 0; n < this.batchSize && this.count > 0; n++) {
          const m = this.toMessage(this.slots[this.tail]);
          this.tail = (this.tail + 1) % this.slots.length;
          this.count--;
          if (m) {
            batch.push(m);
            events++;
          }
        }
        if (this.health) {
          const h = this.health;
          this.health = null;
          batch.push({ key: partitionKey(h), value: JSON.stringify(h) });
        }
        if (batch.length === 0) continue;
        try {
          await this.sink(batch);
          this.sent += events;
        } catch {
          this.dropped += events;
        } // events the client could not deliver are lost, and counted
        await new Promise<void>((r) => setImmediate(r)); // yield to the event loop between batches
      }
    } finally {
      this.draining = false;
    }
  }
}
