/**
 * Guards the concurrent partial owner + created_at indexes added to
 * `cloud_agent_code_reviews` for owner-scoped analytics and listings. Like
 * `migration-journal.test.ts` this reads generated files, schema definitions,
 * and pure row-scan simulations only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0568_cloud_agent_code_reviews_owner_created_at_indexes';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const ORG_INDEX_NAME = 'idx_cloud_agent_code_reviews_org_created_at';
const USER_INDEX_NAME = 'idx_cloud_agent_code_reviews_user_created_at';
const ORG_WHERE = '"cloud_agent_code_reviews"."owned_by_organization_id" IS NOT NULL';
const USER_WHERE = '"cloud_agent_code_reviews"."owned_by_user_id" IS NOT NULL';

type IndexColumn = { name: string; order: string; nulls: string };
type DeclaredIndex = {
  columns: IndexColumn[];
  unique: boolean;
  concurrently: boolean | undefined;
  where: { sql: string; params: unknown[] } | null;
};
type ComparableValue = string | number | null;

function indexDefinitions(): Map<string, DeclaredIndex> {
  const config = getTableConfig(schema.cloud_agent_code_reviews);
  const dialect = new PgDialect();
  const entries: [string, DeclaredIndex][] = [];
  for (const index of config.indexes) {
    const name = index.config.name;
    if (!name) throw new Error('index is missing a name');
    const where = index.config.where;
    entries.push([
      name,
      {
        columns: index.config.columns.map(column => {
          const columnName = (column as { name?: unknown }).name;
          const indexConfig = (column as { indexConfig?: { order?: string; nulls?: string } })
            .indexConfig;
          return {
            name:
              typeof columnName === 'string' ? columnName : dialect.sqlToQuery(column as SQL).sql,
            order: indexConfig?.order ?? 'asc',
            nulls: indexConfig?.nulls ?? 'last',
          };
        }),
        unique: index.config.unique,
        concurrently: index.config.concurrently,
        where: where ? dialect.sqlToQuery(where) : null,
      },
    ]);
  }
  return new Map(entries);
}

function readMigrationSql(): string {
  return fs.readFileSync(path.join(__dirname, 'migrations', MIGRATION_FILE), 'utf-8');
}

function readJournal() {
  return JSON.parse(
    fs.readFileSync(path.join(__dirname, 'migrations', 'meta', '_journal.json'), 'utf-8')
  ) as { entries: { idx: number; when: number; tag: string }[] };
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

const asc = (name: string): IndexColumn => ({ name, order: 'asc', nulls: 'last' });
const descNullsFirst = (name: string): IndexColumn => ({ name, order: 'desc', nulls: 'first' });

function buildIndex<T>(
  rows: readonly T[],
  index: DeclaredIndex,
  valueOf: (row: T, column: string) => ComparableValue,
  matchesPartialPredicate: (row: T) => boolean
): T[] {
  return rows.filter(matchesPartialPredicate).sort((left, right) => {
    for (const column of index.columns) {
      const leftValue = valueOf(left, column.name);
      const rightValue = valueOf(right, column.name);
      if (leftValue === rightValue) continue;
      if (leftValue === null) return column.nulls === 'first' ? -1 : 1;
      if (rightValue === null) return column.nulls === 'first' ? 1 : -1;
      const comparison = leftValue < rightValue ? -1 : 1;
      return column.order === 'desc' ? -comparison : comparison;
    }
    return 0;
  });
}

function lowerBound<T>(entries: readonly T[], isBeforeProbe: (entry: T) => boolean): number {
  let low = 0;
  let high = entries.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    const entry = entries[middle];
    if (entry !== undefined && isBeforeProbe(entry)) {
      low = middle + 1;
    } else {
      high = middle;
    }
  }
  return low;
}

describe('cloud_agent_code_reviews owner created_at indexes', () => {
  it('declares concurrent partial composite owner indexes in the schema', () => {
    const indexes = indexDefinitions();

    expect(indexes.get(ORG_INDEX_NAME)).toEqual({
      columns: [asc('owned_by_organization_id'), descNullsFirst('created_at')],
      unique: false,
      concurrently: true,
      where: { sql: ORG_WHERE, params: [] },
    });
    expect(indexes.get(USER_INDEX_NAME)).toEqual({
      columns: [asc('owned_by_user_id'), descNullsFirst('created_at')],
      unique: false,
      concurrently: true,
      where: { sql: USER_WHERE, params: [] },
    });
  });

  it('keeps the existing cloud_agent_code_reviews indexes unchanged', () => {
    const indexes = indexDefinitions();

    expect([...indexes.keys()]).toEqual([
      'UQ_code_reviews_webhook_integration_repo_pr_sha_identity',
      'UQ_code_reviews_active_publisher_instance',
      'UQ_cloud_agent_code_reviews_user_manual_operation_key',
      'UQ_cloud_agent_code_reviews_org_manual_operation_key',
      'idx_cloud_agent_code_reviews_owned_by_org_id',
      'idx_cloud_agent_code_reviews_owned_by_user_id',
      'idx_cloud_agent_code_reviews_org_in_flight',
      'idx_cloud_agent_code_reviews_user_in_flight',
      ORG_INDEX_NAME,
      USER_INDEX_NAME,
      'idx_cloud_agent_code_reviews_org_platform_status',
      'idx_cloud_agent_code_reviews_session_id',
      'idx_cloud_agent_code_reviews_cli_session_id',
      'idx_cloud_agent_code_reviews_status',
      'idx_cloud_agent_code_reviews_repo',
      'idx_cloud_agent_code_reviews_pr_number',
      'idx_cloud_agent_code_reviews_created_at',
      'idx_cloud_agent_code_reviews_pr_author_github_id',
      'idx_cloud_agent_code_reviews_completed_at',
      'idx_cloud_agent_code_reviews_started_at',
      'idx_cloud_agent_code_reviews_started_at_effective',
      'idx_cloud_agent_code_reviews_non_terminal_activity_at',
      'idx_cloud_agent_code_reviews_terminal_missing_completed_at',
    ]);

    expect(indexes.get('idx_cloud_agent_code_reviews_owned_by_org_id')).toEqual({
      columns: [asc('owned_by_organization_id')],
      unique: false,
      concurrently: undefined,
      where: null,
    });
    expect(indexes.get('idx_cloud_agent_code_reviews_owned_by_user_id')).toEqual({
      columns: [asc('owned_by_user_id')],
      unique: false,
      concurrently: undefined,
      where: null,
    });
    expect(indexes.get('idx_cloud_agent_code_reviews_created_at')).toEqual({
      columns: [asc('created_at')],
      unique: false,
      concurrently: undefined,
      where: null,
    });
    expect(indexes.get('idx_cloud_agent_code_reviews_org_in_flight')).toEqual({
      columns: [asc('owned_by_organization_id'), asc('status'), asc('created_at')],
      unique: false,
      concurrently: true,
      where: {
        sql: `"cloud_agent_code_reviews"."owned_by_organization_id" IS NOT NULL AND "cloud_agent_code_reviews"."status" IN ('pending', 'queued', 'running')`,
        params: [],
      },
    });
    expect(indexes.get('idx_cloud_agent_code_reviews_user_in_flight')).toEqual({
      columns: [asc('owned_by_user_id'), asc('status'), asc('created_at')],
      unique: false,
      concurrently: true,
      where: {
        sql: `"cloud_agent_code_reviews"."owned_by_user_id" IS NOT NULL AND "cloud_agent_code_reviews"."status" IN ('pending', 'queued', 'running')`,
        params: [],
      },
    });
    expect(indexes.get('idx_cloud_agent_code_reviews_org_platform_status')).toEqual({
      columns: [asc('owned_by_organization_id'), asc('platform'), asc('status')],
      unique: false,
      concurrently: true,
      where: {
        sql: `"cloud_agent_code_reviews"."owned_by_organization_id" IS NOT NULL`,
        params: [],
      },
    });
  });

  it('links the generated snapshot and journal entry to the prevId chain', () => {
    const journal = readJournal();
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry?.idx).toBe(568);
    for (const prior of journal.entries.slice(0, entry?.idx ?? 0)) {
      expect(entry?.when).toBeGreaterThan(prior.when);
    }

    const previousSnapshot = readSnapshot(567);
    const snapshot = readSnapshot(568);
    expect(snapshot.prevId).toBe(previousSnapshot.id);

    const indexes = snapshot.tables['public.cloud_agent_code_reviews']?.indexes;
    expect(indexes?.[ORG_INDEX_NAME]).toEqual({
      name: ORG_INDEX_NAME,
      columns: [
        { expression: 'owned_by_organization_id', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'created_at', isExpression: false, asc: false, nulls: 'first' },
      ],
      isUnique: false,
      where: ORG_WHERE,
      concurrently: true,
      method: 'btree',
      with: {},
    });
    expect(indexes?.[USER_INDEX_NAME]).toEqual({
      name: USER_INDEX_NAME,
      columns: [
        { expression: 'owned_by_user_id', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'created_at', isExpression: false, asc: false, nulls: 'first' },
      ],
      isUnique: false,
      where: USER_WHERE,
      concurrently: true,
      method: 'btree',
      with: {},
    });
  });

  it('has no pending schema diff against the latest migration snapshot', async () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = readJournal();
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
      `CREATE INDEX CONCURRENTLY "${ORG_INDEX_NAME}" ON "cloud_agent_code_reviews" USING btree ("owned_by_organization_id","created_at" DESC NULLS FIRST) WHERE "cloud_agent_code_reviews"."owned_by_organization_id" IS NOT NULL;`,
      `DROP INDEX CONCURRENTLY IF EXISTS "${USER_INDEX_NAME}";`,
      `CREATE INDEX CONCURRENTLY "${USER_INDEX_NAME}" ON "cloud_agent_code_reviews" USING btree ("owned_by_user_id","created_at" DESC NULLS FIRST) WHERE "cloud_agent_code_reviews"."owned_by_user_id" IS NOT NULL;`,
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
    expect(sql).not.toMatch(/CREATE (?:UNIQUE )?INDEX CONCURRENTLY IF NOT EXISTS/);
  });

  it('serves owner-scoped created_at windows with ordered scans and early LIMIT stop', () => {
    const indexes = indexDefinitions();
    const orgIndex = indexes.get(ORG_INDEX_NAME);
    const userIndex = indexes.get(USER_INDEX_NAME);
    if (!orgIndex || !userIndex) throw new Error('missing owner created_at index');

    type Row = {
      id: number;
      owned_by_organization_id: string | null;
      owned_by_user_id: string | null;
      created_at: number;
    };

    const start = 10_000;
    const end = 20_000;
    const targetOrg = 'org-target';
    const targetUser = 'user-target';
    const rows: Row[] = [
      // Target organization rows: two in the window, one before it, one at the
      // exclusive upper bound, and a third in-window row after the LIMIT stop.
      {
        id: 0,
        owned_by_organization_id: targetOrg,
        owned_by_user_id: null,
        created_at: start + 100,
      },
      {
        id: 1,
        owned_by_organization_id: targetOrg,
        owned_by_user_id: null,
        created_at: start + 50,
      },
      {
        id: 2,
        owned_by_organization_id: targetOrg,
        owned_by_user_id: null,
        created_at: start - 50,
      },
      {
        id: 3,
        owned_by_organization_id: targetOrg,
        owned_by_user_id: null,
        created_at: end,
      },
      {
        id: 4,
        owned_by_organization_id: targetOrg,
        owned_by_user_id: null,
        created_at: start + 10,
      },
      // Target user rows on the other owner branch.
      {
        id: 10,
        owned_by_organization_id: null,
        owned_by_user_id: targetUser,
        created_at: start + 90,
      },
      {
        id: 11,
        owned_by_organization_id: null,
        owned_by_user_id: targetUser,
        created_at: start + 40,
      },
      {
        id: 12,
        owned_by_organization_id: null,
        owned_by_user_id: targetUser,
        created_at: start - 20,
      },
      {
        id: 13,
        owned_by_organization_id: null,
        owned_by_user_id: targetUser,
        created_at: end,
      },
      {
        id: 14,
        owned_by_organization_id: null,
        owned_by_user_id: targetUser,
        created_at: start + 5,
      },
    ];
    // Unrelated rows on both owner branches make the full scan expensive while
    // each partial index excludes the other branch's NULL owner column.
    for (let i = 0; i < 1_500; i++) {
      rows.push({
        id: 100 + i,
        owned_by_organization_id: `org-${i % 25}`,
        owned_by_user_id: null,
        created_at: start + (i % 1_000),
      });
      rows.push({
        id: 1_700 + i,
        owned_by_organization_id: null,
        owned_by_user_id: `user-${i % 25}`,
        created_at: start + (i % 1_000),
      });
    }

    const valueOf = (row: Row, column: string): ComparableValue => {
      if (column === 'owned_by_organization_id') return row.owned_by_organization_id;
      if (column === 'owned_by_user_id') return row.owned_by_user_id;
      if (column === 'created_at') return row.created_at;
      throw new Error(`Unsupported index column: ${column}`);
    };

    const simulate = (branch: 'org' | 'user') => {
      const index = branch === 'org' ? orgIndex : userIndex;
      const ownerColumn = branch === 'org' ? 'owned_by_organization_id' : 'owned_by_user_id';
      const targetOwner = branch === 'org' ? targetOrg : targetUser;
      const matchesPartial = (row: Row) => row[ownerColumn] !== null;
      const inWindow = (row: Row) =>
        row[ownerColumn] === targetOwner && row.created_at >= start && row.created_at < end;
      const limit = 2;

      const baseline = (() => {
        let inspected = 0;
        const matches: Row[] = [];
        for (const row of rows) {
          inspected += 1;
          if (inWindow(row)) matches.push(row);
        }
        matches.sort((left, right) => right.created_at - left.created_at);
        return { inspected, matches: matches.slice(0, limit).map(row => row.id) };
      })();

      const entries = buildIndex(rows, index, valueOf, matchesPartial);
      // Composite index is ordered owner ASC, created_at DESC NULLS FIRST, so
      // the first candidate below the exclusive upper bound starts the scan.
      const probeStart = lowerBound(entries, entry => {
        const owner = valueOf(entry, ownerColumn);
        if (owner === null || typeof owner !== 'string') return false;
        if (owner !== targetOwner) return owner < targetOwner;
        return entry.created_at >= end;
      });
      const optimized = (() => {
        let inspected = 0;
        const matches: number[] = [];
        for (let position = probeStart; position < entries.length; position++) {
          const row = entries[position];
          if (!row || valueOf(row, ownerColumn) !== targetOwner) break;
          inspected += 1;
          if (row.created_at < start || row.created_at >= end) break;
          matches.push(row.id);
          if (matches.length === limit) break;
        }
        return { inspected, matches };
      })();

      expect(optimized.matches).toEqual(baseline.matches);
      expect(optimized.matches).toEqual(branch === 'org' ? [0, 1] : [10, 11]);
      expect(baseline.inspected).toBe(rows.length);
      expect(optimized.inspected).toBe(limit);
    };

    simulate('org');
    simulate('user');
  });
});
