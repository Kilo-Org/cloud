const WINDOW_MS = 60_000;
const MAX_WINDOWS = 10_000;

export type Window = { startedAt: number; count: number };

/**
 * Per-map tracking: `lastStartedAt` is the `startedAt` at the tail of insertion order, or NaN once
 * entries are not known to be in non-decreasing `startedAt` order. `unspent` holds the keys whose
 * window is below that key's own maximum in insertion order. `unspentComplete` is false only while
 * the map contains entries this module did not populate, whose own maxima are unknown.
 */
type MapState = {
  lastStartedAt: number;
  unspent: Set<string>;
  unspentComplete: boolean;
};

const mapStates = new WeakMap<Map<string, Window>, MapState>();
const windowMaximum = new WeakMap<Window, number>();

function resetState(state: MapState): void {
  state.lastStartedAt = Number.NEGATIVE_INFINITY;
  state.unspent.clear();
  state.unspentComplete = true;
}

function readState(open: Map<string, Window>): MapState {
  let state = mapStates.get(open);
  if (state === undefined) {
    state = {
      lastStartedAt: open.size === 0 ? Number.NEGATIVE_INFINITY : Number.NaN,
      unspent: new Set(),
      unspentComplete: open.size === 0,
    };
    mapStates.set(open, state);
  } else if (open.size === 0) {
    resetState(state);
  }
  return state;
}

function pruneDeadUnspent(open: Map<string, Window>, state: MapState): void {
  if (!state.unspentComplete) return;
  for (const candidate of state.unspent) {
    if (!open.has(candidate)) state.unspent.delete(candidate);
  }
}

/**
 * Evicts the oldest live unspent window, pruning dead or spent keys from the tracking set along
 * the way. Returns whether a map entry was removed. Dead entries alone do not free a slot.
 */
function evictUnspent(open: Map<string, Window>, state: MapState, now: number): boolean {
  if (!state.unspentComplete) return false;
  for (const candidate of state.unspent) {
    const window = open.get(candidate);
    if (window === undefined) {
      state.unspent.delete(candidate);
      continue;
    }
    if (now - window.startedAt >= WINDOW_MS) {
      open.delete(candidate);
      state.unspent.delete(candidate);
      return true;
    }
    const maximum = windowMaximum.get(window);
    if (maximum !== undefined && window.count < maximum) {
      open.delete(candidate);
      state.unspent.delete(candidate);
      return true;
    }
    state.unspent.delete(candidate);
  }
  return false;
}

/**
 * Scans every entry of a map whose order is unknown: deletes expired windows, re-establishes
 * whether the remaining entries are ordered, and returns the lowest-count live key (earliest
 * `startedAt` on ties) as the fallback eviction candidate.
 */
function scanUnordered(
  open: Map<string, Window>,
  state: MapState,
  now: number
): string | undefined {
  let lastStartedAt: number | undefined;
  let ordered = true;
  let victimKey: string | undefined;
  let victimWindow: Window | undefined;
  for (const [otherKey, other] of open) {
    if (now - other.startedAt >= WINDOW_MS) {
      open.delete(otherKey);
      state.unspent.delete(otherKey);
      continue;
    }
    if (lastStartedAt !== undefined && other.startedAt < lastStartedAt) ordered = false;
    lastStartedAt = other.startedAt;
    if (
      victimWindow === undefined ||
      other.count < victimWindow.count ||
      (other.count === victimWindow.count && other.startedAt < victimWindow.startedAt)
    ) {
      victimKey = otherKey;
      victimWindow = other;
    }
  }
  state.lastStartedAt = ordered ? (lastStartedAt ?? Number.NEGATIVE_INFINITY) : Number.NaN;
  return victimKey;
}

/**
 * Makes room at `MAX_WINDOWS` after the incoming key could not be found in `open`: expired windows
 * are pruned first, then the oldest unspent window is evicted. Only when no unspent window remains
 * (or the map was pre-populated externally) does it fall back to the oldest live window on an
 * ordered map, or the lowest-count/earliest-startedAt live window on a full scan.
 */
function pruneAndEvict(open: Map<string, Window>, state: MapState, now: number): void {
  if (open.size < MAX_WINDOWS) return;
  let scannedVictim: string | undefined;
  if (Number.isNaN(state.lastStartedAt)) {
    scannedVictim = scanUnordered(open, state, now);
  } else {
    // Monotonic insertion keeps the map ordered by startedAt: expired entries are a prefix and
    // pruning stops at the first live entry.
    for (const [otherKey, other] of open) {
      if (now - other.startedAt >= WINDOW_MS) {
        open.delete(otherKey);
        state.unspent.delete(otherKey);
        continue;
      }
      break;
    }
  }
  while (open.size >= MAX_WINDOWS) {
    if (evictUnspent(open, state, now)) continue;
    if (!Number.isNaN(state.lastStartedAt)) {
      const first = open.entries().next();
      if (first.done) break;
      open.delete(first.value[0]);
      state.unspent.delete(first.value[0]);
      continue;
    }
    if (scannedVictim !== undefined) {
      const victimKey = scannedVictim;
      scannedVictim = undefined;
      if (open.delete(victimKey)) {
        state.unspent.delete(victimKey);
        continue;
      }
    }
    const victim = scanUnordered(open, state, now);
    if (open.size < MAX_WINDOWS) break;
    if (victim === undefined) break;
    open.delete(victim);
    state.unspent.delete(victim);
  }
  if (open.size === 0) resetState(state);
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

export function deleteWindow(open: Map<string, Window>, key: string): void {
  open.delete(key);
  const state = mapStates.get(open);
  if (state === undefined) return;
  state.unspent.delete(key);
  if (open.size === 0) resetState(state);
}

export function windowRetryAfter(
  open: Map<string, Window>,
  maximum: number,
  key: string,
  now: number
): number | null {
  const current = open.get(key);
  if (current === undefined || now - current.startedAt >= WINDOW_MS) {
    if (current !== undefined) open.delete(key);
    const state = readState(open);
    state.unspent.delete(key);
    if (open.size >= MAX_WINDOWS) {
      pruneAndEvict(open, state, now);
    }
    if (open.size === 0) resetState(state);
    state.lastStartedAt =
      Number.isNaN(state.lastStartedAt) || now < state.lastStartedAt ? Number.NaN : now;
    const next: Window = { startedAt: now, count: 1 };
    open.set(key, next);
    windowMaximum.set(next, maximum);
    if (state.unspentComplete && maximum > 1) state.unspent.add(key);
    if (state.unspent.size > open.size) pruneDeadUnspent(open, state);
    return null;
  }
  const state = readState(open);
  windowMaximum.set(current, maximum);
  if (current.count < maximum) {
    current.count += 1;
    if (state.unspentComplete) {
      if (current.count < maximum) state.unspent.add(key);
      else state.unspent.delete(key);
    }
    return null;
  }
  if (state.unspentComplete) state.unspent.delete(key);
  return Math.min(60, Math.max(1, Math.ceil((current.startedAt + WINDOW_MS - now) / 1000)));
}
