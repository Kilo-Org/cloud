import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { type SQL } from 'drizzle-orm';
import { SQLiteSyncDialect } from 'drizzle-orm/sqlite-core';
import { describe, expect, it } from 'vitest';
import { migrationsCurrent, type MigrationJournalDb } from './durable-object-migrations';

function valuesDb(sqlite: DatabaseSync): MigrationJournalDb {
  const dialect = new SQLiteSyncDialect();
  return {
    values<T extends unknown[]>(query: SQL): T[] {
      const compiled = dialect.sqlToQuery(query);
      return sqlite
        .prepare(compiled.sql)
        .all(...(compiled.params as SQLInputValue[]))
        .map(row => Object.values(row)) as T[];
    },
  };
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
    expect(migrationsCurrent({} as MigrationJournalDb, 100)).toBe(false);
  });
});
