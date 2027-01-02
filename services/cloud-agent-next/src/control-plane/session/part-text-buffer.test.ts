import { afterEach, describe, expect, it, vi } from 'vitest';
import { MAX_INGEST_EVENT_BYTES } from '../../shared/ingest-frame.js';
import {
  createPartTextBuffer,
  PART_TEXT_ADAPTIVE_THRESHOLD_BYTES,
  PART_TEXT_CACHE_TTL_MS,
  PART_TEXT_FLUSH_MS,
  PART_TEXT_MAX_FLUSH_MS,
  type BufferedPartText,
} from './part-text-buffer.js';

function partText(id: string, text: string, rowId = 1): BufferedPartText {
  return {
    kind: 'part',
    rowId,
    sessionId: 'workspace_test',
    timestamp: 1,
    part: { id, type: 'text' },
    text,
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('createPartTextBuffer', () => {
  it('drops a row that fails to write and still writes the other rows', () => {
    const batches: number[][] = [];
    const errors: unknown[] = [];
    const buffer = createPartTextBuffer({
      queries: {
        updateBufferedTextRows(rows) {
          batches.push(rows.map(row => row.id));
          if (rows.some(row => row.id === 1)) throw new Error('row too big');
        },
      },
      onFlushError: error => errors.push(error),
    });
    buffer.set('part/poison', partText('poison', 'a', 1));
    buffer.set('part/healthy', partText('healthy', 'b', 2));

    buffer.flush();

    expect(batches).toEqual([[1, 2], [1], [2]]);
    expect(errors).toHaveLength(1);
    expect(buffer.get('part/poison', 'part')).toBeUndefined();
    expect(buffer.get('part/healthy', 'part')?.text).toBe('b');
    buffer.clear();
  });

  it('reports a row that fails to serialize and still writes healthy rows', () => {
    const batches: number[][] = [];
    const errors: unknown[] = [];
    const buffer = createPartTextBuffer({
      queries: {
        updateBufferedTextRows(rows) {
          batches.push(rows.map(row => row.id));
        },
      },
      onFlushError: error => errors.push(error),
    });
    buffer.set('part/poison', {
      ...partText('poison', 'a', 1),
      part: { id: 'poison', type: 'text', bad: 1n },
    });
    buffer.set('part/healthy', partText('healthy', 'b', 2));

    buffer.flush();

    expect(batches).toEqual([[2]]);
    expect(errors).toHaveLength(1);
    expect(buffer.get('part/poison', 'part')).toBeUndefined();
    expect(buffer.get('part/healthy', 'part')?.text).toBe('b');
    buffer.clear();
  });

  it('batches a flush and keeps flushed rows warm for the next delta', () => {
    const batches: { id: number; payload: string }[][] = [];
    const buffer = createPartTextBuffer({
      queries: {
        updateBufferedTextRows(rows) {
          batches.push(rows.map(row => ({ id: row.id, payload: row.payload })));
        },
      },
      onFlushError: error => {
        throw error;
      },
    });
    buffer.set('part/a', partText('a', 'first', 10));
    buffer.set('part/b', partText('b', 'other', 11));

    buffer.flush();

    expect(batches).toHaveLength(1);
    expect(batches[0]?.map(row => row.id)).toEqual([10, 11]);
    expect(buffer.get('part/a', 'part')?.text).toBe('first');
    expect(buffer.get('part/b', 'part')?.text).toBe('other');

    const a = buffer.get('part/a', 'part');
    expect(a).toBeDefined();
    if (a === undefined) return;
    buffer.set('part/a', { ...a, text: 'first second' });
    buffer.flush();

    expect(batches).toHaveLength(2);
    expect(batches[1]?.map(row => row.id)).toEqual([10]);
    expect(batches[1]?.[0]?.payload).toContain('first second');
    buffer.clear();
  });

  it('bounds the warm cache with LRU eviction and TTL expiry', () => {
    vi.useFakeTimers();
    const buffer = createPartTextBuffer({
      queries: { updateBufferedTextRows() {} },
      onFlushError: error => {
        throw error;
      },
    });
    for (let index = 0; index < 65; index++) {
      buffer.set(`part/${index}`, partText(`p${index}`, `t${index}`, index + 1));
    }
    buffer.flush();

    expect(buffer.get('part/0', 'part')).toBeUndefined();
    expect(buffer.get('part/64', 'part')?.text).toBe('t64');

    vi.advanceTimersByTime(PART_TEXT_FLUSH_MS + 60_000);
    expect(buffer.get('part/64', 'part')).toBeUndefined();
    buffer.clear();
  });

  it('restores dirty rows, cache entries, and timer on transaction rollback', () => {
    vi.useFakeTimers();
    const batches: number[][] = [];
    const errors: unknown[] = [];
    const buffer = createPartTextBuffer({
      queries: {
        updateBufferedTextRows(rows) {
          batches.push(rows.map(row => row.id));
          if (rows.some(row => row.id === 2)) throw new Error('write failed');
        },
      },
      onFlushError: error => errors.push(error),
    });
    buffer.set('part/cached', partText('cached', 'warm', 1));
    buffer.flush();
    buffer.set('part/pending', partText('pending', 'dirty', 2));

    expect(() =>
      buffer.transaction(() => {
        buffer.flush();
        throw new Error('rollback');
      })
    ).toThrow('rollback');

    expect(buffer.get('part/cached', 'part')?.text).toBe('warm');
    expect(buffer.get('part/pending', 'part')?.text).toBe('dirty');
    batches.length = 0;
    vi.advanceTimersByTime(PART_TEXT_FLUSH_MS);
    expect(batches).toEqual([[2]]);
    expect(errors).toHaveLength(2);
    buffer.clear();
  });

  it('refuses to flush oversized buffered text without blocking healthy rows', () => {
    const batches: number[][] = [];
    const errors: unknown[] = [];
    const buffer = createPartTextBuffer({
      queries: {
        updateBufferedTextRows(rows) {
          batches.push(rows.map(row => row.id));
        },
      },
      onFlushError: error => errors.push(error),
    });
    buffer.set('part/oversized', partText('oversized', 'é'.repeat(MAX_INGEST_EVENT_BYTES / 2), 1));
    buffer.set('part/healthy', partText('healthy', 'ok', 2));

    buffer.flush();

    expect(batches).toEqual([[2]]);
    expect(errors).toHaveLength(1);
    expect(buffer.get('part/oversized', 'part')).toBeUndefined();
    expect(buffer.get('part/healthy', 'part')?.text).toBe('ok');
    buffer.clear();
  });

  it('commits successful transaction mutations and flush order', () => {
    const batches: number[][] = [];
    const buffer = createPartTextBuffer({
      queries: {
        updateBufferedTextRows(rows) {
          batches.push(rows.map(row => row.id));
        },
      },
      onFlushError: error => {
        throw error;
      },
    });
    buffer.set('part/a', partText('a', 'warm', 1));
    buffer.flush();
    batches.length = 0;

    buffer.transaction(() => {
      buffer.set('part/a', partText('a', 'updated', 1));
      buffer.set('part/b', partText('b', 'new', 2));
      buffer.flush();
    });

    expect(batches).toEqual([[1, 2]]);
    expect(buffer.get('part/a', 'part')?.text).toBe('updated');
    expect(buffer.get('part/b', 'part')?.text).toBe('new');
    buffer.clear();
  });

  it('does linear work for no-op and single-row transactions with large state', () => {
    vi.useFakeTimers();
    let work = 0;
    const countIterator = <T>(source: Iterator<T>): Generator<T, undefined, unknown> => {
      function* generator(): Generator<T, undefined, unknown> {
        for (;;) {
          work++;
          const next = source.next();
          if (next.done) return;
          yield next.value;
        }
      }
      return generator();
    };

    class CountingMap<K, V> extends Map<K, V> {
      override get(key: K) {
        work++;
        return super.get(key);
      }
      override has(key: K) {
        work++;
        return super.has(key);
      }
      override set(key: K, value: V) {
        work++;
        return super.set(key, value);
      }
      override delete(key: K) {
        work++;
        return super.delete(key);
      }
      override clear() {
        work++;
        super.clear();
      }
      override entries() {
        return countIterator(super.entries());
      }
      override keys() {
        return countIterator(super.keys());
      }
      override values() {
        return countIterator(super.values());
      }
      override [Symbol.iterator]() {
        return countIterator(super[Symbol.iterator]());
      }
    }

    vi.stubGlobal('Map', CountingMap);
    try {
      const buffer = createPartTextBuffer({
        queries: { updateBufferedTextRows() {} },
        onFlushError: error => {
          throw error;
        },
      });
      for (let index = 0; index < 64; index++) {
        buffer.set(`part/warm-${index}`, partText(`warm-${index}`, `w${index}`, index + 1));
      }
      buffer.flush();
      for (let index = 0; index < 128; index++) {
        buffer.set(`part/dirty-${index}`, partText(`dirty-${index}`, `d${index}`, 200 + index));
      }

      work = 0;
      buffer.transaction(() => {});
      expect(work).toBeLessThan(20);

      work = 0;
      buffer.transaction(() => {
        buffer.set('part/dirty-0', partText('dirty-0', 'updated', 200));
      });
      expect(work).toBeLessThan(20);

      work = 0;
      buffer.transaction(() => {
        buffer.set('part/new', partText('new', 'new', 999));
      });
      expect(work).toBeLessThan(20);

      buffer.clear();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('restores dirty rows, cache values, and timer after repeated mutations roll back', () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    const batches: number[][] = [];
    const errors: unknown[] = [];
    const buffer = createPartTextBuffer({
      queries: {
        updateBufferedTextRows(rows) {
          batches.push(rows.map(row => row.id));
          if (rows.some(row => row.id === 99)) throw new Error('write failed');
        },
      },
      onFlushError: error => errors.push(error),
    });
    buffer.set('part/a', partText('a', 'old-a', 1));
    buffer.set('part/b', partText('b', 'old-b', 2));
    buffer.flush();
    batches.length = 0;
    buffer.set('part/d1', partText('d1', 'dirty-1', 3));
    buffer.set('part/d2', partText('d2', 'dirty-2', 4));

    expect(() =>
      buffer.transaction(() => {
        buffer.set('part/a', partText('a', 'new-a', 1));
        buffer.set('part/d1', partText('d1', 'updated-1', 3));
        buffer.set('part/d1', partText('d1', 'updated-again', 3));
        buffer.delete('part/d2');
        buffer.set('part/d2', partText('d2', 'recreated', 4));
        buffer.set('part/c', partText('c', 'new-c', 99));
        buffer.flush();
        throw new Error('rollback');
      })
    ).toThrow('rollback');

    expect(errors).toHaveLength(1);
    expect(buffer.get('part/a', 'part')?.text).toBe('old-a');
    expect(buffer.get('part/b', 'part')?.text).toBe('old-b');
    expect(buffer.get('part/c', 'part')).toBeUndefined();
    expect(buffer.get('part/d1', 'part')?.text).toBe('dirty-1');
    expect(buffer.get('part/d2', 'part')?.text).toBe('dirty-2');
    expect(batches).toEqual([[3, 1, 4, 99], [3], [1], [4], [99]]);

    batches.length = 0;
    vi.advanceTimersByTime(PART_TEXT_FLUSH_MS - 1);
    expect(batches).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(batches).toEqual([[3, 4]]);
    buffer.clear();
  });

  it('restores rows and cache when clear is rolled back', () => {
    vi.useFakeTimers();
    const batches: number[][] = [];
    const buffer = createPartTextBuffer({
      queries: {
        updateBufferedTextRows(rows) {
          batches.push(rows.map(row => row.id));
        },
      },
      onFlushError: error => {
        throw error;
      },
    });
    buffer.set('part/cached', partText('cached', 'warm', 1));
    buffer.flush();
    buffer.set('part/dirty', partText('dirty', 'dirty', 2));
    batches.length = 0;

    expect(() =>
      buffer.transaction(() => {
        buffer.clear();
        buffer.set('part/after-clear', partText('after-clear', 'new', 3));
        expect(buffer.get('part/cached', 'part')).toBeUndefined();
        throw new Error('rollback');
      })
    ).toThrow('rollback');

    expect(buffer.get('part/cached', 'part')?.text).toBe('warm');
    expect(buffer.get('part/dirty', 'part')?.text).toBe('dirty');
    expect(buffer.get('part/after-clear', 'part')).toBeUndefined();
    vi.advanceTimersByTime(PART_TEXT_FLUSH_MS);
    expect(batches).toEqual([[2]]);
    buffer.clear();
  });

  it('restores the original timer deadline on rollback', () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    const batches: number[][] = [];
    const buffer = createPartTextBuffer({
      queries: {
        updateBufferedTextRows(rows) {
          batches.push(rows.map(row => row.id));
        },
      },
      onFlushError: error => {
        throw error;
      },
    });
    buffer.set('part/a', partText('a', 'a', 1));
    vi.advanceTimersByTime(400);

    expect(() =>
      buffer.transaction(() => {
        buffer.flush();
        buffer.set('part/b', partText('b', 'b', 2));
        throw new Error('rollback');
      })
    ).toThrow('rollback');

    expect(batches).toEqual([[1]]);
    batches.length = 0;
    vi.advanceTimersByTime(599);
    expect(batches).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(batches).toEqual([[1]]);
    expect(buffer.get('part/b', 'part')).toBeUndefined();
    expect(buffer.get('part/a', 'part')?.text).toBe('a');
    buffer.clear();
  });

  it('restores warm cache LRU order after a rolled-back cache hit', () => {
    vi.useFakeTimers();
    const buffer = createPartTextBuffer({
      queries: { updateBufferedTextRows() {} },
      onFlushError: error => {
        throw error;
      },
    });
    buffer.set('part/a', partText('a', 'a', 1));
    buffer.set('part/b', partText('b', 'b', 2));
    buffer.flush();
    expect(buffer.get('part/a', 'part')?.text).toBe('a');

    expect(() =>
      buffer.transaction(() => {
        expect(buffer.get('part/b', 'part')?.text).toBe('b');
        throw new Error('rollback');
      })
    ).toThrow('rollback');

    for (let index = 0; index < 63; index++) {
      buffer.set(`part/n${index}`, partText(`n${index}`, `n${index}`, 100 + index));
    }
    buffer.flush();

    expect(buffer.get('part/b', 'part')).toBeUndefined();
    expect(buffer.get('part/a', 'part')?.text).toBe('a');
    buffer.clear();
  });

  it('restores warm cache expiry after a rolled-back cache hit', () => {
    vi.useFakeTimers();
    vi.setSystemTime(100_000);
    const buffer = createPartTextBuffer({
      queries: { updateBufferedTextRows() {} },
      onFlushError: error => {
        throw error;
      },
    });
    buffer.set('part/a', partText('a', 'a', 1));
    buffer.set('part/b', partText('b', 'b', 2));
    buffer.flush();
    vi.advanceTimersByTime(20_000);
    expect(buffer.get('part/a', 'part')?.text).toBe('a');

    expect(() =>
      buffer.transaction(() => {
        vi.advanceTimersByTime(5_000);
        expect(buffer.get('part/b', 'part')?.text).toBe('b');
        throw new Error('rollback');
      })
    ).toThrow('rollback');

    vi.advanceTimersByTime(36_000);
    expect(buffer.get('part/b', 'part')).toBeUndefined();
    vi.advanceTimersByTime(20_000);
    expect(buffer.get('part/a', 'part')).toBeUndefined();
  });

  it('restores a cache entry removed by expiry when the transaction rolls back', () => {
    vi.useFakeTimers();
    vi.setSystemTime(100_000);
    const buffer = createPartTextBuffer({
      queries: { updateBufferedTextRows() {} },
      onFlushError: error => {
        throw error;
      },
    });
    buffer.set('part/a', partText('a', 'a', 1));
    buffer.flush();

    expect(() =>
      buffer.transaction(() => {
        vi.setSystemTime(100_000 + PART_TEXT_CACHE_TTL_MS + 1);
        expect(buffer.get('part/a', 'part')).toBeUndefined();
        vi.setSystemTime(120_000);
        throw new Error('rollback');
      })
    ).toThrow('rollback');

    expect(buffer.get('part/a', 'part')?.text).toBe('a');
  });

  it('restores evicted warm entries after a rolled-back transaction', () => {
    vi.useFakeTimers();
    const buffer = createPartTextBuffer({
      queries: { updateBufferedTextRows() {} },
      onFlushError: error => {
        throw error;
      },
    });
    for (let index = 0; index < 64; index++) {
      buffer.set(`part/w${index}`, partText(`w${index}`, `text-${index}`, index + 1));
    }
    buffer.flush();

    expect(() =>
      buffer.transaction(() => {
        for (let index = 0; index < 3; index++) {
          buffer.set(`part/x${index}`, partText(`x${index}`, `x${index}`, 100 + index));
        }
        buffer.flush();
        expect(buffer.get('part/w0', 'part')).toBeUndefined();
        throw new Error('rollback');
      })
    ).toThrow('rollback');

    for (let index = 0; index < 64; index++) {
      expect(buffer.get(`part/w${index}`, 'part')?.text).toBe(`text-${index}`);
    }
    expect(buffer.get('part/x0', 'part')).toBeUndefined();
    buffer.clear();
  });

  it('restores state after a serialization failure inside a rolled-back transaction', () => {
    const errors: unknown[] = [];
    const buffer = createPartTextBuffer({
      queries: { updateBufferedTextRows() {} },
      onFlushError: error => errors.push(error),
    });
    buffer.set('part/warm', partText('warm', 'warm', 1));
    buffer.flush();
    buffer.set('part/poison', {
      ...partText('poison', 'poison', 2),
      part: { id: 'poison', type: 'text', bad: 1n },
    });

    expect(() =>
      buffer.transaction(() => {
        buffer.flush();
        expect(errors).toHaveLength(1);
        throw new Error('rollback');
      })
    ).toThrow('rollback');

    expect(buffer.get('part/poison', 'part')?.text).toBe('poison');
    expect(buffer.get('part/warm', 'part')?.text).toBe('warm');
    buffer.clear();
  });

  it('nests savepoint rollback while preserving outer changes', () => {
    vi.useFakeTimers();
    const buffer = createPartTextBuffer({
      queries: { updateBufferedTextRows() {} },
      onFlushError: error => {
        throw error;
      },
    });
    buffer.set('part/a', partText('a', 'old', 1));
    buffer.flush();

    expect(() =>
      buffer.transaction(() => {
        buffer.delete('part/a');
        buffer.transaction(() => {
          buffer.set('part/a', partText('a', 'inner', 1));
          buffer.flush();
        });
        expect(buffer.get('part/a', 'part')?.text).toBe('inner');
        throw new Error('outer');
      })
    ).toThrow('outer');
    expect(buffer.get('part/a', 'part')?.text).toBe('old');

    buffer.transaction(() => {
      buffer.set('part/b', partText('b', 'outer-b', 2));
      expect(() =>
        buffer.transaction(() => {
          buffer.set('part/b', partText('b', 'inner-b', 2));
          buffer.set('part/c', partText('c', 'inner-c', 3));
          throw new Error('inner');
        })
      ).toThrow('inner');
      expect(buffer.get('part/b', 'part')?.text).toBe('outer-b');
      expect(buffer.get('part/c', 'part')).toBeUndefined();
    });
    expect(buffer.get('part/b', 'part')?.text).toBe('outer-b');
    expect(buffer.get('part/c', 'part')).toBeUndefined();
    buffer.clear();
  });

  it('keeps small and unflushed rows at the base flush delay', () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const batches: number[][] = [];
    const buffer = createPartTextBuffer({
      queries: {
        updateBufferedTextRows(rows) {
          batches.push(rows.map(row => row.id));
        },
      },
      onFlushError: error => {
        throw error;
      },
    });
    buffer.set('part/small', partText('small', 'hello', 1));
    vi.advanceTimersByTime(PART_TEXT_FLUSH_MS - 1);
    expect(batches).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(batches).toEqual([[1]]);

    batches.length = 0;
    const small = buffer.get('part/small', 'part');
    expect(small?.lastFlushedBytes).toBeGreaterThan(0);
    if (small === undefined) throw new Error('expected buffered small row');
    buffer.set('part/small', {
      ...small,
      text: 'hello world',
      serializedBytes: (small.lastFlushedBytes ?? 0) + 10,
    });
    vi.advanceTimersByTime(PART_TEXT_FLUSH_MS - 1);
    expect(batches).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(batches).toEqual([[1]]);
    buffer.clear();
  });

  it('backs off timer flushes for large growing rows', () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const batches: number[][] = [];
    const buffer = createPartTextBuffer({
      queries: {
        updateBufferedTextRows(rows) {
          batches.push(rows.map(row => row.id));
        },
      },
      onFlushError: error => {
        throw error;
      },
    });
    const largeText = 'x'.repeat(PART_TEXT_ADAPTIVE_THRESHOLD_BYTES * 4);
    buffer.set('part/large', partText('large', largeText, 1));
    buffer.flush();
    batches.length = 0;
    const large = buffer.get('part/large', 'part');
    expect(large?.lastFlushedBytes).toBeGreaterThan(PART_TEXT_ADAPTIVE_THRESHOLD_BYTES);
    if (large === undefined) throw new Error('expected buffered large row');
    buffer.set('part/large', {
      ...large,
      text: `${large.text}y`,
      serializedBytes: (large.lastFlushedBytes ?? 0) + 1,
    });

    vi.advanceTimersByTime(PART_TEXT_FLUSH_MS);
    expect(batches).toEqual([]);
    vi.advanceTimersByTime(PART_TEXT_MAX_FLUSH_MS);
    expect(batches).toEqual([[1]]);
    buffer.clear();
  });

  it('persists a backed-off large row immediately on explicit flush', () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const batches: number[][] = [];
    const buffer = createPartTextBuffer({
      queries: {
        updateBufferedTextRows(rows) {
          batches.push(rows.map(row => row.id));
        },
      },
      onFlushError: error => {
        throw error;
      },
    });
    buffer.set(
      'part/large',
      partText('large', 'x'.repeat(PART_TEXT_ADAPTIVE_THRESHOLD_BYTES * 4), 1)
    );
    buffer.flush();
    batches.length = 0;
    const large = buffer.get('part/large', 'part');
    if (large === undefined) throw new Error('expected buffered large row');
    buffer.set('part/large', {
      ...large,
      text: `${large.text}y`,
      serializedBytes: (large.lastFlushedBytes ?? 0) + 1,
    });

    buffer.flush();
    expect(batches).toEqual([[1]]);
    vi.advanceTimersByTime(PART_TEXT_MAX_FLUSH_MS);
    expect(batches).toEqual([[1]]);
    buffer.clear();
  });

  it('caps adaptive timer backoff at PART_TEXT_MAX_FLUSH_MS', () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const batches: number[][] = [];
    const buffer = createPartTextBuffer({
      queries: {
        updateBufferedTextRows(rows) {
          batches.push(rows.map(row => row.id));
        },
      },
      onFlushError: error => {
        throw error;
      },
    });
    buffer.set(
      'part/large',
      partText('large', 'x'.repeat(PART_TEXT_ADAPTIVE_THRESHOLD_BYTES * 20), 1)
    );
    buffer.flush();
    batches.length = 0;
    const large = buffer.get('part/large', 'part');
    if (large === undefined) throw new Error('expected buffered large row');
    buffer.set('part/large', {
      ...large,
      text: `${large.text}y`,
      serializedBytes: (large.lastFlushedBytes ?? 0) + 1,
    });

    vi.advanceTimersByTime(PART_TEXT_MAX_FLUSH_MS - 1);
    expect(batches).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(batches).toEqual([[1]]);
    buffer.clear();
  });

  it('re-arms the timer earlier when a dirty row doubles past its last flush', () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const batches: number[][] = [];
    const buffer = createPartTextBuffer({
      queries: {
        updateBufferedTextRows(rows) {
          batches.push(rows.map(row => row.id));
        },
      },
      onFlushError: error => {
        throw error;
      },
    });
    buffer.set(
      'part/large',
      partText('large', 'x'.repeat(PART_TEXT_ADAPTIVE_THRESHOLD_BYTES * 20), 1)
    );
    buffer.flush();
    batches.length = 0;
    const large = buffer.get('part/large', 'part');
    if (large === undefined) throw new Error('expected buffered large row');
    const lastFlushedBytes = large.lastFlushedBytes ?? 0;
    buffer.set('part/large', {
      ...large,
      text: `${large.text}y`,
      serializedBytes: lastFlushedBytes + 1,
    });
    vi.advanceTimersByTime(PART_TEXT_FLUSH_MS);
    expect(batches).toEqual([]);

    const grown = buffer.get('part/large', 'part');
    if (grown === undefined) throw new Error('expected grown buffered row');
    buffer.set('part/large', {
      ...grown,
      text: `${grown.text}${'z'.repeat(lastFlushedBytes)}`,
      serializedBytes: lastFlushedBytes * 2,
    });
    vi.advanceTimersByTime(PART_TEXT_FLUSH_MS);
    expect(batches).toEqual([[1]]);
    buffer.clear();
  });

  it('re-arms the timer earlier when a new row is dirtied behind a long backoff', () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const batches: number[][] = [];
    const buffer = createPartTextBuffer({
      queries: {
        updateBufferedTextRows(rows) {
          batches.push(rows.map(row => row.id));
        },
      },
      onFlushError: error => {
        throw error;
      },
    });
    buffer.set(
      'part/large',
      partText('large', 'x'.repeat(PART_TEXT_ADAPTIVE_THRESHOLD_BYTES * 20), 1)
    );
    buffer.flush();
    batches.length = 0;
    const large = buffer.get('part/large', 'part');
    if (large === undefined) throw new Error('expected buffered large row');
    buffer.set('part/large', {
      ...large,
      text: `${large.text}y`,
      serializedBytes: (large.lastFlushedBytes ?? 0) + 1,
    });
    vi.advanceTimersByTime(PART_TEXT_FLUSH_MS / 2);

    buffer.set('part/small', partText('small', 'tiny', 2));
    vi.advanceTimersByTime(PART_TEXT_FLUSH_MS - 1);
    expect(batches).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(batches).toEqual([[1, 2]]);
    buffer.clear();
  });

  it('restores lastFlushedBytes and timer backoff after transaction rollback', () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const batches: number[][] = [];
    const buffer = createPartTextBuffer({
      queries: {
        updateBufferedTextRows(rows) {
          batches.push(rows.map(row => row.id));
        },
      },
      onFlushError: error => {
        throw error;
      },
    });
    buffer.set(
      'part/large',
      partText('large', 'x'.repeat(PART_TEXT_ADAPTIVE_THRESHOLD_BYTES * 2), 1)
    );
    buffer.flush();
    batches.length = 0;
    const original = buffer.get('part/large', 'part');
    if (original === undefined) throw new Error('expected buffered large row');
    const oldFlushedBytes = original.lastFlushedBytes ?? 0;

    expect(() =>
      buffer.transaction(() => {
        const current = buffer.get('part/large', 'part');
        if (current === undefined) throw new Error('expected buffered large row');
        buffer.set('part/large', {
          ...current,
          text: `${current.text}${'x'.repeat(oldFlushedBytes * 4)}`,
          serializedBytes: oldFlushedBytes * 5,
        });
        buffer.flush();
        throw new Error('rollback');
      })
    ).toThrow('rollback');
    batches.length = 0;

    const restored = buffer.get('part/large', 'part');
    expect(restored?.text).toBe(original.text);
    expect(restored?.lastFlushedBytes).toBe(oldFlushedBytes);
    if (restored === undefined) throw new Error('expected restored buffered row');
    buffer.set('part/large', {
      ...restored,
      text: `${restored.text}y`,
      serializedBytes: oldFlushedBytes + 100,
    });
    vi.advanceTimersByTime(PART_TEXT_FLUSH_MS);
    expect(batches).toEqual([]);
    vi.advanceTimersByTime(PART_TEXT_FLUSH_MS * 2);
    expect(batches).toEqual([[1]]);
    buffer.clear();
  });

  it('reports part session ids from dirty rows and the warm cache for one message', () => {
    const buffer = createPartTextBuffer({
      queries: { updateBufferedTextRows() {} },
      onFlushError: error => {
        throw error;
      },
    });
    const ownedPart = (id: string, messageID: string, sessionID: string, rowId: number) => ({
      kind: 'part' as const,
      rowId,
      sessionId: 'workspace_test',
      timestamp: 1,
      part: { id, messageID, sessionID, type: 'text' },
      text: 'Draft',
    });
    buffer.set('part/msg_a/prt_warm', ownedPart('prt_warm', 'msg_a', 'ses_warm', 1));
    buffer.flush();
    buffer.set('part/msg_a/prt_dirty', ownedPart('prt_dirty', 'msg_a', 'ses_dirty', 2));
    buffer.set(
      'part/msg_a_longer/prt_other',
      ownedPart('prt_other', 'msg_a_longer', 'ses_other', 3)
    );

    expect(buffer.partSessionIds('msg_a').sort()).toEqual(['ses_dirty', 'ses_warm']);
    buffer.clear();
  });
});
