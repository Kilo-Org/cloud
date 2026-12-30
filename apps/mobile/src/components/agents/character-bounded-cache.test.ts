import { describe, expect, it } from 'vitest';

import { CharacterBoundedCache } from './character-bounded-cache';

type InstrumentedEntries = {
  keys(): IterableIterator<string>;
};

function instrumentKeyIteration<T>(cache: CharacterBoundedCache<T>): {
  count(): number;
  reset(): void;
} {
  const holder = cache as unknown as { entries: InstrumentedEntries };
  const entries = holder.entries;
  const originalKeys = entries.keys.bind(entries);
  let visited = 0;
  entries.keys = function* wrappedKeys(): IterableIterator<string> {
    for (const key of originalKeys()) {
      visited += 1;
      yield key;
    }
  };
  return {
    count: () => visited,
    reset: () => {
      visited = 0;
    },
  };
}

describe('CharacterBoundedCache', () => {
  it('keeps the newest entry even when it alone exceeds the budget', () => {
    const cache = new CharacterBoundedCache<string>(10);

    cache.set('oversized', 'value', 100);

    expect(cache.peek('oversized')).toBe('value');
    expect(cache.size).toBe(1);
    expect(cache.weight).toBe(100);
  });

  it('evicts the least-recently-used entries oldest first', () => {
    const evicted: string[] = [];
    const cache = new CharacterBoundedCache<string>(
      10,
      () => false,
      key => {
        evicted.push(key);
      }
    );
    cache.set('a', 'va', 4);
    cache.set('b', 'vb', 4);
    cache.set('c', 'vc', 4);

    expect(evicted).toEqual(['a']);
    expect(cache.peek('a')).toBeUndefined();
    expect(cache.peek('b')).toBe('vb');
    expect(cache.peek('c')).toBe('vc');
    expect(cache.weight).toBe(8);
  });

  it('refreshes recency on get but not on peek', () => {
    const cache = new CharacterBoundedCache<string>(10);
    cache.set('a', 'va', 5);
    cache.set('b', 'vb', 5);

    expect(cache.peek('a')).toBe('va');
    cache.set('c', 'vc', 5);
    expect(cache.peek('a')).toBeUndefined();
    expect(cache.peek('b')).toBe('vb');
    expect(cache.peek('c')).toBe('vc');

    cache.get('b');
    cache.set('d', 'vd', 5);
    expect(cache.peek('b')).toBe('vb');
    expect(cache.peek('c')).toBeUndefined();
    expect(cache.peek('d')).toBe('vd');
  });

  it('preserves an existing entry position on update', () => {
    const cache = new CharacterBoundedCache<string>(10);
    cache.set('old', 'v1', 6);
    cache.set('newest', 'v2', 4);

    cache.update('old', 'v3', 8);

    expect(cache.peek('old')).toBeUndefined();
    expect(cache.peek('newest')).toBe('v2');
    expect(cache.weight).toBe(4);
  });

  it('never evicts pinned entries and keeps pinned accounting accurate', () => {
    const evicted: string[] = [];
    const cache = new CharacterBoundedCache<string>(
      5,
      value => value.startsWith('pin'),
      key => {
        evicted.push(key);
      }
    );
    cache.set('pinned', 'pin-a', 3);
    cache.set('plain', 'b', 1);
    cache.set('fresh', 'c', 3);

    expect(evicted).toEqual(['plain']);
    expect(cache.peek('pinned')).toBe('pin-a');
    expect(cache.peek('fresh')).toBe('c');
    expect(cache.weight).toBe(6);
    expect(cache.pinnedCount).toBe(1);

    cache.set('pinned', 'a', 2);
    expect(cache.peek('pinned')).toBe('a');
    expect(cache.pinnedCount).toBe(0);
  });

  it('notifies onEvict for replacement, eviction, deletion, and clear', () => {
    const evicted: [string, string][] = [];
    const cache = new CharacterBoundedCache<string>(
      5,
      () => false,
      (key, value) => {
        evicted.push([key, value]);
      }
    );

    cache.set('a', 'v1', 2);
    cache.set('a', 'v2', 3);
    cache.set('b', 'v3', 4);
    cache.set('c', 'v4', 4);
    cache.delete('c');
    cache.clear();

    expect(evicted).toEqual([
      ['a', 'v1'],
      ['a', 'v2'],
      ['b', 'v3'],
      ['c', 'v4'],
    ]);
    expect(cache.size).toBe(0);
    expect(cache.weight).toBe(0);
    expect(cache.pinnedCount).toBe(0);
  });

  it('keeps the newest key consistent when it is deleted or replaced', () => {
    const cache = new CharacterBoundedCache<number>(10);
    cache.set('a', 1, 5);
    cache.set('b', 2, 5);
    cache.delete('b');
    cache.set('c', 3, 5);
    cache.set('d', 4, 6);

    expect(cache.peek('a')).toBeUndefined();
    expect(cache.peek('c')).toBeUndefined();
    expect(cache.peek('d')).toBe(4);
    expect(cache.weight).toBe(6);

    const replaced = new CharacterBoundedCache<number>(10);
    replaced.set('a', 1, 4);
    replaced.set('b', 2, 4);
    replaced.set('a', 3, 4);
    replaced.set('c', 4, 6);

    expect(replaced.peek('a')).toBe(3);
    expect(replaced.peek('b')).toBeUndefined();
    expect(replaced.peek('c')).toBe(4);
  });

  it('bounds key traversal to the evicted entries on an over-budget set', () => {
    const cache = new CharacterBoundedCache<number>(100);
    for (let index = 0; index < 100; index += 1) {
      cache.set(`key-${index}`, index, 1);
    }
    const work = instrumentKeyIteration(cache);
    work.reset();

    cache.set('over-budget', 1, 20);

    expect(cache.size).toBe(81);
    expect(cache.weight).toBe(100);
    expect(cache.peek('over-budget')).toBe(1);
    expect(work.count()).toBeLessThanOrEqual(21);
  });

  it('bounds key traversal to the evicted entries on an over-budget update', () => {
    const cache = new CharacterBoundedCache<number>(100);
    for (let index = 0; index < 100; index += 1) {
      cache.set(`key-${index}`, index, 1);
    }
    const work = instrumentKeyIteration(cache);
    work.reset();

    cache.update('key-99', 99, 21);

    expect(cache.size).toBe(80);
    expect(cache.weight).toBe(100);
    expect(cache.peek('key-99')).toBe(99);
    expect(work.count()).toBeLessThanOrEqual(21);
  });
});
