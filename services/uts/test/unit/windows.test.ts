import { describe, expect, it } from 'vitest';
import { peekWindowRetryAfter, type Window, windowRetryAfter } from '../../src/windows';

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
    expect(map.has('key-0')).toBe(false);
    expect(map.has('new-key')).toBe(true);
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

  it('evicts the oldest live unspent window after a full scan of unordered entries', () => {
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
    expect(map.has('new-key')).toBe(true);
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
    expect(map.has('k-0')).toBe(false);
    expect(map.has('first')).toBe(true);

    reset();
    expect(windowRetryAfter(map, 10, 'second', now)).toBeNull();
    expect(yields()).toBe(1);
    expect(map.has('k-1')).toBe(false);
    expect(map.has('second')).toBe(true);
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

  it('keeps spent windows while evicting older unspent ones at capacity', () => {
    const { map, yields, reset } = trackedMap();
    const start = 7_000_000;
    expect(windowRetryAfter(map, 2, 'spent', start)).toBeNull();
    expect(windowRetryAfter(map, 2, 'spent', start)).toBeNull();
    for (let i = 1; i < MAX_WINDOWS; i++) {
      expect(windowRetryAfter(map, 2, `key-${i}`, start)).toBeNull();
    }

    reset();
    expect(windowRetryAfter(map, 2, 'new-key', start + 1)).toBeNull();
    // The first eviction scans once to collect unspent windows, then cycles them in O(1).
    expect(yields()).toBe(MAX_WINDOWS + 1);
    expect(map.has('spent')).toBe(true);
    expect(map.has('key-1')).toBe(false);
    expect(map.has('new-key')).toBe(true);

    reset();
    expect(windowRetryAfter(map, 2, 'new-key-2', start + 2)).toBeNull();
    expect(yields()).toBe(1);
    expect(map.has('spent')).toBe(true);
    expect(map.has('key-2')).toBe(false);
    expect(map.has('new-key-2')).toBe(true);
    expect(peekWindowRetryAfter(map, 2, 'spent', start + 2)).toBe(60);
  });

  it('admits a new key when every live window is spent', () => {
    const { map, yields, reset } = trackedMap();
    const start = 8_000_000;
    for (let i = 0; i < MAX_WINDOWS; i++) {
      expect(windowRetryAfter(map, 1, `key-${i}`, start)).toBeNull();
    }

    reset();
    expect(windowRetryAfter(map, 1, 'new-key', start + 1)).toBeNull();
    expect(yields()).toBe(MAX_WINDOWS + 1);
    expect(map.size).toBe(MAX_WINDOWS);
    expect(map.has('key-0')).toBe(false);
    expect(map.get('new-key')).toEqual({ startedAt: start + 1, count: 1 });

    reset();
    expect(windowRetryAfter(map, 1, 'new-key-2', start + 2)).toBeNull();
    expect(yields()).toBe(1);
    expect(map.size).toBe(MAX_WINDOWS);
    expect(map.has('key-1')).toBe(false);
    expect(map.get('new-key')).toEqual({ startedAt: start + 1, count: 1 });
    expect(map.get('new-key-2')).toEqual({ startedAt: start + 2, count: 1 });
  });
});
