// R-VIEW-09: each minute is complete, partial or has no data, and zero is shown only in a complete minute.
export type MinuteState = 'complete' | 'partial' | 'no_data';

export const HEALTH_EXPECTED_PER_MINUTE = 12;   // one health event every 5 s
export const HEALTH_REQUIRED_PER_MINUTE = 10;

// he: health events received in the minute. For the current minute only the events due so far are expected, so the
// requirement scales with the seconds elapsed, rounded down. hasEvents: the minute has transaction events.
export function minuteState(o: { he: number; drops: boolean; hasEvents: boolean; minuteStartMs: number; nowMs: number }): MinuteState {
  const elapsed = o.nowMs - o.minuteStartMs;
  const due = elapsed >= 60000 ? HEALTH_EXPECTED_PER_MINUTE : Math.floor(Math.max(0, elapsed) / 5000);
  const required = elapsed >= 60000 ? HEALTH_REQUIRED_PER_MINUTE : Math.floor((due * HEALTH_REQUIRED_PER_MINUTE) / HEALTH_EXPECTED_PER_MINUTE);
  // In the first 5 s of the current minute no health event is due yet, so the minute is not yet judged incomplete.
  if (!o.drops && (due === 0 || (o.he >= required && o.he > 0))) return 'complete';
  if (o.he > 0 || o.hasEvents) return 'partial';
  return 'no_data';
}
