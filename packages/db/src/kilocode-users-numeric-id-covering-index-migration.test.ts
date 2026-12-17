/**
 * Guards the concurrent covering B-tree index
 * `IDX_kilocode_users_user_numeric_id_id` on `kilocode_users(user_numeric_id, id)`.
 * The unique index on `user_numeric_id` must remain because
 * `custom_llm_data_consents` references it through a foreign key. Like
 * `migration-journal.test.ts` this reads the generated files and schema
 * definitions only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0489_kilocode_users_user_numeric_id_covering_index';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;

type SyntheticKilocodeUser = {
  id: string;
  user_numeric_id: number;
  // Wide table columns that are not read by a covering lookup.
  email: string;
  profile_bio: string;
};

function indexDefinitions(table: PgTable) {
  const config = getTableConfig(table);
  const dialect = new PgDialect();
  return new Map(
    config.indexes.map(index => {
      const where = index.config.where;
      return [
        index.config.name,
        {
          columns: index.config.columns.map(column => {
            const name = (column as { name?: unknown }).name;
            return typeof name === 'string' ? name : dialect.sqlToQuery(column as SQL).sql;
          }),
          unique: index.config.unique,
          concurrently: index.config.concurrently,
          where: where ? dialect.sqlToQuery(where).sql : null,
        },
      ];
    })
  );
}

function readMigrationSql(): string {
  return fs.readFileSync(path.join(__dirname, 'migrations', MIGRATION_FILE), 'utf-8');
}

/**
 * Models an index-only scan: the heap row is only consulted for columns present
 * in the index. A lookup that needs a column outside the index key falls back
 * to reading the full wide row, counting one heap fetch per candidate row.
 */
function lookupNumericIdToId(
  index: { columns: string[] },
  rows: SyntheticKilocodeUser[],
  numericId: number
): { ids: string[]; heapFetches: number } {
  const candidates = rows.filter(row => row.user_numeric_id === numericId);
  const idIsCovered = index.columns.includes('id');
  if (!idIsCovered) {
    return { ids: candidates.map(row => row.id), heapFetches: candidates.length };
  }
  return { ids: candidates.map(row => row.id), heapFetches: 0 };
}

describe('kilocode_users user_numeric_id covering index', () => {
  it('declares the covering index as concurrent and keeps the unique index intact', () => {
    const indexes = indexDefinitions(schema.kilocode_users);
    expect(indexes.get('IDX_kilocode_users_user_numeric_id_id')).toEqual({
      columns: ['user_numeric_id', 'id'],
      unique: false,
      concurrently: true,
      where: null,
    });
    expect(indexes.get('UQ_kilocode_users_user_numeric_id')).toEqual({
      columns: ['user_numeric_id'],
      unique: true,
      concurrently: true,
      where: null,
    });
  });

  it('links the generated snapshot to the previous migration and records the index', () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; when: number; tag: string }[] };
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(489);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe('0488_credit_transactions_refund_principal_indexes');
    expect(entry.when).toBeGreaterThan(previous.when);
    const entryIndex = journal.entries.findIndex(candidate => candidate.tag === MIGRATION_TAG);
    for (const earlier of journal.entries.slice(0, entryIndex)) {
      expect(entry.when).toBeGreaterThan(earlier.when);
    }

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
      fs.readFileSync(
        path.join(migrationsDir, 'meta', `${entry.idx.toString().padStart(4, '0')}_snapshot.json`),
        'utf-8'
      )
    ) as {
      prevId: string;
      tables: Record<string, { indexes: Record<string, unknown> }>;
    };
    expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
    const indexes = currentSnapshot.tables['public.kilocode_users']?.indexes ?? {};
    expect(indexes).toHaveProperty('IDX_kilocode_users_user_numeric_id_id');
    expect(indexes).toHaveProperty('UQ_kilocode_users_user_numeric_id');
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

  it('breaks out the retry-safe concurrent index build with no blocking DDL', () => {
    const sql = readMigrationSql();
    const tokens = sql.split('--> statement-breakpoint').map(token => token.trim());
    expect(tokens).toEqual([
      'COMMIT;',
      'SET statement_timeout = 0;',
      'SET lock_timeout = 0;',
      'DROP INDEX CONCURRENTLY IF EXISTS "IDX_kilocode_users_user_numeric_id_id";',
      'CREATE INDEX CONCURRENTLY "IDX_kilocode_users_user_numeric_id_id" ON "kilocode_users" USING btree ("user_numeric_id","id");',
      'RESET lock_timeout;',
      'RESET statement_timeout;',
      'BEGIN;',
    ]);

    const withoutConcurrent = sql
      .replace(/DROP INDEX CONCURRENTLY IF EXISTS "[^"]+"/g, '')
      .replace(/CREATE (?:UNIQUE )?INDEX CONCURRENTLY/g, '');
    expect(withoutConcurrent).not.toMatch(/CREATE (?:UNIQUE )?INDEX\b/);
    expect(withoutConcurrent).not.toMatch(/DROP INDEX\b/);
    expect(withoutConcurrent).not.toMatch(/ALTER TABLE\b/);
    expect(sql).not.toMatch(/CREATE (?:UNIQUE )?INDEX CONCURRENTLY[^;]*IF NOT EXISTS/);
  });

  it('satisfies numeric-id to id lookups without heap fetches', () => {
    const indexes = indexDefinitions(schema.kilocode_users);
    const covering = indexes.get('IDX_kilocode_users_user_numeric_id_id');
    // Fall back to the unique index shape when the covering index is absent so
    // this test demonstrates the heap-fetch regression instead of crashing.
    const unique = indexes.get('UQ_kilocode_users_user_numeric_id');
    const effectiveIndex = covering ?? unique;
    if (!effectiveIndex) throw new Error('expected a user_numeric_id index');

    const rows: SyntheticKilocodeUser[] = [];
    for (let index = 0; index < 1000; index++) {
      rows.push({
        id: `user-${index.toString().padStart(5, '0')}`,
        user_numeric_id: index + 1,
        email: `user-${index}@example.com`,
        profile_bio: 'x'.repeat(200),
      });
    }

    const lookup = lookupNumericIdToId(effectiveIndex, rows, 501);
    expect(lookup.ids).toEqual(['user-00500']);
    expect(lookup.heapFetches).toBe(0);
  });
});
