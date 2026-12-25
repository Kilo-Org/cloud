/**
 * Guards the concurrent partial owner + status + repository indexes added to
 * `security_findings` for dashboard open-finding scans and status counts. Like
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

const MIGRATION_TAG = '0569_security_findings_owner_status_repo_indexes';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const ORG_INDEX_NAME = 'idx_security_findings_org_status_repo';
const USER_INDEX_NAME = 'idx_security_findings_user_status_repo';
const ORG_WHERE = '"security_findings"."owned_by_organization_id" IS NOT NULL';
const USER_WHERE = '"security_findings"."owned_by_user_id" IS NOT NULL';

type IndexColumn = { name: string; order: string; nulls: string };
type DeclaredIndex = {
  columns: IndexColumn[];
  unique: boolean;
  concurrently: boolean | undefined;
  where: { sql: string; params: unknown[] } | null;
};
type ComparableValue = string | number | null;

function indexDefinitions(): Map<string, DeclaredIndex> {
  const config = getTableConfig(schema.security_findings);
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

function compareValues(left: ComparableValue, right: ComparableValue, nulls: string): number {
  if (left === right) return 0;
  if (left === null) return nulls === 'first' ? -1 : 1;
  if (right === null) return nulls === 'first' ? 1 : -1;
  return left < right ? -1 : 1;
}

function buildIndex<T>(
  rows: readonly T[],
  index: DeclaredIndex,
  valueOf: (row: T, column: string) => ComparableValue,
  matchesPartialPredicate: (row: T) => boolean
): T[] {
  return rows.filter(matchesPartialPredicate).sort((left, right) => {
    for (const column of index.columns) {
      const comparison = compareValues(
        valueOf(left, column.name),
        valueOf(right, column.name),
        column.nulls
      );
      if (comparison === 0) continue;
      return column.order === 'desc' ? -comparison : comparison;
    }
    return 0;
  });
}

function lowerBoundByKey<T>(
  entries: readonly T[],
  index: DeclaredIndex,
  valueOf: (entry: T, column: string) => ComparableValue,
  probe: readonly ComparableValue[]
): number {
  let low = 0;
  let high = entries.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    const entry = entries[middle];
    if (entry === undefined) throw new Error('index entry missing');
    let isBeforeProbe = false;
    for (let position = 0; position < index.columns.length; position++) {
      const column = index.columns[position];
      if (!column) throw new Error('index column missing');
      if (position >= probe.length) {
        // A prefix probe leaves the trailing columns unbounded, so an entry
        // sharing the probe prefix sits at or after the probe boundary.
        isBeforeProbe = false;
        break;
      }
      const probeValue = probe[position];
      if (probeValue === undefined) throw new Error('probe value missing');
      const comparison = compareValues(valueOf(entry, column.name), probeValue, column.nulls);
      if (comparison === 0) continue;
      isBeforeProbe = column.order === 'desc' ? comparison > 0 : comparison < 0;
      break;
    }
    if (isBeforeProbe) {
      low = middle + 1;
    } else {
      high = middle;
    }
  }
  return low;
}

describe('security_findings owner status repository indexes', () => {
  it('declares concurrent partial composite owner status repository indexes in the schema', () => {
    const indexes = indexDefinitions();

    expect(indexes.get(ORG_INDEX_NAME)).toEqual({
      columns: [asc('owned_by_organization_id'), asc('status'), asc('repo_full_name')],
      unique: false,
      concurrently: true,
      where: { sql: ORG_WHERE, params: [] },
    });
    expect(indexes.get(USER_INDEX_NAME)).toEqual({
      columns: [asc('owned_by_user_id'), asc('status'), asc('repo_full_name')],
      unique: false,
      concurrently: true,
      where: { sql: USER_WHERE, params: [] },
    });
  });

  it('keeps the existing security_findings fixed_at indexes intact', () => {
    const indexes = indexDefinitions();

    expect(indexes.get('idx_security_findings_org_fixed_at')).toEqual({
      columns: [
        asc('owned_by_organization_id'),
        { name: 'fixed_at', order: 'desc', nulls: 'last' },
      ],
      unique: false,
      concurrently: true,
      where: {
        sql: `"security_findings"."status" = 'fixed' AND "security_findings"."fixed_at" IS NOT NULL AND "security_findings"."owned_by_organization_id" IS NOT NULL`,
        params: [],
      },
    });
    expect(indexes.get('idx_security_findings_user_fixed_at')).toEqual({
      columns: [asc('owned_by_user_id'), { name: 'fixed_at', order: 'desc', nulls: 'last' }],
      unique: false,
      concurrently: true,
      where: {
        sql: `"security_findings"."status" = 'fixed' AND "security_findings"."fixed_at" IS NOT NULL AND "security_findings"."owned_by_user_id" IS NOT NULL`,
        params: [],
      },
    });
  });

  it('links the generated snapshot and journal entry to the prevId chain', () => {
    const journal = readJournal();
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry?.idx).toBe(569);
    for (const prior of journal.entries.slice(0, entry?.idx ?? 0)) {
      expect(entry?.when).toBeGreaterThan(prior.when);
    }

    const previousSnapshot = readSnapshot(568);
    const snapshot = readSnapshot(569);
    expect(snapshot.prevId).toBe(previousSnapshot.id);

    const indexes = snapshot.tables['public.security_findings']?.indexes;
    expect(indexes?.[ORG_INDEX_NAME]).toEqual({
      name: ORG_INDEX_NAME,
      columns: [
        { expression: 'owned_by_organization_id', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'status', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'repo_full_name', isExpression: false, asc: true, nulls: 'last' },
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
        { expression: 'status', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'repo_full_name', isExpression: false, asc: true, nulls: 'last' },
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
      `CREATE INDEX CONCURRENTLY "${ORG_INDEX_NAME}" ON "security_findings" USING btree ("owned_by_organization_id","status","repo_full_name") WHERE "security_findings"."owned_by_organization_id" IS NOT NULL;`,
      `DROP INDEX CONCURRENTLY IF EXISTS "${USER_INDEX_NAME}";`,
      `CREATE INDEX CONCURRENTLY "${USER_INDEX_NAME}" ON "security_findings" USING btree ("owned_by_user_id","status","repo_full_name") WHERE "security_findings"."owned_by_user_id" IS NOT NULL;`,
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

  it('restricts owner status scans to open findings instead of closed history', () => {
    const indexes = indexDefinitions();
    const orgIndex = indexes.get(ORG_INDEX_NAME);
    const userIndex = indexes.get(USER_INDEX_NAME);
    if (!orgIndex || !userIndex) throw new Error('missing owner status repository index');

    type Row = {
      id: number;
      owned_by_organization_id: string | null;
      owned_by_user_id: string | null;
      status: 'open' | 'fixed' | 'ignored';
      repo_full_name: string;
    };

    const targetOrg = 'org-target';
    const targetUser = 'user-target';
    const rows: Row[] = [
      {
        id: 0,
        owned_by_organization_id: targetOrg,
        owned_by_user_id: null,
        status: 'open',
        repo_full_name: 'Kilo-Org/cloud',
      },
      {
        id: 1,
        owned_by_organization_id: targetOrg,
        owned_by_user_id: null,
        status: 'open',
        repo_full_name: 'Kilo-Org/web',
      },
      {
        id: 2,
        owned_by_organization_id: targetOrg,
        owned_by_user_id: null,
        status: 'open',
        repo_full_name: 'Kilo-Org/cloud',
      },
      {
        id: 3,
        owned_by_organization_id: targetOrg,
        owned_by_user_id: null,
        status: 'fixed',
        repo_full_name: 'Kilo-Org/cloud',
      },
      {
        id: 4,
        owned_by_organization_id: targetOrg,
        owned_by_user_id: null,
        status: 'ignored',
        repo_full_name: 'Kilo-Org/cloud',
      },
      {
        id: 10,
        owned_by_organization_id: null,
        owned_by_user_id: targetUser,
        status: 'open',
        repo_full_name: 'Kilo-Org/cloud',
      },
      {
        id: 11,
        owned_by_organization_id: null,
        owned_by_user_id: targetUser,
        status: 'open',
        repo_full_name: 'Kilo-Org/web',
      },
      {
        id: 12,
        owned_by_organization_id: null,
        owned_by_user_id: targetUser,
        status: 'open',
        repo_full_name: 'Kilo-Org/cloud',
      },
      {
        id: 13,
        owned_by_organization_id: null,
        owned_by_user_id: targetUser,
        status: 'fixed',
        repo_full_name: 'Kilo-Org/cloud',
      },
      {
        id: 14,
        owned_by_organization_id: null,
        owned_by_user_id: targetUser,
        status: 'ignored',
        repo_full_name: 'Kilo-Org/cloud',
      },
    ];

    // Closed history and other owners make a full heap scan expensive; the
    // composite owner + status + repo index jumps straight to open findings.
    for (let i = 0; i < 1_500; i++) {
      rows.push({
        id: 100 + i,
        owned_by_organization_id: targetOrg,
        owned_by_user_id: null,
        status: i % 2 === 0 ? 'fixed' : 'ignored',
        repo_full_name: 'Kilo-Org/cloud',
      });
      rows.push({
        id: 1_700 + i,
        owned_by_organization_id: null,
        owned_by_user_id: targetUser,
        status: i % 2 === 0 ? 'fixed' : 'ignored',
        repo_full_name: 'Kilo-Org/cloud',
      });
      rows.push({
        id: 3_300 + i,
        owned_by_organization_id: `org-${i % 25}`,
        owned_by_user_id: null,
        status: 'open',
        repo_full_name: `repo-${i % 25}`,
      });
      rows.push({
        id: 4_900 + i,
        owned_by_organization_id: null,
        owned_by_user_id: `user-${i % 25}`,
        status: 'open',
        repo_full_name: `repo-${i % 25}`,
      });
    }

    const valueOf = (row: Row, column: string): ComparableValue => {
      if (column === 'owned_by_organization_id') return row.owned_by_organization_id;
      if (column === 'owned_by_user_id') return row.owned_by_user_id;
      if (column === 'status') return row.status;
      if (column === 'repo_full_name') return row.repo_full_name;
      throw new Error(`Unsupported index column: ${column}`);
    };

    const simulate = (branch: 'org' | 'user', repoFilter?: string) => {
      const index = branch === 'org' ? orgIndex : userIndex;
      const ownerColumn = branch === 'org' ? 'owned_by_organization_id' : 'owned_by_user_id';
      const targetOwner = branch === 'org' ? targetOrg : targetUser;
      const matchesPartial = (row: Row) => row[ownerColumn] !== null;
      const matchesQuery = (row: Row) =>
        row[ownerColumn] === targetOwner &&
        row.status === 'open' &&
        (repoFilter === undefined || row.repo_full_name === repoFilter);

      const baseline = (() => {
        let inspected = 0;
        const matches: number[] = [];
        for (const row of rows) {
          inspected += 1;
          if (matchesQuery(row)) matches.push(row.id);
        }
        return { inspected, matches };
      })();

      const entries = buildIndex(rows, index, valueOf, matchesPartial);
      const probe: ComparableValue[] =
        repoFilter === undefined ? [targetOwner, 'open'] : [targetOwner, 'open', repoFilter];
      const start = lowerBoundByKey(entries, index, valueOf, probe);
      const optimized = (() => {
        let inspected = 0;
        const matches: number[] = [];
        for (let position = start; position < entries.length; position++) {
          const row = entries[position];
          if (!row) break;
          if (row[ownerColumn] !== targetOwner || row.status !== 'open') break;
          if (repoFilter !== undefined && row.repo_full_name !== repoFilter) break;
          inspected += 1;
          matches.push(row.id);
        }
        return { inspected, matches };
      })();

      expect([...optimized.matches].sort((left, right) => left - right)).toEqual(
        [...baseline.matches].sort((left, right) => left - right)
      );
      expect(baseline.inspected).toBe(rows.length);
      expect(optimized.inspected).toBe(baseline.matches.length);
    };

    simulate('org');
    simulate('user');
    simulate('org', 'Kilo-Org/cloud');
    simulate('user', 'Kilo-Org/web');
  });
});
