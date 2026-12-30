// R-VIEW-09: each minute is complete, partial or has no data, and zero is shown only in a complete minute.
export type MinuteState = 'complete' | 'partial' | 'no_data';

export const HEALTH_EXPECTED_PER_MINUTE = 12; // one health event every 5 s
export const HEALTH_REQUIRED_PER_MINUTE = 10;
// A health event is sent every 5 s, then travels through Kafka and ingest and waits for the next poll. For the current minute the
// events due are counted up to this long ago, so a minute is never flashed as partial while its first health events are still arriving.
export const HEALTH_LAG_MS = 10000;

// he: health events received in the minute. For the current minute only the events due so far, less the time they take to arrive,
// are expected, so the requirement scales with the seconds elapsed, rounded down. hasEvents: the minute has transaction events.
export function minuteState(o: {
  he: number;
  drops: boolean;
  hasEvents: boolean;
  minuteStartMs: number;
  nowMs: number;
}): MinuteState {
  const elapsed = o.nowMs - o.minuteStartMs;
  const current = elapsed < 60000;
  const due = current ? Math.floor(Math.max(0, elapsed - HEALTH_LAG_MS) / 5000) : HEALTH_EXPECTED_PER_MINUTE;
  const required = current
    ? Math.floor((due * HEALTH_REQUIRED_PER_MINUTE) / HEALTH_EXPECTED_PER_MINUTE)
    : HEALTH_REQUIRED_PER_MINUTE;
  // Nothing due yet (the first 15 s of the current minute): not judged incomplete. Drops always count.
  if (!o.drops && (due === 0 || (o.he >= required && o.he > 0))) return 'complete';
  if (o.he > 0 || o.hasEvents) return 'partial';
  return 'no_data';
}
