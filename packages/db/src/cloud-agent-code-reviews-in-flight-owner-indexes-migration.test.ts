/**
 * Guards the concurrent partial in-flight owner indexes on
 * cloud_agent_code_reviews. Like `migration-journal.test.ts` this reads the
 * generated files, schema definitions, and dispatch sources only, so it runs
 * without a database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0500_cloud_agent_code_reviews_in_flight_owner_indexes';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const ORG_INDEX_NAME = 'idx_cloud_agent_code_reviews_org_in_flight';
const USER_INDEX_NAME = 'idx_cloud_agent_code_reviews_user_in_flight';

const ORG_WHERE =
  `"cloud_agent_code_reviews"."owned_by_organization_id" IS NOT NULL AND ` +
  `"cloud_agent_code_reviews"."status" IN ('pending', 'queued', 'running')`;
const USER_WHERE =
  `"cloud_agent_code_reviews"."owned_by_user_id" IS NOT NULL AND ` +
  `"cloud_agent_code_reviews"."status" IN ('pending', 'queued', 'running')`;

type WhereQuery = { sql: string; params: unknown[] };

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
          where: where ? (dialect.sqlToQuery(where) as WhereQuery) : null,
        },
      ];
    })
  );
}

function readMigrationSql(): string {
  return fs.readFileSync(path.join(__dirname, 'migrations', MIGRATION_FILE), 'utf-8');
}

function readDispatchConstantsSource(): string {
  return fs.readFileSync(
    path.join(__dirname, '../../../apps/web/src/lib/code-reviews/dispatch/dispatch-constants.ts'),
    'utf-8'
  );
}

function readDispatchSource(): string {
  return fs.readFileSync(
    path.join(
      __dirname,
      '../../../apps/web/src/lib/code-reviews/dispatch/dispatch-pending-reviews.ts'
    ),
    'utf-8'
  );
}

function statusesFromNonTerminalConstants(source: string): string[] {
  const match = source.match(
    /export const NON_TERMINAL_CODE_REVIEW_STATUSES = \[([\s\S]*?)\] as const;/
  );
  if (!match) throw new Error('NON_TERMINAL_CODE_REVIEW_STATUSES not found');
  const body = match[1] ?? '';
  const statuses: string[] = [];
  const literalPattern = /const ([A-Z_]+) = '([^']+)' as const;/g;
  const literals = new Map<string, string>();
  for (const literal of source.matchAll(literalPattern)) {
    if (literal[1] && literal[2]) literals.set(literal[1], literal[2]);
  }
  for (const name of body.match(/[A-Z_]+/g) ?? []) {
    const status = literals.get(name);
    if (status) statuses.push(status);
  }
  return statuses;
}

function statusesFromWhereSql(whereSql: string): string[] {
  const match = whereSql.match(/IN \(([^)]*)\)/);
  if (!match) return [];
  return [...(match[1] ?? '').matchAll(/'([^']+)'/g)].map(item => item[1] ?? '').filter(Boolean);
}

/**
 * Deterministic model of the owner-scoped in-flight dispatch queries.
 * A matching partial composite index scans only the owner's in-flight rows in
 * status/created_at order. Without it, PostgreSQL scans every historical row
 * for that owner (via the owner index) or every owner's in-flight row that
 * shares a status (via the global status index), filtering and sorting in
 * memory.
 */
function dispatchScanWork(
  indexesReady: boolean,
  ownerInFlightRows: number,
  ownerTerminalRows: number,
  otherOwnersInFlightRows: number,
  limit: number
): number {
  const candidates = Math.min(ownerInFlightRows, limit);
  if (indexesReady) return candidates;
  const ownerIndexRows = ownerInFlightRows + ownerTerminalRows;
  const globalStatusRows = ownerInFlightRows + otherOwnersInFlightRows;
  const scanned = ownerTerminalRows > 0 ? ownerIndexRows : globalStatusRows;
  return scanned + candidates + Math.ceil(scanned * 2);
}

describe('cloud_agent_code_reviews in-flight owner indexes', () => {
  it('declares the partial in-flight owner indexes as concurrent in the schema', () => {
    const indexes = indexDefinitions(schema.cloud_agent_code_reviews);

    expect(indexes.get(ORG_INDEX_NAME)).toEqual({
      columns: ['owned_by_organization_id', 'status', 'created_at'],
      unique: false,
      concurrently: true,
      where: { sql: ORG_WHERE, params: [] },
    });
    expect(indexes.get(USER_INDEX_NAME)).toEqual({
      columns: ['owned_by_user_id', 'status', 'created_at'],
      unique: false,
      concurrently: true,
      where: { sql: USER_WHERE, params: [] },
    });
  });

  it('keeps existing columns, checks, unique indexes, and non-unique indexes unchanged', () => {
    const config = getTableConfig(schema.cloud_agent_code_reviews);
    const columnNames = config.columns.map(column => column.name);
    expect(columnNames).toEqual(
      expect.arrayContaining([
        'owned_by_organization_id',
        'owned_by_user_id',
        'status',
        'created_at',
        'updated_at',
      ])
    );

    const ownerCheck = config.checks.find(
      check => check.name === 'cloud_agent_code_reviews_owner_check'
    );
    expect(ownerCheck).toBeDefined();

    const indexes = indexDefinitions(schema.cloud_agent_code_reviews);
    expect(indexes.get('idx_cloud_agent_code_reviews_owned_by_org_id')).toEqual({
      columns: ['owned_by_organization_id'],
      unique: false,
      concurrently: undefined,
      where: null,
    });
    expect(indexes.get('idx_cloud_agent_code_reviews_owned_by_user_id')).toEqual({
      columns: ['owned_by_user_id'],
      unique: false,
      concurrently: undefined,
      where: null,
    });
    expect(indexes.get('idx_cloud_agent_code_reviews_status')).toEqual({
      columns: ['status'],
      unique: false,
      concurrently: undefined,
      where: null,
    });
    expect(indexes.get('UQ_cloud_agent_code_reviews_user_manual_operation_key')?.unique).toBe(true);
    expect(indexes.get('UQ_cloud_agent_code_reviews_org_manual_operation_key')?.unique).toBe(true);
  });

  it('links the generated snapshot to the previous migration and records both indexes', () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; when: number; tag: string }[] };
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(entry.idx).toBe(500);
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
      fs.readFileSync(
        path.join(migrationsDir, 'meta', `${entry.idx.toString().padStart(4, '0')}_snapshot.json`),
        'utf-8'
      )
    ) as {
      prevId: string;
      tables: Record<
        string,
        {
          indexes: Record<
            string,
            {
              columns: { expression: string }[];
              isUnique: boolean;
              where?: string;
              concurrently: boolean;
            }
          >;
        }
      >;
    };
    expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
    const table = currentSnapshot.tables['public.cloud_agent_code_reviews'];
    if (!table) throw new Error('missing cloud_agent_code_reviews snapshot');
    expect(table.indexes[ORG_INDEX_NAME]).toMatchObject({
      columns: [
        { expression: 'owned_by_organization_id' },
        { expression: 'status' },
        { expression: 'created_at' },
      ],
      isUnique: false,
      where: ORG_WHERE,
      concurrently: true,
    });
    expect(table.indexes[USER_INDEX_NAME]).toMatchObject({
      columns: [
        { expression: 'owned_by_user_id' },
        { expression: 'status' },
        { expression: 'created_at' },
      ],
      isUnique: false,
      where: USER_WHERE,
      concurrently: true,
    });
    expect(Object.keys(table.indexes)).toEqual(
      expect.arrayContaining([
        'idx_cloud_agent_code_reviews_owned_by_org_id',
        'idx_cloud_agent_code_reviews_owned_by_user_id',
        'idx_cloud_agent_code_reviews_status',
        ORG_INDEX_NAME,
        USER_INDEX_NAME,
      ])
    );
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
      `DROP INDEX CONCURRENTLY IF EXISTS "${ORG_INDEX_NAME}";`,
      `CREATE INDEX CONCURRENTLY "${ORG_INDEX_NAME}" ON "cloud_agent_code_reviews" USING btree ("owned_by_organization_id","status","created_at") WHERE ${ORG_WHERE};`,
      `DROP INDEX CONCURRENTLY IF EXISTS "${USER_INDEX_NAME}";`,
      `CREATE INDEX CONCURRENTLY "${USER_INDEX_NAME}" ON "cloud_agent_code_reviews" USING btree ("owned_by_user_id","status","created_at") WHERE ${USER_WHERE};`,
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

  it('aligns the partial predicates with dispatch non-terminal statuses and query shape', () => {
    const constantsSource = readDispatchConstantsSource();
    const statuses = statusesFromNonTerminalConstants(constantsSource);
    expect(statuses).toEqual(['pending', 'queued', 'running']);

    const indexes = indexDefinitions(schema.cloud_agent_code_reviews);
    for (const indexName of [ORG_INDEX_NAME, USER_INDEX_NAME]) {
      const index = indexes.get(indexName);
      const whereSql = index?.where?.sql ?? '';
      expect(statusesFromWhereSql(whereSql)).toEqual(statuses);
      expect(whereSql).not.toContain('updated_at');
      expect(index?.columns).not.toContain('updated_at');
    }

    expect(constantsSource).toContain('activeCodeReviewWorkCondition');
    expect(constantsSource).toContain('reconsiderableCodeReviewWorkCondition');
    expect(constantsSource).toContain('cloud_agent_code_reviews.created_at');

    const dispatchSource = readDispatchSource();
    expect(dispatchSource).toContain('ownerReviewCondition(owner)');
    expect(dispatchSource).toContain('pg_advisory_xact_lock');
    expect(dispatchSource).toContain('activeCodeReviewWorkCondition');
    expect(dispatchSource).toContain('reconsiderableCodeReviewWorkCondition');
    expect(dispatchSource).toContain('cloud_agent_code_reviews.created_at');
    expect(dispatchSource).toContain(".for('update')");
  });

  it('reduces structural scan work for owner-scoped dispatch', () => {
    const indexes = indexDefinitions(schema.cloud_agent_code_reviews);
    const orgIndex = indexes.get(ORG_INDEX_NAME);
    const userIndex = indexes.get(USER_INDEX_NAME);

    const orgIndexed =
      orgIndex?.concurrently === true &&
      orgIndex.unique === false &&
      orgIndex.columns.join(',') === 'owned_by_organization_id,status,created_at' &&
      orgIndex.where?.sql === ORG_WHERE;
    const userIndexed =
      userIndex?.concurrently === true &&
      userIndex.unique === false &&
      userIndex.columns.join(',') === 'owned_by_user_id,status,created_at' &&
      userIndex.where?.sql === USER_WHERE;
    const indexesReady = orgIndexed && userIndexed;

    const ownerInFlightRows = 500;
    const ownerTerminalRows = 50_000;
    const otherOwnersInFlightRows = 20_000;
    const limit = 20;

    const indexedWork = dispatchScanWork(
      true,
      ownerInFlightRows,
      ownerTerminalRows,
      otherOwnersInFlightRows,
      limit
    );
    const unindexedWork = dispatchScanWork(
      false,
      ownerInFlightRows,
      ownerTerminalRows,
      otherOwnersInFlightRows,
      limit
    );
    expect(indexesReady).toBe(true);
    expect(indexedWork).toBe(limit);
    expect(indexedWork).toBeLessThan(unindexedWork / 100);

    const actualWork = dispatchScanWork(
      indexesReady,
      ownerInFlightRows,
      ownerTerminalRows,
      otherOwnersInFlightRows,
      limit
    );
    expect(actualWork).toBe(limit);
    expect(actualWork).toBeLessThan(unindexedWork / 100);
  });
});
