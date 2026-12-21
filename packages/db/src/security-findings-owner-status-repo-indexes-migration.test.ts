/**
 * Guards the concurrent partial composite indexes on security_findings:
 * `idx_security_findings_org_status_repo` on
 * `security_findings (owned_by_organization_id, status, repo_full_name)`
 * and `idx_security_findings_user_status_repo` on
 * `security_findings (owned_by_user_id, status, repo_full_name)`.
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

const MIGRATION_TAG = '0546_security_findings_owner_status_repo_indexes';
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
  owner_id: string;
  status: 'open' | 'fixed' | 'ignored';
  repo_full_name: string;
};

/**
 * Deterministic structural work model for open-finding and status scans.
 * A composite (owner, status, repo_full_name) partial index seeks directly to
 * the matching owner/status entries; the single-column owner index has to walk
 * every closed finding for the owner as well.
 */
function ownerStatusScanWork(
  indexes: Map<string, DeclaredIndex>,
  rows: FindingRow[],
  ownerId: string,
  ownerColumn: 'owned_by_organization_id' | 'owned_by_user_id',
  indexName: string
): number {
  const supportingIndex = indexes.get(indexName);
  if (
    supportingIndex?.concurrently === true &&
    supportingIndex.columns.length === 3 &&
    supportingIndex.columns[0]?.name === ownerColumn &&
    supportingIndex.columns[1]?.name === 'status' &&
    supportingIndex.columns[2]?.name === 'repo_full_name'
  ) {
    return rows.filter(row => row.owner_id === ownerId && row.status === 'open').length;
  }
  return rows.filter(row => row.owner_id === ownerId).length;
}

describe('security_findings owner/status/repo indexes', () => {
  it('declares concurrent partial composite indexes for organization and user owners', () => {
    const indexes = indexDefinitions(schema.security_findings);
    expect(indexes.get(ORG_INDEX_NAME)).toEqual({
      columns: [
        { name: 'owned_by_organization_id', order: 'asc', nulls: 'last' },
        { name: 'status', order: 'asc', nulls: 'last' },
        { name: 'repo_full_name', order: 'asc', nulls: 'last' },
      ],
      unique: false,
      concurrently: true,
      where: { sql: '"security_findings"."owned_by_organization_id" IS NOT NULL', params: [] },
    });
    expect(indexes.get(USER_INDEX_NAME)).toEqual({
      columns: [
        { name: 'owned_by_user_id', order: 'asc', nulls: 'last' },
        { name: 'status', order: 'asc', nulls: 'last' },
        { name: 'repo_full_name', order: 'asc', nulls: 'last' },
      ],
      unique: false,
      concurrently: true,
      where: { sql: '"security_findings"."owned_by_user_id" IS NOT NULL', params: [] },
    });
  });

  it('keeps existing security_findings indexes, constraints, and foreign keys unchanged', () => {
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
    expect(tableConfig.foreignKeys.map(key => key.getName()).sort()).toEqual([
      'security_findings_owned_by_organization_id_organizations_id_fk',
      'security_findings_owned_by_user_id_kilocode_users_id_fk',
      'security_findings_platform_integration_id_platform_integrations_id_fk',
    ]);
  });

  it('links the generated snapshot to the previous migration and records the indexes', () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; when: number; tag: string }[] };
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(546);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe('0545_cli_sessions_v2_user_session_index');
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
    expect(currentSnapshot.tables['public.security_findings']?.indexes[ORG_INDEX_NAME]).toEqual({
      name: ORG_INDEX_NAME,
      columns: [
        { expression: 'owned_by_organization_id', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'status', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'repo_full_name', isExpression: false, asc: true, nulls: 'last' },
      ],
      isUnique: false,
      where: '"security_findings"."owned_by_organization_id" IS NOT NULL',
      concurrently: true,
      method: 'btree',
      with: {},
    });
    expect(currentSnapshot.tables['public.security_findings']?.indexes[USER_INDEX_NAME]).toEqual({
      name: USER_INDEX_NAME,
      columns: [
        { expression: 'owned_by_user_id', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'status', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'repo_full_name', isExpression: false, asc: true, nulls: 'last' },
      ],
      isUnique: false,
      where: '"security_findings"."owned_by_user_id" IS NOT NULL',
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

  it('reduces structural open-finding scan work by excluding closed owner history', () => {
    const rows: FindingRow[] = [];
    for (let index = 0; index < 10000; index++) {
      rows.push({
        owner_id: 'org-a',
        status: index < 5 ? 'open' : 'fixed',
        repo_full_name: `repo-${index % 10}`,
      });
    }
    const indexes = indexDefinitions(schema.security_findings);
    const indexed = ownerStatusScanWork(
      indexes,
      rows,
      'org-a',
      'owned_by_organization_id',
      ORG_INDEX_NAME
    );
    const unindexed = ownerStatusScanWork(
      new Map(),
      rows,
      'org-a',
      'owned_by_organization_id',
      ORG_INDEX_NAME
    );

    expect(indexed).toBe(5);
    expect(unindexed).toBe(rows.length);
    expect(indexed).toBeLessThan(unindexed / 1000);
  });
});
