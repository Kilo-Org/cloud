/**
 * Guards the safe-migration shape of 0556 and the concurrent indexes it adds to
 * app_reported_messages, a table that already holds production rows. Like
 * migration-journal.test.ts this reads generated files and schema definitions only.
 */
import { describe, expect, it } from '@jest/globals';
import { getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0556_app_reported_messages_ownership_and_retention';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;

function readMigrationSql(): string {
  return fs.readFileSync(path.join(__dirname, 'migrations', MIGRATION_FILE), 'utf-8');
}

function indexConcurrency(table: PgTable) {
  return new Map(
    getTableConfig(table).indexes.map(index => [index.config.name, index.config.concurrently])
  );
}

describe('app_reported_messages ownership and retention migration', () => {
  it('declares the new indexes concurrent in the schema and snapshot', () => {
    const indexes = indexConcurrency(schema.app_reported_messages);
    expect(indexes.get('idx_app_reported_messages_kilo_user_id')).toBe(true);
    expect(indexes.get('idx_app_reported_messages_created_at')).toBe(true);
    expect(indexes.has('idx_app_reported_messages_cli_session_id')).toBe(true);

    const snapshot = JSON.parse(
      fs.readFileSync(path.join(__dirname, 'migrations', 'meta', '0556_snapshot.json'), 'utf-8')
    ) as { tables: Record<string, { indexes: Record<string, { concurrently: boolean }> }> };
    const table = snapshot.tables['public.app_reported_messages'];
    expect(table?.indexes['idx_app_reported_messages_kilo_user_id']?.concurrently).toBe(true);
    expect(table?.indexes['idx_app_reported_messages_created_at']?.concurrently).toBe(true);
  });

  it('links the snapshot to the previous migration and records the new column and foreign key', () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; when: number; tag: string }[] };
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    if (!entry) throw new Error('missing journal entry');
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(entry.idx).toBe(556);
    expect(entry.when).toBeGreaterThan(previous.when);

    const previousSnapshot = JSON.parse(
      fs.readFileSync(
        path.join(
          migrationsDir,
          'meta',
          `${previous.idx.toString().padStart(4, '0')}_snapshot.json`
        ),
        'utf-8'
      )
    ) as { id: string };
    const currentSnapshot = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '0556_snapshot.json'), 'utf-8')
    ) as {
      prevId: string;
      tables: Record<
        string,
        {
          columns: Record<string, unknown>;
          foreignKeys: Record<string, { columnsFrom: string[]; onDelete: string }>;
        }
      >;
    };
    expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
    const table = currentSnapshot.tables['public.app_reported_messages'];
    expect(Object.keys(table?.columns ?? {})).toContain('kilo_user_id');
    expect(
      table?.foreignKeys['app_reported_messages_kilo_user_id_kilocode_users_id_fk']
    ).toMatchObject({
      columnsFrom: ['kilo_user_id'],
      onDelete: 'set null',
    });
  });

  it('runs each locking step in its own transaction with retry guards', () => {
    const sql = readMigrationSql();
    const statements = sql
      .split('--> statement-breakpoint')
      .map(statement =>
        statement
          .split('\n')
          .filter(line => !line.trimStart().startsWith('--'))
          .join('\n')
          .trim()
      )
      .filter(Boolean);
    expect(statements[0]).toBe('COMMIT;');
    expect(statements.at(-1)).toBe('BEGIN;');

    let inTransaction = false;
    for (const statement of statements) {
      if (statement === 'BEGIN;') {
        inTransaction = true;
      } else if (statement === 'COMMIT;') {
        inTransaction = false;
      } else if (statement.startsWith('DO $$') || statement.startsWith('SET LOCAL')) {
        expect(inTransaction).toBe(true);
      }
    }

    // Column addition, foreign key creation, backfill and validation each skip
    // work already committed by an earlier attempt.
    expect(sql).toContain('FROM pg_attribute');
    expect(sql).toContain('FROM pg_constraint');
    expect(sql).toContain('NOT VALID');
    expect(sql).toContain('VALIDATE CONSTRAINT');
    expect(sql).toContain('AND arm."kilo_user_id" IS NULL');
    expect(sql).toContain('AND cs."kilo_user_id" IS NOT NULL');
    expect(sql).toContain('EXCEPTION WHEN lock_not_available');

    const backfillTransaction = sql
      .split(/\bCOMMIT;/)
      .find(block => block.includes('UPDATE "app_reported_messages" AS arm'));
    expect(backfillTransaction).toContain('SET LOCAL statement_timeout = 0;');
  });

  it('builds both new indexes concurrently with a retry-safe drop first', () => {
    const sql = readMigrationSql();
    for (const indexName of [
      'idx_app_reported_messages_kilo_user_id',
      'idx_app_reported_messages_created_at',
    ]) {
      expect(sql).toContain(`DROP INDEX CONCURRENTLY IF EXISTS "${indexName}"`);
      expect(sql).toContain(`CREATE INDEX CONCURRENTLY "${indexName}"`);
      expect(sql).not.toContain(`CREATE INDEX "${indexName}"`);
    }
    expect(sql).toContain('SET statement_timeout = 0;');
    expect(sql).toContain('SET lock_timeout = 0;');
    expect(sql).toContain('RESET lock_timeout;');
    expect(sql).toContain('RESET statement_timeout;');
  });
});
