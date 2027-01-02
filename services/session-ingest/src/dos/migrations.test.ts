import { readFileSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import type { SQL } from 'drizzle-orm';
import { SQLiteSyncDialect } from 'drizzle-orm/sqlite-core';
import type { DrizzleSqliteDODatabase } from 'drizzle-orm/durable-sqlite';
import { describe, expect, it } from 'vitest';
import { ensureSessionAccessCacheTables, hasStoredTable } from './migrations';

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

describe('session access cache migration', () => {
  it('creates indexed scope fence and scoped child tables and uses them in delete plans', () => {
    const sqlite = new DatabaseSync(':memory:');
    try {
      ensureSessionAccessCacheTables(allDb(sqlite));
      const migrationSql = readFileSync(
        new URL('../../drizzle/0011_session_access_cache_tables.sql', import.meta.url).pathname,
        'utf8'
      );
      expect(migrationSql).toBeTruthy();
      expect(migrationSql).not.toMatch(/create\s+table/i);
      for (const statement of migrationSql.split('--> statement-breakpoint')) {
        if (statement.trim().length > 0) sqlite.exec(statement);
      }

      const tables = sqlite
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
        .all()
        .map(row => (row as { name: string }).name);
      expect(tables).toEqual(['scope_identity_fences', 'scoped_child_access']);

      const indexes = sqlite
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_%' ORDER BY name"
        )
        .all()
        .map(row => (row as { name: string }).name);
      expect(indexes).toEqual([
        'scope_identity_fences_expires_at_idx',
        'scoped_child_access_expires_at_idx',
        'scoped_child_access_organization_id_idx',
      ]);

      const plan = (statement: string) =>
        sqlite
          .prepare(`EXPLAIN QUERY PLAN ${statement}`)
          .all()
          .map(row => (row as { detail: string }).detail)
          .join(' ');
      expect(plan('DELETE FROM scope_identity_fences WHERE expires_at <= 1000')).toContain(
        'scope_identity_fences_expires_at_idx'
      );
      expect(plan('DELETE FROM scoped_child_access WHERE expires_at <= 1000')).toContain(
        'scoped_child_access_expires_at_idx'
      );
      expect(plan("DELETE FROM scoped_child_access WHERE organization_id = 'org'")).toContain(
        'scoped_child_access_organization_id_idx'
      );

      const insertFence = sqlite.prepare(
        'INSERT INTO scope_identity_fences (session_id, identity, expires_at) VALUES (?, ?, ?)'
      );
      insertFence.run('current', 'identity', 10_000);
      for (let index = 0; index < 130; index += 1) {
        insertFence.run(`session_${String(index).padStart(3, '0')}`, 'identity', 1000 + index);
      }
      sqlite.exec(`
        DELETE FROM scope_identity_fences
        WHERE session_id <> 'current'
          AND session_id IN (
            SELECT session_id FROM scope_identity_fences
            WHERE session_id <> 'current'
            ORDER BY expires_at DESC
            LIMIT -1 OFFSET 127
          )
      `);
      const remaining = sqlite
        .prepare('SELECT session_id FROM scope_identity_fences ORDER BY session_id')
        .all()
        .map(row => (row as { session_id: string }).session_id);
      expect(remaining).toHaveLength(128);
      expect(remaining).toContain('current');
      expect(remaining).toContain('session_129');
      expect(remaining).not.toContain('session_000');
    } finally {
      sqlite.close();
    }
  });
});
