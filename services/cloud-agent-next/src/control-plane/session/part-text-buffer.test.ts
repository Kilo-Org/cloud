import { afterEach, describe, expect, it, vi } from 'vitest';
import { MAX_INGEST_EVENT_BYTES } from '../../shared/ingest-frame.js';
import {
  createPartTextBuffer,
  PART_TEXT_FLUSH_MS,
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
});
