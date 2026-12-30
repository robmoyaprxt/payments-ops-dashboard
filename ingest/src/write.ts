// Writes one batch so that bad data cannot stop the pipeline and an unavailable database cannot lose events.
import type { HealthEvent, TxnEvent } from '../../contract/src/index.ts';
import { classifyDbError, sqlState } from './errors.ts';
import type { HealthRow } from './batch.ts';

export type WriteFn = (events: TxnEvent[], health: HealthRow[]) => Promise<void>;
export interface Skipped {
  id: string;
  code: string;
}
export interface Hooks {
  retryDelayMs?: number;
  onRetry?: (e: unknown) => void;
}

// The error that makes the consumer stop without committing offsets: Kafka keeps the events (D-04).
export class Fatal extends Error {
  reason: 'no_partition' | 'unclassified';
  constructor(reason: 'no_partition' | 'unclassified', cause: unknown) {
    super(`${reason}: ${(cause as Error).message}`, { cause });
    this.reason = reason;
  }
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

// 1. The whole batch goes in as one transaction. A connection or availability error is retried until it works.
// 2. If the database refuses the data, each event is written alone, in its own transaction: the good ones go in, the bad ones are
//    skipped and counted. Rollups follow the events that went in, because each write is one transaction (R-DATA-11).
// 3. A missing partition or an error that is neither of these throws Fatal.
export async function writeResilient(
  write: WriteFn,
  events: TxnEvent[],
  health: HealthRow[],
  hooks: Hooks = {},
): Promise<{ skipped: Skipped[] }> {
  const attempt = async (events: TxnEvent[], health: HealthRow[]): Promise<unknown | null> => {
    for (;;) {
      try {
        await write(events, health);
        return null;
      } catch (e) {
        const kind = classifyDbError(e);
        if (kind === 'transient') {
          hooks.onRetry?.(e);
          await sleep(hooks.retryDelayMs ?? 1000);
          continue;
        }
        if (kind === 'bad_data') return e;
        throw new Fatal(kind, e);
      }
    }
  };
  if ((await attempt(events, health)) === null) return { skipped: [] };
  const skipped: Skipped[] = [];
  for (const e of events) {
    const err = await attempt([e], []);
    if (err) skipped.push({ id: e.eventId, code: sqlState(err) });
  }
  for (const h of health) {
    const err = await attempt([], [h]);
    if (err) skipped.push({ id: `${(h.event as HealthEvent).instanceId}@${h.event.sentAt}`, code: sqlState(err) });
  }
  return { skipped };
}
