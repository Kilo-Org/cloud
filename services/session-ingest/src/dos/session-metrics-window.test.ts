import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  readSessionMetricsWindow,
  SESSION_METRICS_WINDOW_MAX_ROW_BYTES,
} from './session-metrics-window';

type StoredRow = {
  id: number;
  item_id: string;
  item_type: string;
  item_data: string;
  item_data_r2_key?: string | null;
};

function project(row: StoredRow) {
  const bytes = row.item_data_r2_key != null ? 0 : Buffer.byteLength(row.item_data, 'utf8');
  return {
    id: row.id,
    item_id: row.item_id,
    item_type: row.item_type,
    item_data:
      row.item_data_r2_key != null || bytes > SESSION_METRICS_WINDOW_MAX_ROW_BYTES
        ? ''
        : row.item_data,
    body_bytes: bytes,
  };
}

function makeDb(
  rows: StoredRow[],
  selectedColumns: Array<Record<string, unknown>> = [],
  mainRows: StoredRow[] = rows
) {
  const sortedDesc = [...mainRows].sort((left, right) => right.id - left.id);
  return {
    select(columns: Record<string, unknown>) {
      selectedColumns.push(columns);
      if (!('body_bytes' in columns)) {
        return {
          from: () => ({
            where: () => ({
              limit: () => ({ get: () => undefined }),
            }),
          }),
        };
      }
      const projectedAnchors = () =>
        rows
          .filter(row => row.item_id === 'session' || row.item_id === 'kilo_meta')
          .sort((left, right) => left.id - right.id)
          .map(project)
          .filter(row => row.item_data !== '');
      return {
        from: () => ({
          where: () => ({
            orderBy: () => ({
              limit: (limit: number) => ({
                all: () => sortedDesc.slice(0, limit).map(project),
              }),
            }),
            all: projectedAnchors,
          }),
        }),
      };
    },
  } as never;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('readSessionMetricsWindow', () => {
  it('projects body_bytes and never encodes rows in JavaScript', () => {
    const encode = vi.spyOn(TextEncoder.prototype, 'encode');
    const selected: Array<Record<string, unknown>> = [];
    const db = makeDb(
      [
        { id: 1, item_id: 'message-1', item_type: 'message', item_data: '{"text":"héllo"}' },
        { id: 2, item_id: 'session', item_type: 'session', item_data: '{"id":"s"}' },
      ],
      selected
    );

    const result = readSessionMetricsWindow(db as never);

    expect(result.bounded).toBe(false);
    expect(result.rows).toEqual([
      { item_type: 'message', item_data: '{"text":"héllo"}' },
      { item_type: 'session', item_data: '{"id":"s"}' },
    ]);
    expect('body_bytes' in selected[0]).toBe(true);
    expect(encode).not.toHaveBeenCalled();
  });

  it('counts UTF-8 bytes from the projection when enforcing the byte budget', () => {
    const encode = vi.spyOn(TextEncoder.prototype, 'encode');
    const body = 'a'.repeat(SESSION_METRICS_WINDOW_MAX_ROW_BYTES);
    const rows: StoredRow[] = Array.from({ length: 9 }, (_, index) => ({
      id: index + 1,
      item_id: `message-${index + 1}`,
      item_type: 'message',
      item_data: body,
    }));

    const result = readSessionMetricsWindow(makeDb(rows) as never);

    expect(result.rows).toHaveLength(8);
    expect(result.rowCount).toBe(9);
    expect(result.bounded).toBe(true);
    expect(encode).not.toHaveBeenCalled();
  });

  it('drops oversized multibyte rows and R2-offloaded rows using the projected length', () => {
    const encode = vi.spyOn(TextEncoder.prototype, 'encode');
    const rows: StoredRow[] = [
      { id: 4, item_id: 'message-large', item_type: 'message', item_data: 'é'.repeat(600_000) },
      {
        id: 3,
        item_id: 'message-r2',
        item_type: 'message',
        item_data: '{}',
        item_data_r2_key: 'items/3',
      },
      { id: 2, item_id: 'message-edge', item_type: 'message', item_data: 'é'.repeat(524_288) },
      { id: 1, item_id: 'message-small', item_type: 'message', item_data: '{"ok":true}' },
    ];

    const result = readSessionMetricsWindow(makeDb(rows) as never);

    expect(result.rows).toEqual([
      { item_type: 'message', item_data: '{"ok":true}' },
      { item_type: 'message', item_data: 'é'.repeat(524_288) },
    ]);
    expect(result.rowCount).toBe(4);
    expect(result.bounded).toBe(true);
    expect(encode).not.toHaveBeenCalled();
  });

  it('deduplicates anchors already visited by the main scan', () => {
    const rows: StoredRow[] = [
      { id: 10, item_id: 'message-1', item_type: 'message', item_data: '{}' },
      { id: 5, item_id: 'session', item_type: 'session', item_data: '{"id":"s"}' },
      { id: 2, item_id: 'kilo_meta', item_type: 'kilo_meta', item_data: '{"platform":"cli"}' },
    ];
    const mainRows = rows.filter(row => row.item_id !== 'kilo_meta');

    const result = readSessionMetricsWindow(makeDb(rows, [], mainRows) as never);

    expect(result.rows).toEqual([
      { item_type: 'kilo_meta', item_data: '{"platform":"cli"}' },
      { item_type: 'session', item_data: '{"id":"s"}' },
      { item_type: 'message', item_data: '{}' },
    ]);
    expect(result.rowCount).toBe(2);
    expect(result.bounded).toBe(false);
  });
});
