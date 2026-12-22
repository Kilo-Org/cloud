/**
 * Guards the concurrent partial owner/status/repository indexes on
 * security_findings:
 * - `idx_security_findings_org_status_repo` on
 *   `(owned_by_organization_id, status, repo_full_name)`
 *   `WHERE owned_by_organization_id IS NOT NULL`
 * - `idx_security_findings_user_status_repo` on
 *   `(owned_by_user_id, status, repo_full_name)`
 *   `WHERE owned_by_user_id IS NOT NULL`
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

const MIGRATION_TAG = '0552_security_findings_owner_status_repo_indexes';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const ORG_INDEX_NAME = 'idx_security_findings_org_status_repo';
const USER_INDEX_NAME = 'idx_security_findings_user_status_repo';

type IndexColumn = { name: string; order: string; nulls: string };
type DeclaredIndex = {
  columns: IndexColumn[];
  unique: boolean;
  concurrently: boolean | undefined;
  where: { sql: string; params: unknown[] } | null;
};

function indexDefinitions(table: PgTable): Map<string, DeclaredIndex> {
  const config = getTableConfig(table);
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

type FindingRow = {
  owned_by_user_id: string | null;
  owned_by_organization_id: string | null;
  status: string;
  repo_full_name: string;
};

/**
 * Deterministic structural work model for owner-scoped open-finding scans.
 * The partial composite index restricts the scan to one owner, status, and
 * optional repository instead of traversing the owner's closed history in the
 * heap.
 */
function openFindingScanWork(
  indexes: Map<string, DeclaredIndex>,
  rows: FindingRow[],
  ownerId: string,
  repoFullName?: string
): { scannedRows: number } {
  const supportingIndex = [...indexes.values()].find(
    index =>
      index.unique === false &&
      index.concurrently === true &&
      index.where?.sql === `"security_findings"."owned_by_user_id" IS NOT NULL` &&
      index.columns.length === 3 &&
      index.columns[0]?.name === 'owned_by_user_id' &&
      index.columns[1]?.name === 'status' &&
      index.columns[2]?.name === 'repo_full_name'
  );
  const matching = rows.filter(
    row =>
      row.owned_by_user_id === ownerId &&
      row.status === 'open' &&
      (repoFullName === undefined || row.repo_full_name === repoFullName)
  );
  if (supportingIndex) {
    return { scannedRows: matching.length };
  }
  return { scannedRows: rows.length };
}

describe('security_findings owner/status/repository indexes', () => {
  it('declares both concurrent partial composite indexes', () => {
    const indexes = indexDefinitions(schema.security_findings);
    expect(indexes.get(ORG_INDEX_NAME)).toEqual({
      columns: [
        { name: 'owned_by_organization_id', order: 'asc', nulls: 'last' },
        { name: 'status', order: 'asc', nulls: 'last' },
        { name: 'repo_full_name', order: 'asc', nulls: 'last' },
      ],
      unique: false,
      concurrently: true,
      where: {
        sql: `"security_findings"."owned_by_organization_id" IS NOT NULL`,
        params: [],
      },
    });
    expect(indexes.get(USER_INDEX_NAME)).toEqual({
      columns: [
        { name: 'owned_by_user_id', order: 'asc', nulls: 'last' },
        { name: 'status', order: 'asc', nulls: 'last' },
        { name: 'repo_full_name', order: 'asc', nulls: 'last' },
      ],
      unique: false,
      concurrently: true,
      where: {
        sql: `"security_findings"."owned_by_user_id" IS NOT NULL`,
        params: [],
      },
    });
  });

  it('keeps existing security_findings indexes and checks unchanged', () => {
    const indexes = indexDefinitions(schema.security_findings);
    expect([...indexes.keys()]).toEqual([
      'uq_security_findings_user_source',
      'uq_security_findings_org_source',
      'uq_security_findings_user_repository_source',
      'uq_security_findings_org_repository_source',
      'idx_security_findings_org_id',
      'idx_security_findings_user_id',
      'idx_security_findings_repo',
      'idx_security_findings_severity',
      'idx_security_findings_status',
      'idx_security_findings_package',
      'idx_security_findings_sla_due_at',
      'idx_security_findings_session_id',
      'idx_security_findings_cli_session_id',
      'idx_security_findings_analysis_status',
      'idx_security_findings_org_analysis_in_flight',
      'idx_security_findings_user_analysis_in_flight',
      ORG_INDEX_NAME,
      USER_INDEX_NAME,
    ]);

    const tableConfig = getTableConfig(schema.security_findings);
    expect(tableConfig.checks.map(check => check.name)).toEqual(['security_findings_owner_check']);
  });

  it('links the generated snapshot to the previous migration and records both indexes', () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; when: number; tag: string }[] };
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(552);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe('0551_adopt_usage_view_and_lookup_indexes');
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

    const columns = (expression: [string, string, string]) =>
      expression.map(name => ({
        expression: name,
        isExpression: false,
        asc: true,
        nulls: 'last',
      }));
    const indexes = currentSnapshot.tables['public.security_findings']?.indexes;
    expect(indexes?.[ORG_INDEX_NAME]).toEqual({
      name: ORG_INDEX_NAME,
      columns: columns(['owned_by_organization_id', 'status', 'repo_full_name']),
      isUnique: false,
      where: `"security_findings"."owned_by_organization_id" IS NOT NULL`,
      concurrently: true,
      method: 'btree',
      with: {},
    });
    expect(indexes?.[USER_INDEX_NAME]).toEqual({
      name: USER_INDEX_NAME,
      columns: columns(['owned_by_user_id', 'status', 'repo_full_name']),
      isUnique: false,
      where: `"security_findings"."owned_by_user_id" IS NOT NULL`,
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
    expect(sql).not.toMatch(/CREATE (?:UNIQUE )?INDEX CONCURRENTLY[^;]*IF NOT EXISTS/);
  });

  it('reduces structural open-finding scan work by skipping closed history', () => {
    const rows: FindingRow[] = [];
    for (let index = 0; index < 10000; index++) {
      rows.push({
        owned_by_user_id: 'user-a',
        owned_by_organization_id: null,
        status: index < 9950 ? 'fixed' : 'open',
        repo_full_name: index % 2 === 0 ? 'Kilo-Org/cloud' : 'Kilo-Org/web',
      });
    }
    const indexes = indexDefinitions(schema.security_findings);
    const indexed = openFindingScanWork(indexes, rows, 'user-a');
    const unindexed = openFindingScanWork(new Map(), rows, 'user-a');

    expect(indexes.get(USER_INDEX_NAME)?.concurrently).toBe(true);
    expect(indexed.scannedRows).toBe(50);
    expect(unindexed.scannedRows).toBe(rows.length);
    expect(indexed.scannedRows).toBeLessThan(unindexed.scannedRows / 100);
  });
});
