import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { URL } from 'node:url';
import { sql, type SQL } from 'drizzle-orm';
import type { DrizzleSqliteDODatabase } from 'drizzle-orm/durable-sqlite';
import { SQLiteSyncDialect } from 'drizzle-orm/sqlite-core';
import { describe, expect, it, vi } from 'vitest';

import {
  SESSION_METRICS_WINDOW_MAX_ROW_BYTES,
  SESSION_METRICS_WINDOW_MAX_ROWS,
  readSessionMetricsWindow,
} from './session-metrics-window';

type ExecutedStatement = { sql: string; params: Array<string | number> };

function createSqliteDatabase(): DatabaseSync {
  const sqlite = new DatabaseSync(':memory:');
  const directory = new URL('../../drizzle/', import.meta.url);
  for (const name of readdirSync(directory)
    .filter(name => name.endsWith('.sql'))
    .sort()) {
    const migration = readFileSync(new URL(name, directory), 'utf8');
    for (const statement of migration.split('--> statement-breakpoint')) {
      const trimmed = statement.trim();
      if (trimmed.length > 0) sqlite.exec(trimmed);
    }
  }
  return sqlite;
}

function drizzleDb(sqlite: DatabaseSync, statements: ExecutedStatement[]): DrizzleSqliteDODatabase {
  const dialect = new SQLiteSyncDialect();
  const compile = (expression: unknown) => {
    const isQuery =
      typeof expression === 'object' && expression !== null && 'toQuery' in expression;
    return dialect.sqlToQuery(isQuery ? (expression as SQL) : sql`${expression as SQL}`);
  };
  const record = (statement: string, params: SQLInputValue[]) => {
    statements.push({
      sql: statement,
      params: params.filter((value): value is string | number => typeof value !== 'object'),
    });
  };
  return {
    all(query: SQL) {
      const compiled = dialect.sqlToQuery(query);
      record(compiled.sql, compiled.params as SQLInputValue[]);
      return sqlite.prepare(compiled.sql).all(...(compiled.params as SQLInputValue[]));
    },
    select(selected: Record<string, unknown>) {
      let condition: SQL | undefined;
      let order: SQL | undefined;
      let limit: number | undefined;
      const execute = (mode: 'all' | 'get') => {
        const fields = Object.entries(selected).map(([alias, expression]) => {
          const compiled = compile(expression);
          return { sql: `${compiled.sql} AS "${alias}"`, params: compiled.params };
        });
        const compiledCondition =
          condition === undefined ? { sql: '1 = 1', params: [] } : compile(condition);
        const compiledOrder = order === undefined ? undefined : compile(order);
        const statement =
          `SELECT ${fields.map(field => field.sql).join(', ')} FROM ingest_items` +
          ` WHERE ${compiledCondition.sql}` +
          (compiledOrder === undefined ? '' : ` ORDER BY ${compiledOrder.sql}`) +
          (limit === undefined ? '' : ` LIMIT ${limit}`);
        const params = [
          ...fields.flatMap(field => field.params),
          ...compiledCondition.params,
          ...(compiledOrder?.params ?? []),
        ] as SQLInputValue[];
        record(statement, params);
        const prepared = sqlite.prepare(statement);
        return mode === 'get' ? prepared.get(...params) : prepared.all(...params);
      };
      const query = {
        from: () => query,
        where: (next: SQL) => {
          condition = next;
          return query;
        },
        orderBy: (...next: unknown[]) => {
          order = sql.join(
            next.map(item => sql`${item as SQL}`),
            sql`, `
          );
          return query;
        },
        limit: (next: number) => {
          limit = next;
          return query;
        },
        all: () => execute('all'),
        get: () => execute('get'),
      };
      return query;
    },
  } as unknown as DrizzleSqliteDODatabase;
}

function anchorLookupStatements(statements: ExecutedStatement[]): ExecutedStatement[] {
  return statements.filter(entry => entry.params.includes('kilo_meta'));
}

function insertRow(
  sqlite: DatabaseSync,
  row: {
    itemId: string;
    itemType?: string;
    itemData: string;
    itemDataR2Key?: string | null;
  }
) {
  const insert = sqlite.prepare(
    'INSERT INTO ingest_items (item_id, item_type, item_data, item_data_r2_key) ' +
      'VALUES (?, ?, ?, ?)'
  );
  insert.run(row.itemId, row.itemType ?? 'message', row.itemData, row.itemDataR2Key ?? null);
}

describe('readSessionMetricsWindow', () => {
  it('reads more than one old page with a single scan statement', () => {
    const sqlite = createSqliteDatabase();
    try {
      for (let index = 0; index < 20; index += 1) {
        insertRow(sqlite, {
          itemId: `message/${String(index).padStart(2, '0')}`,
          itemData: `{"index":${index}}`,
        });
      }
      const statements: ExecutedStatement[] = [];
      const window = readSessionMetricsWindow(drizzleDb(sqlite, statements));
      const scanStatements = statements.filter(
        entry => entry.sql.includes('session_diff') || entry.params.includes('session_diff')
      );

      expect(scanStatements).toHaveLength(1);
      // Each bounded scan measures the body once for the inline projection and once for the
      // byte budget, never once per projection branch.
      expect(scanStatements[0].sql.match(/length\(CAST/g)).toHaveLength(2);
      expect(window.rowCount).toBe(20);
      expect(window.bounded).toBe(false);
      expect(window.rows.map(row => row.item_data)).toEqual(
        Array.from({ length: 20 }, (_, index) => `{"index":${index}}`)
      );
      expect(anchorLookupStatements(statements)).toHaveLength(0);
    } finally {
      sqlite.close();
    }
  });

  it('skips the anchor lookup when the scan covers every eligible row', () => {
    const sqlite = createSqliteDatabase();
    try {
      insertRow(sqlite, { itemId: 'session', itemType: 'session', itemData: '{"t":1}' });
      insertRow(sqlite, { itemId: 'kilo_meta', itemType: 'kilo_meta', itemData: '{"org":1}' });
      insertRow(sqlite, { itemId: 'message/1', itemData: '{"index":1}' });
      const statements: ExecutedStatement[] = [];
      const window = readSessionMetricsWindow(drizzleDb(sqlite, statements));

      expect(anchorLookupStatements(statements)).toHaveLength(0);
      expect(window).toEqual({
        rows: [
          { item_type: 'session', item_data: '{"t":1}' },
          { item_type: 'kilo_meta', item_data: '{"org":1}' },
          { item_type: 'message', item_data: '{"index":1}' },
        ],
        rowCount: 3,
        bounded: false,
      });
    } finally {
      sqlite.close();
    }
  });

  it('still looks up anchors when the row ceiling stops the scan', () => {
    const sqlite = createSqliteDatabase();
    try {
      insertRow(sqlite, { itemId: 'session', itemType: 'session', itemData: '{"t":1}' });
      insertRow(sqlite, { itemId: 'kilo_meta', itemType: 'kilo_meta', itemData: '{"org":1}' });
      for (let index = 0; index < SESSION_METRICS_WINDOW_MAX_ROWS; index += 1) {
        insertRow(sqlite, {
          itemId: `message/${String(index)}`,
          itemData: `{"index":${index}}`,
        });
      }
      const statements: ExecutedStatement[] = [];
      const window = readSessionMetricsWindow(drizzleDb(sqlite, statements));

      expect(anchorLookupStatements(statements)).toHaveLength(1);
      expect(window.rowCount).toBe(SESSION_METRICS_WINDOW_MAX_ROWS);
      expect(window.bounded).toBe(false);
      expect(window.rows.map(row => row.item_type)).toEqual([
        'session',
        'kilo_meta',
        ...Array.from({ length: SESSION_METRICS_WINDOW_MAX_ROWS }, () => 'message'),
      ]);
    } finally {
      sqlite.close();
    }
  });

  it('uses projected byte lengths without encoding row bodies', () => {
    const sqlite = createSqliteDatabase();
    try {
      // Every fill row sits below the per-row ceiling, so only the cumulative total byte budget
      // can stop the read: eight fill rows fit after the newest row, and the ninth crosses it.
      const fillBytes = SESSION_METRICS_WINDOW_MAX_ROW_BYTES - 1;
      const fillBody = 'x'.repeat(fillBytes);
      for (let index = 0; index < 9; index += 1) {
        insertRow(sqlite, { itemId: `message/fill-${index}`, itemData: fillBody });
      }
      insertRow(sqlite, { itemId: 'message/newest', itemData: '界' });
      const statements: ExecutedStatement[] = [];
      const db = drizzleDb(sqlite, statements);
      const encode = vi.spyOn(TextEncoder.prototype, 'encode');
      try {
        const window = readSessionMetricsWindow(db);

        expect(encode).not.toHaveBeenCalled();
        const scanStatements = statements.filter(
          entry => entry.sql.includes('session_diff') || entry.params.includes('session_diff')
        );
        expect(scanStatements).toHaveLength(1);
        // Small bodies travel with the single scan; only the accepted large bodies are fetched.
        const bodyFetch = statements.find(
          entry => entry.sql.includes(' AS id') && /IN\s*\(/.test(entry.sql)
        );
        const fetchedIds =
          bodyFetch?.sql
            .match(/IN\s*\(\s*([^)]*)\)/)?.[1]
            ?.split(/[,\s]+/)
            .map(Number) ?? [];
        expect(new Set(fetchedIds)).toEqual(new Set([2, 3, 4, 5, 6, 7, 8, 9]));
        expect(window.rowCount).toBe(10);
        expect(window.bounded).toBe(true);
        expect(window.rows).toHaveLength(9);
        expect(window.rows.slice(0, 8).every(row => row.item_data.length === fillBytes)).toBe(true);
        expect(window.rows[8]).toEqual({ item_type: 'message', item_data: '界' });
        expect(anchorLookupStatements(statements)).toHaveLength(1);
      } finally {
        encode.mockRestore();
      }
    } finally {
      sqlite.close();
    }
  });

  it('treats projected dropped bodies as partial without encoding them', () => {
    const sqlite = createSqliteDatabase();
    try {
      insertRow(sqlite, {
        itemId: 'message/kept',
        itemData: '{"role":"user"}',
      });
      insertRow(sqlite, {
        itemId: 'message/offloaded',
        itemData: '{"role":"assistant"}',
        itemDataR2Key: 'message/offloaded/body',
      });
      const statements: ExecutedStatement[] = [];
      const db = drizzleDb(sqlite, statements);
      const encode = vi.spyOn(TextEncoder.prototype, 'encode');
      try {
        const window = readSessionMetricsWindow(db);

        expect(encode).not.toHaveBeenCalled();
        expect(window).toEqual({
          rows: [{ item_type: 'message', item_data: '{"role":"user"}' }],
          rowCount: 2,
          bounded: true,
        });
      } finally {
        encode.mockRestore();
      }
    } finally {
      sqlite.close();
    }
  });
});
