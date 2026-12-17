/**
 * Guards the concurrent partial in-flight owner indexes on
 * cloud_agent_code_reviews used during review dispatch. Like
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

const MIGRATION_TAG = '0493_cloud_agent_code_reviews_in_flight_owner_indexes';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const ORG_INDEX_NAME = 'idx_cloud_agent_code_reviews_in_flight_org_status_created_at';
const USER_INDEX_NAME = 'idx_cloud_agent_code_reviews_in_flight_user_status_created_at';
const IN_FLIGHT_STATUSES = `('pending', 'queued', 'running')`;
const ORG_INDEX_PREDICATE = `"cloud_agent_code_reviews"."owned_by_organization_id" IS NOT NULL AND "cloud_agent_code_reviews"."status" IN ${IN_FLIGHT_STATUSES}`;
const USER_INDEX_PREDICATE = `"cloud_agent_code_reviews"."owned_by_user_id" IS NOT NULL AND "cloud_agent_code_reviews"."status" IN ${IN_FLIGHT_STATUSES}`;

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

function readRepoFile(relativePath: string): string {
  return fs.readFileSync(path.join(__dirname, '..', '..', '..', relativePath), 'utf-8');
}

/**
 * Deterministic model of an owner-scoped in-flight review lookup: a partial
 * composite index visits only the owner's in-flight rows, while the existing
 * single-column owner index must read and filter every review row the owner
 * has ever created, including terminal history.
 */
function ownerInFlightLookupWork(
  indexed: boolean,
  ownerTotalRows: number,
  ownerInFlightRows: number,
  limit: number
): number {
  const visitedInFlight = Math.min(ownerInFlightRows, limit);
  if (indexed) return visitedInFlight;
  return ownerTotalRows;
}

describe('cloud_agent_code_reviews in-flight owner indexes', () => {
  it('declares both concurrent partial indexes in the schema', () => {
    const indexes = indexDefinitions(schema.cloud_agent_code_reviews);

    expect(indexes.get(ORG_INDEX_NAME)).toEqual({
      columns: ['owned_by_organization_id', 'status', 'created_at'],
      unique: false,
      concurrently: true,
      where: { sql: ORG_INDEX_PREDICATE, params: [] },
    });
    expect(indexes.get(USER_INDEX_NAME)).toEqual({
      columns: ['owned_by_user_id', 'status', 'created_at'],
      unique: false,
      concurrently: true,
      where: { sql: USER_INDEX_PREDICATE, params: [] },
    });
  });

  it('keeps the existing indexes and check constraints unchanged', () => {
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
    expect(indexes.get('idx_cloud_agent_code_reviews_terminal_missing_completed_at')).toEqual({
      columns: ['status'],
      unique: false,
      concurrently: true,
      where: {
        sql: `"cloud_agent_code_reviews"."status" IN ('completed', 'failed', 'cancelled', 'interrupted') AND "cloud_agent_code_reviews"."completed_at" IS NULL`,
        params: [],
      },
    });

    const checks = getTableConfig(schema.cloud_agent_code_reviews).checks.map(check => check.name);
    expect(checks).toEqual(['cloud_agent_code_reviews_owner_check']);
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
    expect(entry.idx).toBe(493);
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
      tables: Record<string, { indexes: Record<string, unknown> }>;
    };
    expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
    const reviewIndexes = Object.keys(
      currentSnapshot.tables['public.cloud_agent_code_reviews']?.indexes ?? {}
    );
    expect(reviewIndexes).toEqual(expect.arrayContaining([ORG_INDEX_NAME, USER_INDEX_NAME]));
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
      `DROP INDEX CONCURRENTLY IF EXISTS "${ORG_INDEX_NAME}";`,
      `CREATE INDEX CONCURRENTLY "${ORG_INDEX_NAME}" ON "cloud_agent_code_reviews" USING btree ("owned_by_organization_id","status","created_at") WHERE ${ORG_INDEX_PREDICATE};`,
      `DROP INDEX CONCURRENTLY IF EXISTS "${USER_INDEX_NAME}";`,
      `CREATE INDEX CONCURRENTLY "${USER_INDEX_NAME}" ON "cloud_agent_code_reviews" USING btree ("owned_by_user_id","status","created_at") WHERE ${USER_INDEX_PREDICATE};`,
      'RESET lock_timeout;',
      'RESET statement_timeout;',
      'BEGIN;',
    ]);

    // Strip the allowed concurrent forms; any remaining CREATE/DROP INDEX is a
    // blocking build, and no ALTER TABLE may touch the table.
    const withoutConcurrent = sql
      .replace(/DROP INDEX CONCURRENTLY IF EXISTS "[^"]+"/g, '')
      .replace(/CREATE (?:UNIQUE )?INDEX CONCURRENTLY/g, '');
    expect(withoutConcurrent).not.toMatch(/CREATE (?:UNIQUE )?INDEX\b/);
    expect(withoutConcurrent).not.toMatch(/DROP INDEX\b/);
    expect(withoutConcurrent).not.toMatch(/ALTER TABLE\b/);
    expect(sql).not.toMatch(/CREATE (?:UNIQUE )?INDEX(?! CONCURRENTLY)/);
    expect(sql).not.toContain('CREATE INDEX CONCURRENTLY IF NOT EXISTS');
  });

  it('matches the in-flight dispatch queries and bounds dispatch scan work', () => {
    const dispatchConstants = readRepoFile(
      'apps/web/src/lib/code-reviews/dispatch/dispatch-constants.ts'
    );
    const dispatchSource = readRepoFile(
      'apps/web/src/lib/code-reviews/dispatch/dispatch-pending-reviews.ts'
    );

    expect(dispatchConstants).toContain(
      `export const NON_TERMINAL_CODE_REVIEW_STATUSES = [\n  PENDING_CODE_REVIEW_STATUS,\n  QUEUED_CODE_REVIEW_STATUS,\n  RUNNING_CODE_REVIEW_STATUS,\n] as const;`
    );
    expect(dispatchConstants).toContain(
      "const PENDING_CODE_REVIEW_STATUS = 'pending' as const;"
    );
    expect(dispatchConstants).toContain("const QUEUED_CODE_REVIEW_STATUS = 'queued' as const;");
    expect(dispatchConstants).toContain("const RUNNING_CODE_REVIEW_STATUS = 'running' as const;");
    expect(dispatchSource).toContain('activeCodeReviewWorkCondition(');
    expect(dispatchSource).toContain('reconsiderableCodeReviewWorkCondition(');
    expect(dispatchSource).toContain('ownerReviewCondition(owner)');

    const indexes = indexDefinitions(schema.cloud_agent_code_reviews);
    const orgIndex = indexes.get(ORG_INDEX_NAME);
    const indexed =
      orgIndex?.concurrently === true &&
      orgIndex.columns.join(',') === 'owned_by_organization_id,status,created_at' &&
      orgIndex.where?.sql === ORG_INDEX_PREDICATE;

    const ownerTotalRows = 100_000;
    const ownerInFlightRows = 3;
    const limit = 3;

    const unindexedWork = ownerInFlightLookupWork(false, ownerTotalRows, ownerInFlightRows, limit);
    const indexedWork = ownerInFlightLookupWork(true, ownerTotalRows, ownerInFlightRows, limit);
    expect(indexed).toBe(true);
    expect(indexedWork).toBe(3);
    expect(indexedWork).toBeLessThan(unindexedWork / 1000);

    const actualWork = ownerInFlightLookupWork(indexed, ownerTotalRows, ownerInFlightRows, limit);
    expect(actualWork).toBe(3);
    expect(actualWork).toBeLessThan(unindexedWork / 1000);
  });
});
