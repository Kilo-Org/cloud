const WINDOW_MS = 60_000;
const MAX_WINDOWS = 10_000;

export type Window = { startedAt: number; count: number };

/**
 * Tracks the last `startedAt` inserted at the tail of each map, or NaN once entries are not known
 * to be in non-decreasing `startedAt` order. Missing state means the map was not populated by us.
 */
const orderState = new WeakMap<Map<string, Window>, number>();

function readOrderState(open: Map<string, Window>): number {
  if (open.size === 0) return Number.NEGATIVE_INFINITY;
  const state = orderState.get(open);
  return state === undefined ? Number.NaN : state;
}

/**
 * The seconds until a writer's refusal window ends once it is spent; null while it is not.
 * Read-only: unlike `windowRetryAfter`, it never inserts, deletes, or increments entries.
 */
export function peekWindowRetryAfter(
  open: Map<string, Window>,
  maximum: number,
  key: string,
  now: number
): number | null {
  const current = open.get(key);
  if (current === undefined || now - current.startedAt >= WINDOW_MS) return null;
  if (current.count < maximum) return null;
  return Math.min(60, Math.max(1, Math.ceil((current.startedAt + WINDOW_MS - now) / 1000)));
}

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
      const state = readOrderState(open);
      if (Number.isNaN(state)) {
        // Order is unknown, so scan every entry to find expired windows and the earliest live end.
        let lastStartedAt: number | undefined;
        let ordered = true;
        for (const [otherKey, other] of open) {
          if (now - other.startedAt >= WINDOW_MS) {
            open.delete(otherKey);
            continue;
          }
          if (lastStartedAt !== undefined && other.startedAt < lastStartedAt) ordered = false;
          lastStartedAt = other.startedAt;
          earliestEnd = Math.min(earliestEnd, other.startedAt + WINDOW_MS);
        }
        orderState.set(open, ordered ? (lastStartedAt ?? Number.NEGATIVE_INFINITY) : Number.NaN);
      } else {
        // Monotonic insertion keeps the map ordered by startedAt: expired entries are a prefix
        // and the first live entry has the earliest end, so pruning stops there.
        for (const [otherKey, other] of open) {
          if (now - other.startedAt >= WINDOW_MS) {
            open.delete(otherKey);
            continue;
          }
          earliestEnd = other.startedAt + WINDOW_MS;
          break;
        }
      }
      if (open.size >= MAX_WINDOWS) {
        return Math.min(60, Math.max(1, Math.ceil((earliestEnd - now) / 1000)));
      }
    }
    const previous = readOrderState(open);
    orderState.set(open, Number.isNaN(previous) || now < previous ? Number.NaN : now);
    open.set(key, { startedAt: now, count: 1 });
    return null;
  }
  if (current.count < maximum) {
    current.count += 1;
    return null;
  }
  return Math.min(60, Math.max(1, Math.ceil((current.startedAt + WINDOW_MS - now) / 1000)));
}
