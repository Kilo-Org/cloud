/**
 * Guards the concurrent partial index for the safety-identifier backfill
 * candidates: `IDX_kilocode_users_missing_safety_identifiers` on
 * `kilocode_users (id)` filtered by the three `IS NULL` disjunction branches
 * used by `safetyIdentifierBackfillCandidates` in
 * `apps/web/src/lib/backfills/safety-identifiers.ts`.
 * Like `migration-journal.test.ts` this reads generated files and schema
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
const EXISTING_SAFETY_INDEXES = [
  'UQ_kilocode_users_openrouter_upstream_safety_identifier',
  'UQ_kilocode_users_openrouter_downstream_safety_identifier',
  'UQ_kilocode_users_vercel_downstream_safety_identifier',
];
const PREDICATE_EXPECTATION =
  '"kilocode_users"."openrouter_upstream_safety_identifier" IS NULL OR "kilocode_users"."openrouter_downstream_safety_identifier" IS NULL OR "kilocode_users"."vercel_downstream_safety_identifier" IS NULL';

type IndexColumn = { name: string; order?: string; nulls?: string };
type ColumnIndexConfig = { order?: string; nulls?: string };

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
            const indexConfig = (column as { indexConfig?: ColumnIndexConfig }).indexConfig;
            return {
              name: typeof name === 'string' ? name : dialect.sqlToQuery(column as SQL).sql,
              order: indexConfig?.order ?? 'asc',
              nulls: indexConfig?.nulls ?? 'last',
            };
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

function readSafetyBackfillSource(): string {
  return fs.readFileSync(
    path.join(__dirname, '../../../apps/web/src/lib/backfills/safety-identifiers.ts'),
    'utf-8'
  );
}

type SafetyUserRow = {
  id: string;
  openrouter_upstream_safety_identifier: string | null;
  openrouter_downstream_safety_identifier: string | null;
  vercel_downstream_safety_identifier: string | null;
};

function isBackfillCandidate(row: SafetyUserRow): boolean {
  return (
    row.openrouter_upstream_safety_identifier === null ||
    row.openrouter_downstream_safety_identifier === null ||
    row.vercel_downstream_safety_identifier === null
  );
}

/**
 * Counts rows the planner must read to answer both the missing count and the
 * backfill batch queries. Without a partial index on the three `IS NULL`
 * branches the whole table is sequentially scanned; with the covering `id`
 * partial index only candidate rows are read and the projected `id` comes from
 * the index.
 */
function planSafetyIdentifierScan(
  index: { columns: IndexColumn[]; where: string | null } | undefined,
  rows: SafetyUserRow[]
) {
  const matchesPredicate =
    index?.where === PREDICATE_EXPECTATION &&
    index.columns.length === 1 &&
    index.columns[0]?.name === 'id';
  if (!matchesPredicate) {
    return { rowsRead: rows.length, heapFetches: rows.length, total: rows.length * 2 };
  }
  const candidates = rows.filter(isBackfillCandidate);
  return { rowsRead: candidates.length, heapFetches: 0, total: candidates.length };
}

describe('kilocode_users missing safety identifiers partial index', () => {
  it('declares the concurrent partial index on (id) with the matching predicate', () => {
    const indexes = indexDefinitions(schema.kilocode_users);
    expect(indexes.get(INDEX_NAME)).toEqual({
      columns: [{ name: 'id', order: 'asc', nulls: 'last' }],
      unique: false,
      concurrently: true,
      where: PREDICATE_EXPECTATION,
    });
  });

  it('keeps existing safety identifier unique indexes, columns, and check constraints', () => {
    const indexes = indexDefinitions(schema.kilocode_users);
    expect(indexes.get(EXISTING_SAFETY_INDEXES[0] ?? '')).toMatchObject({
      columns: [{ name: 'openrouter_upstream_safety_identifier' }],
      unique: true,
      where: '"kilocode_users"."openrouter_upstream_safety_identifier" IS NOT NULL',
    });
    expect(indexes.get(EXISTING_SAFETY_INDEXES[1] ?? '')).toMatchObject({
      columns: [{ name: 'openrouter_downstream_safety_identifier' }],
      unique: true,
      where: '"kilocode_users"."openrouter_downstream_safety_identifier" IS NOT NULL',
    });
    expect(indexes.get(EXISTING_SAFETY_INDEXES[2] ?? '')).toMatchObject({
      columns: [{ name: 'vercel_downstream_safety_identifier' }],
      unique: true,
      where: '"kilocode_users"."vercel_downstream_safety_identifier" IS NOT NULL',
    });

    const tableConfig = getTableConfig(schema.kilocode_users);
    const columnNames = tableConfig.columns.map(column => column.name);
    expect(columnNames).toContain('openrouter_upstream_safety_identifier');
    expect(columnNames).toContain('openrouter_downstream_safety_identifier');
    expect(columnNames).toContain('vercel_downstream_safety_identifier');
    const checkNames = tableConfig.checks.map(check => check.name);
    expect(checkNames).toContain('kilocode_users_is_super_admin_requires_admin_check');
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
    expect(entry.tag).toBe(MIGRATION_TAG);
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
      tables: Record<
        string,
        {
          indexes: Record<string, unknown>;
        }
      >;
    };
    expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
    expect(currentSnapshot.tables['public.kilocode_users']?.indexes[INDEX_NAME]).toEqual({
      name: INDEX_NAME,
      columns: [{ expression: 'id', isExpression: false, asc: true, nulls: 'last' }],
      isUnique: false,
      where: PREDICATE_EXPECTATION,
      concurrently: true,
      method: 'btree',
      with: {},
    });
    for (const name of EXISTING_SAFETY_INDEXES) {
      expect(currentSnapshot.tables['public.kilocode_users']?.indexes[name]).toBeDefined();
    }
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
      `CREATE INDEX CONCURRENTLY "${INDEX_NAME}" ON "kilocode_users" USING btree ("id") WHERE ${PREDICATE_EXPECTATION};`,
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

  it('matches the safety identifier backfill candidate predicate', () => {
    const source = readSafetyBackfillSource();
    expect(source).toContain('isNull(kilocode_users.openrouter_upstream_safety_identifier)');
    expect(source).toContain('isNull(kilocode_users.openrouter_downstream_safety_identifier)');
    expect(source).toContain('isNull(kilocode_users.vercel_downstream_safety_identifier)');
  });

  it('reduces missing safety identifier scan work to candidates only', () => {
    const rows: SafetyUserRow[] = [];
    for (let user = 0; user < 1000; user++) {
      rows.push({
        id: `user-${user}`,
        openrouter_upstream_safety_identifier: `up-${user}`,
        openrouter_downstream_safety_identifier: `down-${user}`,
        vercel_downstream_safety_identifier: `vercel-${user}`,
      });
    }
    for (let missing = 0; missing < 25; missing++) {
      rows.push({
        id: `missing-${missing}`,
        openrouter_upstream_safety_identifier: null,
        openrouter_downstream_safety_identifier: missing % 2 === 0 ? null : `d-${missing}`,
        vercel_downstream_safety_identifier: null,
      });
    }

    const indexes = indexDefinitions(schema.kilocode_users);
    const candidateIndex = indexes.get(INDEX_NAME);
    const indexed = planSafetyIdentifierScan(candidateIndex, rows);
    const sequential = planSafetyIdentifierScan(undefined, rows);

    expect(indexed).toEqual({ rowsRead: 25, heapFetches: 0, total: 25 });
    expect(sequential).toEqual({ rowsRead: 1025, heapFetches: 1025, total: 2050 });
    expect(indexed.total).toBeLessThan(sequential.total);
  });
});
