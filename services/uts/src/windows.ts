const WINDOW_MS = 60_000;
const MAX_WINDOWS = 10_000;

export type Window = { startedAt: number; count: number };

/**
 * Per-map bookkeeping: the last `startedAt` inserted at the tail, or NaN once entries are not known
 * to be in non-decreasing `startedAt` order. `unspent` holds the live keys below `maximum`; it is
 * allocated lazily once an ordered map at capacity meets a spent first live entry, and cleared
 * whenever order becomes unknown. `unspentSorted` is false while `unspent` iteration may not follow
 * `startedAt` order after a released window was re-added.
 */
type MapState = {
  lastStartedAt: number;
  unspent?: Set<string>;
  unspentSorted?: boolean;
};

const mapStates = new WeakMap<Map<string, Window>, MapState>();

function deleteUnspent(open: Map<string, Window>, key: string): void {
  mapStates.get(open)?.unspent?.delete(key);
}

/**
 * Releases one charge from `window`, keeping the map's `unspent` bookkeeping in step: a window
 * that was spent when `unspent` was materialized becomes unspent again below `maximum`, and a
 * window that reaches zero leaves both the map and `unspent`. A release for a window that is no
 * longer the key's live window is ignored.
 */
export function releaseWindow(
  open: Map<string, Window>,
  maximum: number,
  key: string,
  window: Window
): void {
  if (open.get(key) !== window) return;
  if (window.count > 0) window.count -= 1;
  if (window.count === 0) {
    open.delete(key);
    deleteUnspent(open, key);
    return;
  }
  const state = mapStates.get(open);
  const unspent = state?.unspent;
  if (state === undefined || unspent === undefined || window.count >= maximum) return;
  if (!unspent.has(key)) {
    unspent.add(key);
    // A released window keeps its original map position, so appending it to `unspent` can place
    // it behind newer unspent windows. Re-sort `unspent` by `startedAt` before the next eviction.
    state.unspentSorted = false;
  }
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
    deleteUnspent(open, key);
    if (open.size >= MAX_WINDOWS) {
      // Always prune expired windows before considering a live eviction, so capacity churn
      // never discards a window that was about to expire on its own.
      const state = mapStates.get(open);
      if (state !== undefined && !Number.isNaN(state.lastStartedAt)) {
        // Monotonic insertion keeps the map ordered by startedAt: expired entries are a prefix
        // and the first live entry is the oldest, so pruning stops there.
        let firstLiveKey: string | undefined;
        let firstLive: Window | undefined;
        for (const [otherKey, other] of open) {
          if (now - other.startedAt >= WINDOW_MS) {
            open.delete(otherKey);
            state.unspent?.delete(otherKey);
            continue;
          }
          firstLiveKey = otherKey;
          firstLive = other;
          break;
        }
        if (open.size >= MAX_WINDOWS && firstLiveKey !== undefined && firstLive !== undefined) {
          if (firstLive.count < maximum) {
            // The oldest live window is unspent, so evicting it protects exhausted windows
            // without needing an auxiliary set.
            open.delete(firstLiveKey);
            state.unspent?.delete(firstLiveKey);
          } else {
            let unspent = state.unspent;
            if (unspent === undefined) {
              unspent = new Set();
              for (const [otherKey, other] of open) {
                if (other.count < maximum) unspent.add(otherKey);
              }
              state.unspent = unspent;
              state.unspentSorted = true;
            }
            let victimKey: string | undefined;
            if (state.unspentSorted === true) {
              for (const candidate of unspent) {
                if (open.has(candidate)) {
                  victimKey = candidate;
                  break;
                }
                unspent.delete(candidate);
              }
            } else {
              const live: Array<{ key: string; startedAt: number }> = [];
              for (const candidate of unspent) {
                const other = open.get(candidate);
                if (other === undefined || other.count >= maximum) {
                  unspent.delete(candidate);
                  continue;
                }
                live.push({ key: candidate, startedAt: other.startedAt });
              }
              live.sort((a, b) => a.startedAt - b.startedAt);
              unspent.clear();
              for (const entry of live) unspent.add(entry.key);
              state.unspentSorted = true;
              const oldest = live[0];
              if (oldest !== undefined) victimKey = oldest.key;
            }
            if (victimKey === undefined) {
              // Every remaining live window is spent: fall back to the oldest live window so
              // unseen callers are never locked out isolate-wide.
              victimKey = firstLiveKey;
            }
            unspent.delete(victimKey);
            open.delete(victimKey);
          }
        }
      } else {
        // Order is unknown, so scan every entry to prune expired windows, find the oldest live
        // unspent (and oldest live) window, and detect whether order can be restored.
        let ordered = true;
        let lastStartedAt: number | undefined;
        let earliestLiveKey: string | undefined;
        let earliestLiveStartedAt = Number.POSITIVE_INFINITY;
        let earliestUnspentKey: string | undefined;
        let earliestUnspentStartedAt = Number.POSITIVE_INFINITY;
        let unspentKeys: Set<string> | undefined;
        for (const [otherKey, other] of open) {
          if (now - other.startedAt >= WINDOW_MS) {
            open.delete(otherKey);
            continue;
          }
          if (lastStartedAt !== undefined && other.startedAt < lastStartedAt) ordered = false;
          lastStartedAt = other.startedAt;
          if (other.startedAt < earliestLiveStartedAt) {
            earliestLiveStartedAt = other.startedAt;
            earliestLiveKey = otherKey;
          }
          if (other.count < maximum) {
            if (unspentKeys === undefined) unspentKeys = new Set();
            unspentKeys.add(otherKey);
            if (other.startedAt < earliestUnspentStartedAt) {
              earliestUnspentStartedAt = other.startedAt;
              earliestUnspentKey = otherKey;
            }
          }
        }
        if (open.size >= MAX_WINDOWS) {
          const victimKey = earliestUnspentKey ?? earliestLiveKey;
          if (victimKey !== undefined) {
            open.delete(victimKey);
            unspentKeys?.delete(victimKey);
          }
        }
        if (ordered) {
          mapStates.set(open, {
            lastStartedAt: lastStartedAt ?? Number.NEGATIVE_INFINITY,
            unspent: unspentKeys ?? new Set(),
            unspentSorted: true,
          });
        } else {
          mapStates.set(open, { lastStartedAt: Number.NaN });
        }
      }
    }
    const previousState = open.size === 0 ? undefined : mapStates.get(open);
    let previous = Number.NEGATIVE_INFINITY;
    if (open.size !== 0) previous = previousState?.lastStartedAt ?? Number.NaN;
    if (Number.isNaN(previous) || now < previous) {
      mapStates.set(open, { lastStartedAt: Number.NaN });
    } else if (previousState !== undefined) {
      previousState.lastStartedAt = now;
      const unspent = previousState.unspent;
      if (unspent !== undefined) {
        if (unspent.size >= MAX_WINDOWS) {
          for (const candidate of unspent) {
            if (!open.has(candidate)) unspent.delete(candidate);
          }
        }
        if (1 < maximum) unspent.add(key);
      }
    } else {
      mapStates.set(open, { lastStartedAt: now });
    }
    open.set(key, { startedAt: now, count: 1 });
    return null;
  }
  if (current.count < maximum) {
    current.count += 1;
    if (current.count >= maximum) deleteUnspent(open, key);
    return null;
  }
  return Math.min(60, Math.max(1, Math.ceil((current.startedAt + WINDOW_MS - now) / 1000)));
}
