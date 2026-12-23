import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { type SQL } from 'drizzle-orm';
import { SQLiteSyncDialect } from 'drizzle-orm/sqlite-core';
import type { DrizzleSqliteDODatabase } from 'drizzle-orm/durable-sqlite';
import { describe, expect, it } from 'vitest';
import { hasStoredTable, migrationsCurrent } from './migrations';

function valuesDb(sqlite: DatabaseSync): Pick<DrizzleSqliteDODatabase, 'values'> {
  const dialect = new SQLiteSyncDialect();
  return {
    values<T extends unknown[]>(query: SQL): T[] {
      const compiled = dialect.sqlToQuery(query);
      return sqlite
        .prepare(compiled.sql)
        .all(...(compiled.params as SQLInputValue[]))
        .map(row => Object.values(row)) as T[];
    },
  } as unknown as Pick<DrizzleSqliteDODatabase, 'values'>;
}

function allDb(sqlite: DatabaseSync): Pick<DrizzleSqliteDODatabase, 'all'> {
  const dialect = new SQLiteSyncDialect();
  return {
    all<T extends Record<string, unknown>>(query: SQL): T[] {
      const compiled = dialect.sqlToQuery(query);
      return sqlite.prepare(compiled.sql).all(...(compiled.params as SQLInputValue[])) as T[];
    },
  } as unknown as Pick<DrizzleSqliteDODatabase, 'all'>;
}

function createJournal(
  sqlite: DatabaseSync,
  rows: Array<number | string | null>,
  columnType: 'numeric' | 'text' = 'numeric'
) {
  sqlite.exec(
    `CREATE TABLE __drizzle_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, hash text NOT NULL, created_at ${columnType})`
  );
  const insert = sqlite.prepare(
    'INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)'
  );
  for (const createdAt of rows) insert.run('', createdAt);
}

describe('migrationsCurrent', () => {
  it('reads as not migrated when the journal table is missing', () => {
    const sqlite = new DatabaseSync(':memory:');
    try {
      expect(migrationsCurrent(valuesDb(sqlite), 100)).toBe(false);
    } finally {
      sqlite.close();
    }
  });

  it('reads as not migrated when the journal is empty or has a null timestamp', () => {
    for (const rows of [[], [null]]) {
      const sqlite = new DatabaseSync(':memory:');
      try {
        createJournal(sqlite, rows);
        expect(migrationsCurrent(valuesDb(sqlite), 100)).toBe(false);
      } finally {
        sqlite.close();
      }
    }
  });

  it('compares the newest recorded timestamp with the bundled journal', () => {
    const sqlite = new DatabaseSync(':memory:');
    try {
      createJournal(sqlite, [50, 100, 25]);
      const db = valuesDb(sqlite);
      expect(migrationsCurrent(db, 100)).toBe(true);
      expect(migrationsCurrent(db, 101)).toBe(false);
      expect(migrationsCurrent(db, 50)).toBe(true);
    } finally {
      sqlite.close();
    }
  });

  it('accepts numeric strings and newer timestamps', () => {
    const sqlite = new DatabaseSync(':memory:');
    try {
      createJournal(sqlite, ['250'], 'text');
      const [stored] = sqlite
        .prepare('SELECT created_at FROM __drizzle_migrations ORDER BY created_at DESC LIMIT 1')
        .all() as Array<{ created_at: unknown }>;
      expect(typeof stored?.created_at).toBe('string');
      const db = valuesDb(sqlite);
      expect(migrationsCurrent(db, 250)).toBe(true);
      expect(migrationsCurrent(db, 251)).toBe(false);
    } finally {
      sqlite.close();
    }
  });

  it('reads as not migrated when the handle cannot report values', () => {
    expect(migrationsCurrent({} as Pick<DrizzleSqliteDODatabase, 'values'>, 100)).toBe(false);
  });
});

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
