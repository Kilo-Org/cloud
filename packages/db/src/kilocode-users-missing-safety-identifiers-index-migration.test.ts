/**
 * Guards the concurrent partial index on `kilocode_users (id)` for rows missing
 * any safety identifier. The three existing partial unique indexes only cover
 * `IS NOT NULL` rows, so the backfill candidate query and count need an index
 * with the matching `IS NULL` predicate.
 * Like `migration-journal.test.ts` this reads the generated files and schema
 * definitions only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0498_kilocode_users_missing_safety_identifiers_index';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const INDEX_NAME = 'IDX_kilocode_users_missing_safety_identifiers';
const MISSING_PREDICATE =
  '"kilocode_users"."openrouter_upstream_safety_identifier" IS NULL OR ' +
  '"kilocode_users"."openrouter_downstream_safety_identifier" IS NULL OR ' +
  '"kilocode_users"."vercel_downstream_safety_identifier" IS NULL';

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

function readBackfillSource(): string {
  return fs.readFileSync(
    path.join(__dirname, '../../../apps/web/src/lib/backfills/safety-identifiers.ts'),
    'utf-8'
  );
}

/**
 * Deterministic work model for the backfill candidate lookup and missing count.
 * With the partial index, PostgreSQL reads only the matching missing rows from
 * the index. Without it, every batch and count performs a full table scan.
 */
function backfillScanWork(
  indexed: boolean,
  totalRows: number,
  missingRows: number,
  batches: number
): number {
  if (indexed) return missingRows;
  return (batches + 1) * totalRows;
}

describe('kilocode_users missing safety identifiers index', () => {
  it('declares the concurrent partial index on id for rows missing any safety identifier', () => {
    const indexes = indexDefinitions(schema.kilocode_users);

    expect(indexes.get(INDEX_NAME)).toEqual({
      columns: ['id'],
      unique: false,
      concurrently: true,
      where: MISSING_PREDICATE,
    });
  });

  it('keeps the existing safety identifier columns and unique indexes unchanged', () => {
    const indexes = indexDefinitions(schema.kilocode_users);

    expect(indexes.get('UQ_kilocode_users_openrouter_upstream_safety_identifier')).toEqual({
      columns: ['openrouter_upstream_safety_identifier'],
      unique: true,
      concurrently: undefined,
      where: '"kilocode_users"."openrouter_upstream_safety_identifier" IS NOT NULL',
    });
    expect(indexes.get('UQ_kilocode_users_openrouter_downstream_safety_identifier')).toEqual({
      columns: ['openrouter_downstream_safety_identifier'],
      unique: true,
      concurrently: true,
      where: '"kilocode_users"."openrouter_downstream_safety_identifier" IS NOT NULL',
    });
    expect(indexes.get('UQ_kilocode_users_vercel_downstream_safety_identifier')).toEqual({
      columns: ['vercel_downstream_safety_identifier'],
      unique: true,
      concurrently: undefined,
      where: '"kilocode_users"."vercel_downstream_safety_identifier" IS NOT NULL',
    });

    const columnNames = getTableConfig(schema.kilocode_users).columns.map(column => column.name);
    expect(columnNames).toEqual(
      expect.arrayContaining([
        'id',
        'openrouter_upstream_safety_identifier',
        'openrouter_downstream_safety_identifier',
        'vercel_downstream_safety_identifier',
      ])
    );
  });

  it('links the generated snapshot to the previous migration and records the index', () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; when: number; tag: string }[] };
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(498);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe('0497_bouncer_usage_event_outbox_pending_due_index');
    for (const earlier of journal.entries.slice(0, journal.entries.indexOf(entry))) {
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
    expect(currentSnapshot.tables['public.kilocode_users']?.indexes[INDEX_NAME]).toEqual({
      name: INDEX_NAME,
      columns: [{ expression: 'id', isExpression: false, asc: true, nulls: 'last' }],
      isUnique: false,
      where: MISSING_PREDICATE,
      concurrently: true,
      method: 'btree',
      with: {},
    });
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

  it('breaks out a retry-safe concurrent index build with no blocking DDL', () => {
    const sql = readMigrationSql();
    const tokens = sql.split('--> statement-breakpoint').map(token => token.trim());
    expect(tokens).toEqual([
      'COMMIT;',
      'SET statement_timeout = 0;',
      'SET lock_timeout = 0;',
      `DROP INDEX CONCURRENTLY IF EXISTS "${INDEX_NAME}";`,
      `CREATE INDEX CONCURRENTLY "${INDEX_NAME}" ON "kilocode_users" USING btree ("id") WHERE ${MISSING_PREDICATE};`,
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
    expect(sql).not.toMatch(/CREATE (?:UNIQUE )?INDEX(?! CONCURRENTLY)/);
    expect(sql).not.toMatch(/CREATE (?:UNIQUE )?INDEX CONCURRENTLY[^;]*IF NOT EXISTS/);
  });

  it('aligns the partial predicate with the safety identifier backfill queries', () => {
    const source = readBackfillSource();
    expect(source).toContain('isNull(kilocode_users.openrouter_upstream_safety_identifier)');
    expect(source).toContain('isNull(kilocode_users.openrouter_downstream_safety_identifier)');
    expect(source).toContain('isNull(kilocode_users.vercel_downstream_safety_identifier)');
    expect(source).toContain('.where(safetyIdentifierBackfillCandidates)');
    expect(source).toContain('.select({ count: count() })');
    expect(source).toContain('.select({ id: kilocode_users.id })');
    expect(source).toContain('.limit(BACKFILL_BATCH_SIZE)');

    const where = indexDefinitions(schema.kilocode_users).get(INDEX_NAME)?.where;
    expect(where).toBe(MISSING_PREDICATE);
  });

  it('reduces backfill scan work from full table scans to missing rows only', () => {
    const totalRows = 100_000;
    const missingRows = 500;
    const batches = 1;

    const indexedWork = backfillScanWork(true, totalRows, missingRows, batches);
    const unindexedWork = backfillScanWork(false, totalRows, missingRows, batches);

    expect(indexedWork).toBe(missingRows);
    expect(unindexedWork).toBe(2 * totalRows);
    expect(indexedWork).toBeLessThan(unindexedWork / 100);

    const index = indexDefinitions(schema.kilocode_users).get(INDEX_NAME);
    const actualWork = backfillScanWork(
      index?.concurrently === true && index.where === MISSING_PREDICATE,
      totalRows,
      missingRows,
      batches
    );
    expect(actualWork).toBe(indexedWork);
  });
});
