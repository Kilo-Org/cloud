/**
 * Guards the concurrent partial index for live cloud-agent candidate reads on
 * cli_sessions_v2:
 * `IDX_cli_sessions_v2_user_cloud_agent_created` on
 * `cli_sessions_v2 (kilo_user_id, created_at DESC NULLS FIRST)`
 * `WHERE "cli_sessions_v2"."parent_session_id" IS NULL AND
 * "cli_sessions_v2"."cloud_agent_session_id" IS NOT NULL`.
 * Reads generated files and schema definitions only, so it runs without a
 * database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0524_cli_sessions_v2_user_cloud_agent_created_index';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const INDEX_NAME = 'IDX_cli_sessions_v2_user_cloud_agent_created';
const CANDIDATE_WHERE =
  '"cli_sessions_v2"."parent_session_id" IS NULL AND "cli_sessions_v2"."cloud_agent_session_id" IS NOT NULL';
const CANDIDATE_LIMIT = 500;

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

type SessionRow = {
  kilo_user_id: string;
  organization_id: string | null;
  parent_session_id: string | null;
  cloud_agent_session_id: string | null;
  created_at: number;
};

/**
 * Deterministic structural work model for the live cloud-agent candidate
 * query. The partial index lets the scan visit only top-level cloud-agent
 * sessions ordered newest-first, instead of every CLI and subagent session in
 * the owner's history.
 */
function candidateWork(
  indexes: Map<string, DeclaredIndex>,
  rows: SessionRow[],
  kiloUserId: string,
  organizationId: string | null | undefined
): number {
  const index = indexes.get(INDEX_NAME);
  const hasUsableIndex =
    index !== undefined &&
    index.concurrently === true &&
    index.where?.sql === CANDIDATE_WHERE &&
    index.columns.length === 2 &&
    index.columns[0]?.name === 'kilo_user_id' &&
    index.columns[1]?.name === 'created_at' &&
    index.columns[1]?.order === 'desc' &&
    index.columns[1]?.nulls === 'first';

  const matchingOrganization = (row: SessionRow): boolean =>
    organizationId === undefined
      ? true
      : organizationId === null
        ? row.organization_id === null
        : row.organization_id === organizationId;

  if (!hasUsableIndex) {
    return rows.length + rows.filter(row => row.kilo_user_id === kiloUserId).length;
  }

  const candidates = rows
    .filter(
      row =>
        row.kilo_user_id === kiloUserId &&
        row.parent_session_id === null &&
        row.cloud_agent_session_id !== null
    )
    .sort((a, b) => b.created_at - a.created_at);

  let work = 0;
  let returned = 0;
  for (const row of candidates) {
    work++;
    if (matchingOrganization(row)) {
      returned++;
      if (returned >= CANDIDATE_LIMIT) break;
    }
  }
  return work;
}

describe('cli_sessions_v2 live cloud-agent candidate created index', () => {
  it('declares the concurrent partial index on cli_sessions_v2', () => {
    const indexes = indexDefinitions(schema.cli_sessions_v2);
    expect(indexes.get(INDEX_NAME)).toEqual({
      columns: [
        { name: 'kilo_user_id', order: 'asc', nulls: 'last' },
        { name: 'created_at', order: 'desc', nulls: 'first' },
      ],
      unique: false,
      concurrently: true,
      where: {
        sql: CANDIDATE_WHERE,
        params: [],
      },
    });
  });

  it('keeps existing cli_sessions_v2 indexes, primary key, and foreign keys unchanged', () => {
    const indexes = indexDefinitions(schema.cli_sessions_v2);
    expect([...indexes.keys()]).toEqual([
      'IDX_cli_sessions_v2_parent_session_id_kilo_user_id',
      'IDX_cli_sessions_v2_profile_id',
      'IDX_cli_sessions_v2_profile_activity',
      'UQ_cli_sessions_v2_public_id',
      'UQ_cli_sessions_v2_cloud_agent_session_id',
      'IDX_cli_sessions_v2_organization_id',
      'IDX_cli_sessions_v2_user_updated',
      'IDX_cli_sessions_v2_user_activity',
      'IDX_cli_sessions_v2_briefing_activity',
      'IDX_cli_sessions_v2_user_created',
      INDEX_NAME,
      'IDX_cli_sessions_v2_user_worktree_updated',
      'IDX_cli_sessions_v2_workspace_activity',
      'IDX_cli_sessions_v2_workspace_active',
      'cli_sessions_v2_git_url_branch_idx',
      'IDX_cli_sessions_v2_git_url_pr_number',
      'IDX_cli_sessions_v2_live_roster_active',
      'IDX_cli_sessions_v2_standalone_organization',
      'IDX_cli_sessions_v2_standalone_user',
    ]);

    const tableConfig = getTableConfig(schema.cli_sessions_v2);
    expect(tableConfig.primaryKeys.map(key => key.columns.map(column => column.name))).toEqual([
      ['session_id', 'kilo_user_id'],
    ]);
    expect(tableConfig.foreignKeys.map(key => key.getName()).sort()).toEqual([
      'cli_sessions_v2_kilo_user_id_kilocode_users_id_fk',
      'cli_sessions_v2_organization_id_organizations_id_fk',
      'cli_sessions_v2_parent_session_id_kilo_user_id_fk',
      'cli_sessions_v2_profile_id_agent_environment_profiles_id_fk',
    ]);
  });

  it('links the generated snapshot to the previous migration and records the index', () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; when: number; tag: string }[] };
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(524);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe('0523_restrict_organization_local_session_sync_policy_roles');
    for (const earlier of journal.entries.slice(0, journal.entries.indexOf(entry))) {
      expect(entry.when).toBeGreaterThan(earlier.when);
    }

    const previousSnapshot = readSnapshot(previous.idx);
    const currentSnapshot = readSnapshot(entry.idx);
    expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
    expect(currentSnapshot.tables['public.cli_sessions_v2']?.indexes[INDEX_NAME]).toEqual({
      name: INDEX_NAME,
      columns: [
        { expression: 'kilo_user_id', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'created_at', isExpression: false, asc: false, nulls: 'first' },
      ],
      isUnique: false,
      where: CANDIDATE_WHERE,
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
      `CREATE INDEX CONCURRENTLY "${INDEX_NAME}" ON "cli_sessions_v2" USING btree ("kilo_user_id","created_at" DESC NULLS FIRST) WHERE "cli_sessions_v2"."parent_session_id" IS NULL AND "cli_sessions_v2"."cloud_agent_session_id" IS NOT NULL;`,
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

  it('matches the production live cloud-agent candidate query', () => {
    const root = path.join(__dirname, '..', '..', '..');
    const source = fs.readFileSync(
      path.join(root, 'apps/web/src/lib/active-sessions-list.ts'),
      'utf-8'
    );
    expect(source).toContain('eq(cli_sessions_v2.kilo_user_id, userId)');
    expect(source).toContain('isNull(cli_sessions_v2.parent_session_id)');
    expect(source).toContain('isNotNull(cli_sessions_v2.cloud_agent_session_id)');
    expect(source).toContain('eq(cli_sessions_v2.organization_id, organizationId)');
    expect(source).toContain('isNull(cli_sessions_v2.organization_id)');
    expect(source).toContain('.orderBy(desc(cli_sessions_v2.created_at))');
    expect(source).toContain('.limit(CLOUD_AGENT_CANDIDATE_LIMIT)');
  });

  it('reduces structural candidate work by excluding CLI and subagent history', () => {
    const rows: SessionRow[] = [];
    for (let session = 0; session < 6000; session++) {
      rows.push({
        kilo_user_id: 'user-a',
        organization_id: null,
        parent_session_id: null,
        cloud_agent_session_id: null,
        created_at: session,
      });
    }
    for (let session = 0; session < 6000; session++) {
      rows.push({
        kilo_user_id: 'user-a',
        organization_id: 'org-1',
        parent_session_id: null,
        cloud_agent_session_id: null,
        created_at: session,
      });
    }
    for (let session = 0; session < 4000; session++) {
      rows.push({
        kilo_user_id: 'user-a',
        organization_id: 'org-1',
        parent_session_id: 'parent',
        cloud_agent_session_id: 'subagent-cas',
        created_at: session,
      });
    }
    for (let session = 0; session < 3; session++) {
      rows.push({
        kilo_user_id: 'user-a',
        organization_id: null,
        parent_session_id: null,
        cloud_agent_session_id: `personal-cas-${session}`,
        created_at: 100 + session,
      });
    }
    for (let session = 0; session < 2; session++) {
      rows.push({
        kilo_user_id: 'user-a',
        organization_id: 'org-1',
        parent_session_id: null,
        cloud_agent_session_id: `org-cas-${session}`,
        created_at: 200 + session,
      });
    }

    const indexes = indexDefinitions(schema.cli_sessions_v2);
    const unindexedPersonal = candidateWork(new Map(), rows, 'user-a', null);
    const indexedPersonal = candidateWork(indexes, rows, 'user-a', null);
    const indexedOrg = candidateWork(indexes, rows, 'user-a', 'org-1');
    const indexedUnfiltered = candidateWork(indexes, rows, 'user-a', undefined);

    expect(indexes.get(INDEX_NAME)?.concurrently).toBe(true);
    expect(indexedPersonal).toBe(5);
    expect(indexedOrg).toBe(5);
    expect(indexedUnfiltered).toBe(5);
    expect(unindexedPersonal).toBe(rows.length * 2);
    expect(indexedUnfiltered).toBeLessThan(unindexedPersonal / 1000);
  });
});
