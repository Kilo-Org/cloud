/**
 * Guards the reported messages lifecycle migration: guarded column/foreign-key
 * phases, a batched ownership backfill, and concurrent indexes for ownership
 * lookups and retention cleanup. Like `migration-journal.test.ts` this reads the
 * generated files and schema definitions only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0551_app_reported_messages_lifecycle';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const OWNER_INDEX = 'IDX_app_reported_messages_kilo_user_id_report_id';
const CREATED_AT_INDEX = 'IDX_app_reported_messages_created_at';
const FOREIGN_KEY = 'app_reported_messages_kilo_user_id_kilocode_users_id_fk';

function indexDefinitions(table: PgTable) {
  const config = getTableConfig(table);
  const dialect = new PgDialect();
  return new Map(
    config.indexes.map(index => [
      index.config.name,
      {
        columns: index.config.columns.map(column => {
          const name = (column as { name?: unknown }).name;
          return typeof name === 'string' ? name : dialect.sqlToQuery(column as SQL).sql;
        }),
        unique: index.config.unique,
        concurrently: index.config.concurrently,
      },
    ])
  );
}

function readMigrationSql(): string {
  return fs.readFileSync(path.join(__dirname, 'migrations', MIGRATION_FILE), 'utf-8');
}

function readSnapshot(idx: number): {
  id: string;
  prevId: string;
  tables: Record<string, { indexes: Record<string, unknown> }>;
} {
  return JSON.parse(
    fs.readFileSync(
      path.join(
        __dirname,
        'migrations',
        'meta',
        `${idx.toString().padStart(4, '0')}_snapshot.json`
      ),
      'utf-8'
    )
  );
}

describe('app_reported_messages lifecycle migration', () => {
  it('declares concurrent ownership and retention indexes', () => {
    const indexes = indexDefinitions(schema.app_reported_messages);

    expect(indexes.get(OWNER_INDEX)).toEqual({
      columns: ['kilo_user_id', 'report_id'],
      unique: false,
      concurrently: true,
    });
    expect(indexes.get(CREATED_AT_INDEX)).toEqual({
      columns: ['created_at'],
      unique: false,
      concurrently: true,
    });
  });

  it('links the snapshot to the previous migration and records the indexes', () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; when: number; tag: string }[] };
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');

    const previousSnapshot = readSnapshot(previous.idx);
    const currentSnapshot = readSnapshot(entry.idx);
    expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
    expect(
      Object.keys(currentSnapshot.tables['public.app_reported_messages']?.indexes ?? {}).sort()
    ).toEqual([CREATED_AT_INDEX, OWNER_INDEX]);
  });

  it('has no pending schema diff against the latest migration snapshot', async () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; tag: string }[] };
    expect(journal.entries.some(entry => entry.tag === MIGRATION_TAG)).toBe(true);
    const latest = journal.entries.at(-1);
    if (!latest) throw new Error('journal is empty');

    const snapshotPath = path.join(
      migrationsDir,
      'meta',
      `${latest.idx.toString().padStart(4, '0')}_snapshot.json`
    );
    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-redundant-type-constituents -- drizzle-kit API types
    const latestSnapshot: Parameters<typeof generateMigration>[0] & { id: string } = JSON.parse(
      fs.readFileSync(snapshotPath, 'utf-8')
    );
    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-member-access -- drizzle-kit API types
    const currentSchema = generateDrizzleJson(schema, latestSnapshot.id);
    const pending = await generateMigration(latestSnapshot, currentSchema);

    expect(pending).toEqual([]);
  });

  it('guards the foreign key, backfills in batches, and builds indexes concurrently', () => {
    const sql = readMigrationSql();
    const statements = sql
      .split('--> statement-breakpoint')
      .map(chunk => chunk.replace(/^\s*--.*$/gm, '').trim())
      .filter(Boolean);
    expect(statements[0]).toBe('COMMIT;');
    expect(statements.at(-1)).toBe('BEGIN;');

    const addForeignKey = sql.indexOf(`ADD CONSTRAINT "${FOREIGN_KEY}"`);
    const backfill = sql.indexOf('LIMIT batch_size');
    const validateForeignKey = sql.indexOf(`VALIDATE CONSTRAINT "${FOREIGN_KEY}"`);
    expect(addForeignKey).toBeGreaterThan(-1);
    expect(backfill).toBeGreaterThan(addForeignKey);
    expect(validateForeignKey).toBeGreaterThan(backfill);
    if (addForeignKey !== -1 && validateForeignKey !== -1) {
      expect(sql.slice(addForeignKey, validateForeignKey)).toMatch(/COMMIT;[\s\S]*BEGIN;/);
    }
    expect(sql).toContain('NOT VALID');
    expect(sql).toContain('EXCEPTION WHEN lock_not_available');
    expect(sql).toContain(`DROP INDEX CONCURRENTLY IF EXISTS "${OWNER_INDEX}"`);
    expect(sql).toContain(`DROP INDEX CONCURRENTLY IF EXISTS "${CREATED_AT_INDEX}"`);
    expect(sql).toContain(`CREATE INDEX CONCURRENTLY "${OWNER_INDEX}"`);
    expect(sql).toContain(`CREATE INDEX CONCURRENTLY "${CREATED_AT_INDEX}"`);
    expect(sql).not.toMatch(/CREATE (?:UNIQUE )?INDEX(?! CONCURRENTLY)/);
  });
});
