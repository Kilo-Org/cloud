/**
 * Guards the concurrent owner-and-status composite indexes on
 * `security_findings` that serve owner-scoped findings queries across all
 * statuses. Like `migration-journal.test.ts` this reads generated files and
 * schema definitions only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0614_security_findings_owner_status_indexes';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const PREVIOUS_WHEN = 1798466464954;
const ORG_STATUS_INDEX = 'idx_security_findings_org_status';
const USER_STATUS_INDEX = 'idx_security_findings_user_status';

type DeclaredIndex = {
  columns: string[];
  unique: boolean | undefined;
  concurrently: boolean | undefined;
  where: { sql: string; params: unknown[] } | null;
};

function indexDefinitions(table: PgTable): Map<string, DeclaredIndex> {
  const config = getTableConfig(table);
  const dialect = new PgDialect();
  return new Map(
    config.indexes.map(index => {
      const where = index.config.where;
      return [
        index.config.name ?? '',
        {
          columns: index.config.columns.map(column => {
            const name = (column as { name?: unknown }).name;
            return typeof name === 'string' ? name : dialect.sqlToQuery(column as SQL).sql;
          }),
          unique: index.config.unique,
          concurrently: index.config.concurrently,
          where: where ? (dialect.sqlToQuery(where) as { sql: string; params: unknown[] }) : null,
        },
      ];
    })
  );
}

function readMigrationSql(): string {
  return fs.readFileSync(path.join(__dirname, 'migrations', MIGRATION_FILE), 'utf-8');
}

type FindingStatus = 'open' | 'fixed' | 'ignored';
type FindingStatusFilter = FindingStatus | 'closed';
type Owner = { type: 'org' | 'user'; id: string };

type FindingRow = {
  id: string;
  owned_by_organization_id: string | null;
  owned_by_user_id: string | null;
  status: FindingStatus;
};

function matchesStatus(row: FindingRow, filter: FindingStatusFilter): boolean {
  if (filter === 'closed') return row.status === 'fixed' || row.status === 'ignored';
  return row.status === filter;
}

function hasOwnerStatusIndex(index: DeclaredIndex | undefined, ownerType: Owner['type']): boolean {
  const column = ownerType === 'org' ? 'owned_by_organization_id' : 'owned_by_user_id';
  return (
    index?.concurrently === true &&
    index?.where?.sql === `"security_findings"."${column}" IS NOT NULL` &&
    index?.where?.params.length === 0 &&
    index?.unique === false &&
    index?.columns.length === 2 &&
    index.columns[0] === column &&
    index.columns[1] === 'status'
  );
}

/**
 * Deterministic structural work model for owner-scoped findings lookups.
 * Without a composite `(owner, status)` index, PostgreSQL reads every row for
 * the owner and filters status on the heap. With the composite partial index it
 * seeks directly to the owner's matching status entries and returns only those
 * rows. Work counts the rows the executor must read.
 */
function ownerFindingWork(
  hasCompositeIndex: boolean,
  rows: FindingRow[],
  owner: Owner,
  status: FindingStatusFilter
): { workCount: number; matches: FindingRow[] } {
  const ownerRows = rows.filter(row =>
    owner.type === 'org'
      ? row.owned_by_organization_id === owner.id
      : row.owned_by_user_id === owner.id
  );
  const matches = ownerRows.filter(row => matchesStatus(row, status));
  return { workCount: hasCompositeIndex ? matches.length : ownerRows.length, matches };
}

function buildFindingRows(): FindingRow[] {
  const statuses: FindingStatus[] = ['open', 'fixed', 'ignored'];
  const rows: FindingRow[] = [];
  for (let ownerIndex = 0; ownerIndex < 100; ownerIndex++) {
    const orgId = `00000000-0000-4000-8000-${ownerIndex.toString().padStart(12, '0')}`;
    for (const status of statuses) {
      for (let rowIndex = 0; rowIndex < 20; rowIndex++) {
        rows.push({
          id: `finding-${ownerIndex}-${status}-${rowIndex}`,
          owned_by_organization_id: orgId,
          owned_by_user_id: null,
          status,
        });
      }
    }
  }
  return rows;
}

describe('security_findings owner status indexes migration', () => {
  it('declares both concurrent composite indexes with owner IS NOT NULL predicates', () => {
    const indexes = indexDefinitions(schema.security_findings);

    expect(indexes.get(ORG_STATUS_INDEX)).toEqual({
      columns: ['owned_by_organization_id', 'status'],
      unique: false,
      concurrently: true,
      where: {
        sql: '"security_findings"."owned_by_organization_id" IS NOT NULL',
        params: [],
      },
    });
    expect(indexes.get(USER_STATUS_INDEX)).toEqual({
      columns: ['owned_by_user_id', 'status'],
      unique: false,
      concurrently: true,
      where: {
        sql: '"security_findings"."owned_by_user_id" IS NOT NULL',
        params: [],
      },
    });
  });

  it('preserves all existing security_findings indexes unchanged', () => {
    const indexes = indexDefinitions(schema.security_findings);

    expect(indexes.get('idx_security_findings_org_id')).toEqual({
      columns: ['owned_by_organization_id'],
      unique: false,
      concurrently: undefined,
      where: null,
    });
    expect(indexes.get('idx_security_findings_user_id')).toEqual({
      columns: ['owned_by_user_id'],
      unique: false,
      concurrently: undefined,
      where: null,
    });
    expect(indexes.get('idx_security_findings_status')).toEqual({
      columns: ['status'],
      unique: false,
      concurrently: undefined,
      where: null,
    });
    expect(indexes.get('idx_security_findings_org_status_repo')).toEqual({
      columns: ['owned_by_organization_id', 'status', 'repo_full_name'],
      unique: false,
      concurrently: true,
      where: {
        sql: `"security_findings"."status" = 'open' AND "security_findings"."owned_by_organization_id" IS NOT NULL`,
        params: [],
      },
    });
    expect(indexes.get('idx_security_findings_user_status_repo')).toEqual({
      columns: ['owned_by_user_id', 'status', 'repo_full_name'],
      unique: false,
      concurrently: true,
      where: {
        sql: `"security_findings"."status" = 'open' AND "security_findings"."owned_by_user_id" IS NOT NULL`,
        params: [],
      },
    });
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
    expect(entry.idx).toBe(614);
    expect(entry.when).toBeGreaterThan(previous.when);
    expect(entry.when).toBeGreaterThan(PREVIOUS_WHEN);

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
              concurrently?: boolean;
              columns?: { expression?: string }[];
              isUnique?: boolean;
              where?: string;
            }
          >;
        }
      >;
    };

    expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
    expect(currentSnapshot.prevId).toBe('00000000-0000-4000-8000-000000000613');
    const indexes = currentSnapshot.tables['public.security_findings']?.indexes;
    for (const [name, ownerColumnName] of [
      [ORG_STATUS_INDEX, 'owned_by_organization_id'],
      [USER_STATUS_INDEX, 'owned_by_user_id'],
    ] as const) {
      const index = indexes?.[name];
      expect(index?.concurrently).toBe(true);
      expect(index?.isUnique).toBe(false);
      expect(index?.columns?.map(column => column.expression)).toEqual([ownerColumnName, 'status']);
      expect(index?.where).toBe(`"security_findings"."${ownerColumnName}" IS NOT NULL`);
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

  it('breaks out a retry-safe concurrent build for each index with no blocking DDL', () => {
    const sql = readMigrationSql();
    const tokens = sql.split('--> statement-breakpoint').map(token => token.trim());
    expect(tokens).toEqual([
      'COMMIT;',
      'SET statement_timeout = 0;',
      'SET lock_timeout = 0;',
      `DROP INDEX CONCURRENTLY IF EXISTS "${ORG_STATUS_INDEX}";`,
      `CREATE INDEX CONCURRENTLY "${ORG_STATUS_INDEX}" ON "security_findings" USING btree ("owned_by_organization_id","status") WHERE "security_findings"."owned_by_organization_id" IS NOT NULL;`,
      `DROP INDEX CONCURRENTLY IF EXISTS "${USER_STATUS_INDEX}";`,
      `CREATE INDEX CONCURRENTLY "${USER_STATUS_INDEX}" ON "security_findings" USING btree ("owned_by_user_id","status") WHERE "security_findings"."owned_by_user_id" IS NOT NULL;`,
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
    expect(sql).not.toMatch(/DROP INDEX (?!CONCURRENTLY)/);
  });

  it('bounds owner-and-status lookups across open, fixed, ignored, and closed predicates', () => {
    const rows = buildFindingRows();
    const indexes = indexDefinitions(schema.security_findings);
    const orgIndex = hasOwnerStatusIndex(indexes.get(ORG_STATUS_INDEX), 'org');
    const userIndex = hasOwnerStatusIndex(indexes.get(USER_STATUS_INDEX), 'user');
    expect(orgIndex).toBe(true);
    expect(userIndex).toBe(true);

    const owner: Owner = { type: 'org', id: '00000000-0000-4000-8000-000000000042' };
    let indexedTotal = 0;
    let unindexedTotal = 0;

    for (const status of ['open', 'fixed', 'ignored', 'closed'] as const) {
      const indexed = ownerFindingWork(orgIndex, rows, owner, status);
      const unindexed = ownerFindingWork(false, rows, owner, status);

      expect(indexed.matches).toEqual(unindexed.matches);
      expect(indexed.matches.length).toBe(status === 'closed' ? 40 : 20);
      expect(unindexed.workCount).toBe(60);
      expect(indexed.workCount).toBe(status === 'closed' ? 40 : 20);
      expect(indexed.workCount).toBeLessThan(unindexed.workCount);

      indexedTotal += indexed.workCount;
      unindexedTotal += unindexed.workCount;
    }

    expect(indexedTotal).toBe(100);
    expect(unindexedTotal).toBe(240);
    expect(indexedTotal).toBeLessThan(unindexedTotal / 2);

    // A user-owned lookup follows the same composite path.
    const userOwner: Owner = { type: 'user', id: 'user-1' };
    const userRows: FindingRow[] = rows.map((row, index) => ({
      ...row,
      owned_by_organization_id: null,
      owned_by_user_id: index % 2 === 0 ? 'user-1' : 'user-2',
      status: (['open', 'fixed', 'ignored'] as const)[index % 3] ?? 'open',
    }));
    const userIndexed = ownerFindingWork(userIndex, userRows, userOwner, 'ignored');
    const userUnindexed = ownerFindingWork(false, userRows, userOwner, 'ignored');
    expect(userIndexed.matches).toEqual(userUnindexed.matches);
    expect(userIndexed.workCount).toBe(userIndexed.matches.length);
    expect(userIndexed.workCount).toBeLessThan(userUnindexed.workCount);
  });
});
