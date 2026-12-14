const WINDOW_MS = 60_000;
const MAX_WINDOWS = 10_000;

export type Window = { startedAt: number; count: number };

export function windowRetryAfter(
  open: Map<string, Window>,
  maximum: number,
  key: string,
  now: number
): number | null {
  const current = open.get(key);
  if (current === undefined || now - current.startedAt >= WINDOW_MS) {
    open.delete(key);
    if (open.size >= MAX_WINDOWS) {
      // Prune only expired windows. Evicting a live window would reset its owner's limit, so a
      // new key waits for the earliest live window to end instead of displacing one.
      let earliestEnd = Number.POSITIVE_INFINITY;
      for (const [otherKey, other] of open) {
        if (now - other.startedAt >= WINDOW_MS) open.delete(otherKey);
        else earliestEnd = Math.min(earliestEnd, other.startedAt + WINDOW_MS);
      }
      if (open.size >= MAX_WINDOWS) {
        return Math.min(60, Math.max(1, Math.ceil((earliestEnd - now) / 1000)));
      }
    }
    open.set(key, { startedAt: now, count: 1 });
    return null;
  }
  if (current.count < maximum) {
    current.count += 1;
    return null;
  }
  return Math.min(60, Math.max(1, Math.ceil((current.startedAt + WINDOW_MS - now) / 1000)));
}
