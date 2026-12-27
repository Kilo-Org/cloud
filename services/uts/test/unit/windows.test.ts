import { describe, expect, it } from 'vitest';
import { deleteWindow, type Window, windowRetryAfter } from '../../src/windows';

const WINDOW_MS = 60_000;
const MAX_WINDOWS = 10_000;

/** A map that counts how many entries a `for...of` scan yields. */
function trackedMap(entries?: Iterable<[string, Window]>) {
  const map = new Map<string, Window>(entries);
  let yields = 0;
  Object.defineProperty(map, Symbol.iterator, {
    configurable: true,
    value: function* () {
      for (const entry of map.entries()) {
        yields += 1;
        yield entry;
      }
    },
  });
  return {
    map,
    yields: () => yields,
    reset: () => {
      yields = 0;
    },
  };
}

describe('windowRetryAfter pruning order', () => {
  it('stops at the first live window on an ordered map at capacity', () => {
    const { map, yields, reset } = trackedMap();
    const start = 1_000_000;
    for (let i = 0; i < MAX_WINDOWS; i++) {
      expect(windowRetryAfter(map, 10, `key-${i}`, start)).toBeNull();
    }

    reset();
    expect(windowRetryAfter(map, 10, 'new-key', start + 1)).toBeNull();
    expect(yields()).toBe(1);
    expect(map.size).toBe(MAX_WINDOWS);
    expect(map.has('key-0')).toBe(false);
    expect(map.get('new-key')).toEqual({ startedAt: start + 1, count: 1 });
  });

  it('prunes only the expired prefix and admits the new key', () => {
    const { map, yields, reset } = trackedMap();
    const base = 2_000_000;
    const expired = 100;
    for (let i = 0; i < expired; i++) {
      expect(windowRetryAfter(map, 10, `old-${i}`, base)).toBeNull();
    }
    const liveStart = base + 1_000;
    for (let i = expired; i < MAX_WINDOWS; i++) {
      expect(windowRetryAfter(map, 10, `live-${i}`, liveStart)).toBeNull();
    }

    reset();
    const now = base + WINDOW_MS + 1;
    expect(windowRetryAfter(map, 10, 'new-key', now)).toBeNull();
    expect(yields()).toBe(expired + 1);
    expect(map.size).toBe(MAX_WINDOWS - expired + 1);
    expect(map.has('old-0')).toBe(false);
    expect(map.has('live-100')).toBe(true);
    expect(map.get('new-key')).toEqual({ startedAt: now, count: 1 });
  });

  it('evicts the earliest live window after a full scan of unordered entries', () => {
    const now = 3_000_000;
    const entries: [string, Window][] = [];
    for (let i = 0; i < MAX_WINDOWS; i++) {
      const age = i === 5_000 ? 30_000 : 1_000;
      entries.push([`k-${i}`, { startedAt: now - age, count: 1 }]);
    }
    const { map, yields } = trackedMap(entries);

    expect(windowRetryAfter(map, 10, 'new-key', now)).toBeNull();
    expect(yields()).toBe(MAX_WINDOWS);
    expect(map.size).toBe(MAX_WINDOWS);
    expect(map.has('k-5000')).toBe(false);
    expect(map.get('new-key')).toEqual({ startedAt: now, count: 1 });
  });

  it('finds expired entries anywhere when order is unknown', () => {
    const now = 4_000_000;
    const entries: [string, Window][] = [];
    for (let i = 0; i < MAX_WINDOWS; i++) {
      const age = i === MAX_WINDOWS - 1 ? 70_000 : 1_000;
      entries.push([`k-${i}`, { startedAt: now - age, count: 1 }]);
    }
    const { map } = trackedMap(entries);

    expect(windowRetryAfter(map, 10, 'new-key', now)).toBeNull();
    expect(map.has(`k-${MAX_WINDOWS - 1}`)).toBe(false);
    expect(map.size).toBe(MAX_WINDOWS);
  });

  it('restores the ordered fast path once a full scan sees ordered entries', () => {
    const now = 5_000_000;
    const entries: [string, Window][] = [];
    for (let i = 0; i < MAX_WINDOWS; i++) {
      entries.push([`k-${i}`, { startedAt: now - (MAX_WINDOWS - i), count: 1 }]);
    }
    const { map, yields, reset } = trackedMap(entries);

    expect(windowRetryAfter(map, 10, 'first', now)).toBeNull();
    expect(yields()).toBe(MAX_WINDOWS);
    expect(map.size).toBe(MAX_WINDOWS);

    reset();
    expect(windowRetryAfter(map, 10, 'second', now)).toBeNull();
    expect(yields()).toBe(1);
    expect(map.size).toBe(MAX_WINDOWS);
  });

  it('falls back to a full scan when non-monotonic inserts break order', () => {
    const { map, yields, reset } = trackedMap();
    const now = 6_000_000;
    expect(windowRetryAfter(map, 10, 'first-live', now)).toBeNull();
    expect(windowRetryAfter(map, 10, 'expired-late', now - 70_000)).toBeNull();
    for (let i = map.size; i < MAX_WINDOWS; i++) {
      expect(windowRetryAfter(map, 10, `k-${i}`, now)).toBeNull();
    }

    reset();
    expect(windowRetryAfter(map, 10, 'new-key', now)).toBeNull();
    expect(map.has('expired-late')).toBe(false);
    expect(yields()).toBe(MAX_WINDOWS);
  });

  it('evicts unspent windows before a spent window at capacity', () => {
    const start = 7_000_000;
    const { map } = trackedMap();
    expect(windowRetryAfter(map, 1, 'spent', start)).toBeNull();
    for (let i = 1; i < MAX_WINDOWS; i++) {
      expect(windowRetryAfter(map, 10, `unspent-${i}`, start + 1)).toBeNull();
    }
    expect(map.size).toBe(MAX_WINDOWS);

    expect(windowRetryAfter(map, 10, 'new-key', start + 2)).toBeNull();
    expect(map.size).toBe(MAX_WINDOWS);
    expect(map.has('spent')).toBe(true);
    expect(map.has('unspent-1')).toBe(false);
    expect(map.get('new-key')).toEqual({ startedAt: start + 2, count: 1 });
  });

  it('admits an unseen key at capacity when every live window is spent', () => {
    const start = 8_000_000;
    const { map, yields, reset } = trackedMap();
    for (let i = 0; i < MAX_WINDOWS; i++) {
      expect(windowRetryAfter(map, 1, `spent-${i}`, start + i)).toBeNull();
    }

    reset();
    expect(windowRetryAfter(map, 1, 'new-key', start + MAX_WINDOWS)).toBeNull();
    expect(yields()).toBe(1);
    expect(map.size).toBe(MAX_WINDOWS);
    expect(map.has('spent-0')).toBe(false);
    expect(map.has('spent-1')).toBe(true);
    expect(windowRetryAfter(map, 1, 'spent-1', start + MAX_WINDOWS + 1)).toBe(50);
  });

  it('evicts the lowest-count live window in the unordered fallback', () => {
    const now = 9_000_000;
    const entries: [string, Window][] = [];
    for (let i = 0; i < MAX_WINDOWS - 1; i++) {
      entries.push([`k-${i}`, { startedAt: now - 1_000, count: 5 }]);
    }
    entries.push(['low', { startedAt: now - 2_000, count: 3 }]);
    const { map, yields } = trackedMap(entries);

    expect(windowRetryAfter(map, 10, 'new-key', now)).toBeNull();
    expect(yields()).toBe(MAX_WINDOWS);
    expect(map.size).toBe(MAX_WINDOWS);
    expect(map.has('low')).toBe(false);
    expect(map.get('new-key')).toEqual({ startedAt: now, count: 1 });
  });

  it('tracks unspent status per window maximum in a shared map', () => {
    const start = 10_000_000;
    const { map } = trackedMap();
    expect(windowRetryAfter(map, 2, 'low', start)).toBeNull();
    expect(windowRetryAfter(map, 2, 'low', start + 1)).toBeNull();
    for (let i = 0; i < MAX_WINDOWS - 1; i++) {
      expect(windowRetryAfter(map, 60, `high-${i}`, start + 2)).toBeNull();
    }

    expect(windowRetryAfter(map, 120, 'new-key', start + 3)).toBeNull();
    expect(map.has('low')).toBe(true);
    expect(map.has('high-0')).toBe(false);
    expect(windowRetryAfter(map, 2, 'low', start + 4)).toBe(60);
  });

  it('removes deleted keys from the internal unspent tracking', () => {
    const start = 11_000_000;
    const { map } = trackedMap();
    for (let i = 0; i < MAX_WINDOWS; i++) {
      expect(windowRetryAfter(map, 10, `k-${i}`, start)).toBeNull();
    }

    deleteWindow(map, 'k-0');
    expect(map.has('k-0')).toBe(false);
    expect(windowRetryAfter(map, 10, 'new-key', start + 1)).toBeNull();
    expect(map.size).toBe(MAX_WINDOWS);
    expect(map.has('k-1')).toBe(true);

    expect(windowRetryAfter(map, 10, 'another-key', start + 2)).toBeNull();
    expect(map.has('k-1')).toBe(false);
  });

  it('cleans dead unspent keys when an external caller deletes from the map directly', () => {
    const start = 12_000_000;
    const { map } = trackedMap();
    for (let i = 0; i < MAX_WINDOWS; i++) {
      expect(windowRetryAfter(map, 10, `k-${i}`, start)).toBeNull();
    }

    map.delete('k-0');
    expect(windowRetryAfter(map, 10, 'new-key', start + 1)).toBeNull();
    expect(map.size).toBe(MAX_WINDOWS);
    expect(windowRetryAfter(map, 10, 'another-key', start + 2)).toBeNull();
    expect(map.has('k-1')).toBe(false);
    expect(map.has('new-key')).toBe(true);
  });
});
