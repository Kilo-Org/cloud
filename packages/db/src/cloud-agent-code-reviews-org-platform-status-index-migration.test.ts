/**
 * Guards the concurrent partial org/platform/status index added to
 * `cloud_agent_code_reviews` for code review analytics. Like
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

const MIGRATION_TAG = '0629_cloud_agent_code_reviews_org_platform_status_index';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const INDEX_NAME = 'idx_cloud_agent_code_reviews_org_platform_status';
const ORG_WHERE = '"cloud_agent_code_reviews"."owned_by_organization_id" IS NOT NULL';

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

describe('cloud_agent_code_reviews org/platform/status index', () => {
  it('declares the concurrent partial composite index in the schema', () => {
    const index = indexDefinitions().get(INDEX_NAME);
    expect(index).toEqual({
      columns: [asc('owned_by_organization_id'), asc('platform'), asc('status')],
      unique: false,
      concurrently: true,
      where: { sql: ORG_WHERE, params: [] },
    });
  });

  it('links the generated snapshot and journal entry to the prevId chain', () => {
    const journal = readJournal();
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry?.idx).toBe(629);
    for (const prior of journal.entries.slice(0, entry?.idx ?? 0)) {
      expect(entry?.when).toBeGreaterThan(prior.when);
    }

    const previousSnapshot = readSnapshot(628);
    const snapshot = readSnapshot(629);
    expect(snapshot.prevId).toBe(previousSnapshot.id);

    const indexes = snapshot.tables['public.cloud_agent_code_reviews']?.indexes;
    expect(indexes?.[INDEX_NAME]).toEqual({
      name: INDEX_NAME,
      columns: [
        { expression: 'owned_by_organization_id', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'platform', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'status', isExpression: false, asc: true, nulls: 'last' },
      ],
      isUnique: false,
      where: ORG_WHERE,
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
      `DROP INDEX CONCURRENTLY IF EXISTS "${INDEX_NAME}";`,
      `CREATE INDEX CONCURRENTLY "${INDEX_NAME}" ON "cloud_agent_code_reviews" USING btree ("owned_by_organization_id","platform","status") WHERE "cloud_agent_code_reviews"."owned_by_organization_id" IS NOT NULL;`,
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

  it('restricts analytics scans to the matching org, platform, and status rows', () => {
    const index = indexDefinitions().get(INDEX_NAME);
    if (!index) throw new Error('missing org/platform/status index');

    type Row = {
      id: number;
      owned_by_organization_id: string | null;
      platform: string;
      status: string;
    };

    const targetOrg = 'org-target';
    const targetPlatform = 'github';
    const targetStatus = 'completed';
    const rows: Row[] = [
      {
        id: 1,
        owned_by_organization_id: targetOrg,
        platform: targetPlatform,
        status: targetStatus,
      },
      { id: 2, owned_by_organization_id: targetOrg, platform: 'gitlab', status: targetStatus },
      { id: 3, owned_by_organization_id: targetOrg, platform: targetPlatform, status: 'running' },
      {
        id: 4,
        owned_by_organization_id: 'org-other',
        platform: targetPlatform,
        status: targetStatus,
      },
      { id: 5, owned_by_organization_id: null, platform: targetPlatform, status: targetStatus },
      {
        id: 6,
        owned_by_organization_id: targetOrg,
        platform: targetPlatform,
        status: targetStatus,
      },
    ];
    for (let i = 0; i < 1_000; i++) {
      rows.push({
        id: 100 + i,
        owned_by_organization_id: `org-${i % 20}`,
        platform: i % 2 === 0 ? 'github' : 'gitlab',
        status: i % 3 === 0 ? 'completed' : 'failed',
      });
      rows.push({
        id: 2_000 + i,
        owned_by_organization_id: null,
        platform: 'github',
        status: 'completed',
      });
    }

    const valueOf = (row: Row, column: string): ComparableValue => {
      if (column === 'owned_by_organization_id') return row.owned_by_organization_id;
      if (column === 'platform') return row.platform;
      if (column === 'status') return row.status;
      throw new Error(`Unsupported index column: ${column}`);
    };
    const matchesPredicate = (row: Row) =>
      row.owned_by_organization_id === targetOrg &&
      row.platform === targetPlatform &&
      row.status === targetStatus;

    const baseline = (() => {
      let inspected = 0;
      const matches: number[] = [];
      for (const row of rows) {
        inspected += 1;
        if (matchesPredicate(row)) matches.push(row.id);
      }
      return { inspected, matches };
    })();

    const entries = buildIndex(rows, index, valueOf, row => row.owned_by_organization_id !== null);
    const probeStart = lowerBound(entries, entry => {
      const org = valueOf(entry, 'owned_by_organization_id');
      if (typeof org !== 'string' || org < targetOrg) return true;
      if (org > targetOrg) return false;
      const platform = valueOf(entry, 'platform');
      if (typeof platform !== 'string' || platform < targetPlatform) return true;
      if (platform > targetPlatform) return false;
      const status = valueOf(entry, 'status');
      return typeof status === 'string' && status < targetStatus;
    });
    const optimized = (() => {
      let inspected = 0;
      const matches: number[] = [];
      for (let position = probeStart; position < entries.length; position++) {
        const row = entries[position];
        if (!row || !matchesPredicate(row)) break;
        inspected += 1;
        matches.push(row.id);
      }
      return { inspected, matches };
    })();

    expect(optimized.matches).toEqual(baseline.matches);
    expect(optimized.matches).toEqual([1, 6]);
    expect(baseline.inspected).toBe(rows.length);
    expect(optimized.inspected).toBe(2);
  });
});
