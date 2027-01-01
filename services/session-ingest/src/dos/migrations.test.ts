import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import type { SQL } from 'drizzle-orm';
import { SQLiteSyncDialect } from 'drizzle-orm/sqlite-core';
import type { DrizzleSqliteDODatabase } from 'drizzle-orm/durable-sqlite';
import { describe, expect, it } from 'vitest';
import { hasStoredTable } from './migrations';

function allDb(sqlite: DatabaseSync): Pick<DrizzleSqliteDODatabase, 'all'> {
  const dialect = new SQLiteSyncDialect();
  return {
    all<T extends Record<string, unknown>>(query: SQL): T[] {
      const compiled = dialect.sqlToQuery(query);
      return sqlite.prepare(compiled.sql).all(...(compiled.params as SQLInputValue[])) as T[];
    },
  } as unknown as Pick<DrizzleSqliteDODatabase, 'all'>;
}

describe('hasStoredTable', () => {
  it('reports whether the named table exists', () => {
    const sqlite = new DatabaseSync(':memory:');
    try {
      const db = allDb(sqlite);
      expect(hasStoredTable(db, 'ingest_items')).toBe(false);
      sqlite.exec('CREATE TABLE ingest_items (id integer primary key)');
      expect(hasStoredTable(db, 'ingest_items')).toBe(true);
      expect(hasStoredTable(db, 'other_table')).toBe(false);
    } finally {
      sqlite.close();
    }
  });

  it('assumes a stored schema when the handle cannot query tables', () => {
    expect(hasStoredTable({} as Pick<DrizzleSqliteDODatabase, 'all'>, 'ingest_items')).toBe(true);
  });
});
