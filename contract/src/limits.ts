// The values the two numeric fields may hold. A card number is 13 to 19 digits, so it cannot pass as either one. Capture
// applies them before the topic and ingest applies them again. Null is allowed for both.
export const MAX_AMOUNT_MINOR = 999_999_999_999;
export const MAX_LATENCY_MS = 600_000;

export const validAmountMinor = (v: unknown): v is number | null =>
  v === null || (Number.isInteger(v) && (v as number) >= 0 && (v as number) <= MAX_AMOUNT_MINOR);
export const validLatencyMs = (v: unknown): v is number | null =>
  v === null || (typeof v === 'number' && v >= 0 && v <= MAX_LATENCY_MS);
