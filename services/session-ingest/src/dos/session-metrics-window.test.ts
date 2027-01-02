import type { DrizzleSqliteDODatabase } from 'drizzle-orm/durable-sqlite';
import { describe, expect, it, vi } from 'vitest';

import {
  SESSION_METRICS_WINDOW_MAX_ROW_BYTES,
  readSessionMetricsWindow,
} from './session-metrics-window';

type FakeRow = {
  id: number;
  item_id: string;
  item_type: string;
  item_data: string;
  body_bytes: number;
};

/**
 * Minimal Durable Object database double: page queries return rows in the supplied order and
 * consume one batch per `.limit()` call, anchor queries return no rows, and the cut probe sees
 * no older counted row.
 */
function createFakeDb(rows: FakeRow[]) {
  let cursor = 0;
  let limit: number | null = null;
  const query = {
    from() {
      return query;
    },
    where() {
      return query;
    },
    orderBy() {
      return query;
    },
    limit(value: number) {
      limit = value;
      return query;
    },
    get() {
      return undefined;
    },
    all() {
      if (limit === null) return [];
      const page = rows.slice(cursor, cursor + limit);
      cursor += page.length;
      limit = null;
      return page;
    },
  };
  return {
    db: {
      select() {
        limit = null;
        return query;
      },
    } as unknown as DrizzleSqliteDODatabase,
  };
}

describe('readSessionMetricsWindow', () => {
  it('uses projected byte lengths without encoding row bodies', () => {
    // Every fill row sits below the per-row ceiling, so only the cumulative total byte budget
    // can stop the read: eight fill rows fit after the newest row, and the ninth crosses it.
    const fillBytes = SESSION_METRICS_WINDOW_MAX_ROW_BYTES - 1;
    const fillRows = Array.from({ length: 9 }, (_, index) => ({
      id: 9 - index,
      item_id: `message/fill-${index}`,
      item_type: 'message',
      item_data: 'x',
      body_bytes: fillBytes,
    }));
    const harness = createFakeDb([
      {
        id: 10,
        item_id: 'message/newest',
        item_type: 'message',
        item_data: '界',
        body_bytes: 3,
      },
      ...fillRows,
    ]);
    const encode = vi.spyOn(TextEncoder.prototype, 'encode');
    try {
      const window = readSessionMetricsWindow(harness.db);

      expect(encode).not.toHaveBeenCalled();
      expect(window).toEqual({
        rows: [
          ...Array.from({ length: 8 }, () => ({ item_type: 'message', item_data: 'x' })),
          { item_type: 'message', item_data: '界' },
        ],
        rowCount: 10,
        bounded: true,
      });
    } finally {
      encode.mockRestore();
    }
  });

  it('treats projected dropped bodies as partial without encoding them', () => {
    const harness = createFakeDb([
      {
        id: 3,
        item_id: 'message/offloaded',
        item_type: 'message',
        item_data: '',
        body_bytes: 0,
      },
      {
        id: 2,
        item_id: 'message/kept',
        item_type: 'message',
        item_data: '{"role":"user"}',
        body_bytes: 15,
      },
    ]);
    const encode = vi.spyOn(TextEncoder.prototype, 'encode');
    try {
      const window = readSessionMetricsWindow(harness.db);

      expect(encode).not.toHaveBeenCalled();
      expect(window).toEqual({
        rows: [{ item_type: 'message', item_data: '{"role":"user"}' }],
        rowCount: 2,
        bounded: true,
      });
    } finally {
      encode.mockRestore();
    }
  });
});
