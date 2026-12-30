// Lets callers that ask for the same thing at the same time share one run of it, and keeps the result for a short time after
// it finishes. An error is never kept: everyone waiting on that run gets it, and the next call runs again.
export function createShare<T>(ttlMs: number, now: () => number = () => performance.now()) {
  const held = new Map<string, { result: Promise<T>; doneAt?: number }>();
  const expired = (e: { doneAt?: number }) => e.doneAt !== undefined && now() - e.doneAt >= ttlMs;
  return (key: string, run: () => Promise<T>): Promise<T> => {
    for (const [k, e] of held) if (expired(e)) held.delete(k);
    const current = held.get(key);
    if (current) return current.result;
    const entry: { result: Promise<T>; doneAt?: number } = {
      result: run().then(
        (value) => {
          entry.doneAt = now();
          return value;
        },
        (error) => {
          held.delete(key);
          throw error;
        },
      ),
    };
    held.set(key, entry);
    return entry.result;
  };
}
