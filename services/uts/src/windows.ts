const WINDOW_MS = 60_000;
const MAX_WINDOWS = 10_000;

export type Window = { startedAt: number; count: number };

type WindowMapState = {
  ordered: boolean;
  lastStartedAt: number;
  earliestEnd: number;
};

const mapStates = new WeakMap<Map<string, Window>, WindowMapState>();

function pruneAll(open: Map<string, Window>, now: number, state: WindowMapState): number {
  let earliestEnd = Number.POSITIVE_INFINITY;
  let lastStartedAt = Number.NEGATIVE_INFINITY;
  let ordered = true;
  for (const [otherKey, other] of open) {
    if (now - other.startedAt >= WINDOW_MS) {
      open.delete(otherKey);
      continue;
    }
    if (other.startedAt < lastStartedAt) ordered = false;
    lastStartedAt = other.startedAt;
    const end = other.startedAt + WINDOW_MS;
    if (end < earliestEnd) earliestEnd = end;
  }
  state.ordered = ordered;
  state.lastStartedAt = lastStartedAt;
  state.earliestEnd = earliestEnd;
  return earliestEnd;
}

export function windowRetryAfter(
  open: Map<string, Window>,
  maximum: number,
  key: string,
  now: number
): number | null {
  let state = mapStates.get(open);
  if (state === undefined) {
    state = {
      // A map populated outside this module has no ordering guarantee until a full scan
      // observes one; an empty map starts ordered.
      ordered: open.size === 0,
      lastStartedAt: Number.NEGATIVE_INFINITY,
      earliestEnd: Number.POSITIVE_INFINITY,
    };
    mapStates.set(open, state);
  }

  const current = open.get(key);
  if (current === undefined || now - current.startedAt >= WINDOW_MS) {
    open.delete(key);
    if (open.size >= MAX_WINDOWS) {
      // Prune only expired windows. Evicting a live window would reset its owner's limit, so a
      // new key waits for the earliest live window to end instead of displacing one.
      let earliestEnd: number;
      if (state.ordered) {
        // Insertion and rollover move windows to the tail, so under a monotonic clock the map
        // stays ordered by startedAt. The first live entry holds the earliest expiry; stop there.
        earliestEnd = Number.POSITIVE_INFINITY;
        for (const [otherKey, other] of open) {
          if (now - other.startedAt >= WINDOW_MS) {
            open.delete(otherKey);
            continue;
          }
          earliestEnd = other.startedAt + WINDOW_MS;
          break;
        }
        state.earliestEnd = earliestEnd;
        if (open.size === 0) state.lastStartedAt = Number.NEGATIVE_INFINITY;
      } else if (state.earliestEnd !== Number.POSITIVE_INFINITY && now < state.earliestEnd) {
        earliestEnd = state.earliestEnd;
      } else {
        earliestEnd = pruneAll(open, now, state);
      }
      if (open.size >= MAX_WINDOWS) {
        return Math.min(60, Math.max(1, Math.ceil((earliestEnd - now) / 1000)));
      }
    }
    if (open.size === 0) {
      state.ordered = true;
      state.lastStartedAt = Number.NEGATIVE_INFINITY;
    }
    if (state.ordered && now < state.lastStartedAt) state.ordered = false;
    open.set(key, { startedAt: now, count: 1 });
    state.lastStartedAt = now;
    state.earliestEnd = Number.POSITIVE_INFINITY;
    return null;
  }

  if (current.count < maximum) {
    current.count += 1;
    return null;
  }
  return Math.min(60, Math.max(1, Math.ceil((current.startedAt + WINDOW_MS - now) / 1000)));
}
