/**
 * Guards the concurrent partial B-tree index on `user_data_exports`:
 * `IDX_user_data_exports_ready_pending_email` on `(completed_at, id)` where
 * `status = 'ready' AND email_status IN ('pending', 'sending')`.
 * The export notification sweep selects ready rows whose email is pending or
 * has an expired sending lease, ordered by `(completed_at, id) LIMIT 100`;
 * without this index it scans the full ready window and sorts. Like
 * `migration-journal.test.ts` this reads generated files and schema definitions
 * only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0544_user_data_exports_ready_pending_email_index';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const INDEX_NAME = 'IDX_user_data_exports_ready_pending_email';
const EXISTING_INDEX_NAMES = [
  'UQ_user_data_exports_single_active',
  'UQ_user_data_exports_single_active_org',
  'IDX_user_data_exports_user_created',
  'IDX_user_data_exports_org_created',
  'IDX_user_data_exports_lease_expiry',
  'IDX_user_data_exports_ready_expiry',
  'IDX_user_data_exports_failed_multipart',
  'IDX_user_data_exports_email_lease_expiry',
];

type WhereQuery = { sql: string; params: unknown[] };
type DeclaredIndex = {
  columns: string[];
  unique: boolean;
  concurrently: boolean | undefined;
  method: string | undefined;
  where: WhereQuery | null;
};

function indexDefinitions(table: PgTable): Map<string, DeclaredIndex> {
  const config = getTableConfig(table);
  const dialect = new PgDialect();
  const entries: [string, DeclaredIndex][] = [];
  for (const index of config.indexes) {
    const name = index.config.name;
    if (!name) continue;
    const where = index.config.where;
    const method = (index.config as { method?: string }).method;
    entries.push([
      name,
      {
        columns: index.config.columns.map(column => {
          const name = (column as { name?: unknown }).name;
          return typeof name === 'string' ? name : dialect.sqlToQuery(column as SQL).sql;
        }),
        unique: index.config.unique,
        concurrently: index.config.concurrently ?? false,
        method,
        where: where ? (dialect.sqlToQuery(where) as WhereQuery) : null,
      },
    ]);
  }
  return new Map(entries);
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

describe('user_data_exports ready pending email index migration', () => {
  it('declares the concurrent partial btree index on completed_at and id', () => {
    const indexes = indexDefinitions(schema.user_data_exports);
    const index = indexes.get(INDEX_NAME);
    expect(index).toBeDefined();
    if (!index) throw new Error('missing index declaration');
    expect(index.columns).toEqual(['completed_at', 'id']);
    expect(index.unique).toBe(false);
    expect(index.concurrently).toBe(true);
    expect(index.method).toBe('btree');
    expect(index.where?.sql).toBe(
      '"user_data_exports"."status" = \'ready\' AND "user_data_exports"."email_status" IN (\'pending\', \'sending\')'
    );
    expect(index.where?.params).toEqual([]);
  });

  it('keeps every existing index unchanged', () => {
    const indexes = indexDefinitions(schema.user_data_exports);
    expect([...indexes.keys()]).toEqual([...EXISTING_INDEX_NAMES, INDEX_NAME]);

    const previous = readSnapshot(543);
    const current = readSnapshot(544);
    for (const name of EXISTING_INDEX_NAMES) {
      expect(current.tables['public.user_data_exports']?.indexes[name]).toEqual(
        previous.tables['public.user_data_exports']?.indexes[name]
      );
    }
  });

  it('links the generated snapshot to the previous migration and records the index', () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; when: number; tag: string }[] };
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(544);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe('0543_web_session_signout_attempts_created_at_index');
    for (const earlier of journal.entries.slice(0, journal.entries.indexOf(entry))) {
      expect(entry.when).toBeGreaterThan(earlier.when);
    }

    const previousSnapshot = readSnapshot(previous.idx);
    const currentSnapshot = readSnapshot(entry.idx);
    expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
    expect(currentSnapshot.tables['public.user_data_exports']?.indexes[INDEX_NAME]).toEqual({
      name: INDEX_NAME,
      columns: [
        {
          expression: 'completed_at',
          isExpression: false,
          asc: true,
          nulls: 'last',
        },
        {
          expression: 'id',
          isExpression: false,
          asc: true,
          nulls: 'last',
        },
      ],
      isUnique: false,
      where:
        '"user_data_exports"."status" = \'ready\' AND "user_data_exports"."email_status" IN (\'pending\', \'sending\')',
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

  it('breaks out retry-safe concurrent index builds with no blocking DDL', () => {
    const sql = readMigrationSql();
    const tokens = sql.split('--> statement-breakpoint').map(token => token.trim());
    expect(tokens).toEqual([
      'COMMIT;',
      'SET statement_timeout = 0;',
      'SET lock_timeout = 0;',
      `DROP INDEX CONCURRENTLY IF EXISTS "${INDEX_NAME}";`,
      `CREATE INDEX CONCURRENTLY "${INDEX_NAME}" ON "user_data_exports" USING btree ("completed_at","id") WHERE "user_data_exports"."status" = 'ready' AND "user_data_exports"."email_status" IN ('pending', 'sending');`,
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
});
