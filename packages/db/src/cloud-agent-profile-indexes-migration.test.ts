/**
 * Guards the concurrent indexes added for Cloud Agent profile activity and
 * repository bindings:
 * - `IDX_cli_sessions_v2_profile_activity` on
 *   `cli_sessions_v2 (profile_id, coalesce(last_activity_at, created_at) DESC)`
 *   `WHERE profile_id IS NOT NULL`, backing `getProfile`'s last-activity max.
 * - `IDX_agent_env_profile_repo_bindings_user_repo` and
 *   `IDX_agent_env_profile_repo_bindings_org_repo` on
 *   `agent_environment_profile_repo_bindings` for owner-scoped listings.
 * - `IDX_agent_env_profile_repo_bindings_profile_id` for profile cascade deletes.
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

const MIGRATION_TAG = '0518_cloud_agent_profile_activity_and_repo_binding_indexes';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const PROFILE_ACTIVITY_INDEX = 'IDX_cli_sessions_v2_profile_activity';
const LEGACY_PROFILE_INDEX = 'IDX_cli_sessions_v2_profile_id';
const USER_REPO_INDEX = 'IDX_agent_env_profile_repo_bindings_user_repo';
const ORG_REPO_INDEX = 'IDX_agent_env_profile_repo_bindings_org_repo';
const BINDING_PROFILE_INDEX = 'IDX_agent_env_profile_repo_bindings_profile_id';
const PROFILE_ACTIVITY_WHERE = '"cli_sessions_v2"."profile_id" IS NOT NULL';
const USER_REPO_WHERE = '"agent_environment_profile_repo_bindings"."owned_by_user_id" IS NOT NULL';
const ORG_REPO_WHERE =
  '"agent_environment_profile_repo_bindings"."owned_by_organization_id" IS NOT NULL';
const USER_REPO_UNIQUE_WHERE =
  '"agent_environment_profile_repo_bindings"."owned_by_user_id" is not null';
const ORG_REPO_UNIQUE_WHERE =
  '"agent_environment_profile_repo_bindings"."owned_by_organization_id" is not null';
const PROFILE_ACTIVITY_EXPRESSION =
  'coalesce("cli_sessions_v2"."last_activity_at", "cli_sessions_v2"."created_at") DESC';
const SNAPSHOT_PROFILE_ACTIVITY_EXPRESSION = 'coalesce("last_activity_at", "created_at") DESC';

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

type ProfileSessionRow = {
  profile_id: string | null;
  last_activity_at: number | null;
  created_at: number;
};

type BindingRow = {
  profile_id: string;
  repo_full_name: string;
  owned_by_user_id: string | null;
  owned_by_organization_id: string | null;
};

/**
 * Deterministic structural work model for `getProfile`'s
 * `max(coalesce(last_activity_at, created_at))` aggregation. With the partial
 * composite index the max is one index seek plus one heap fetch; with the
 * legacy single-column profile_id index PostgreSQL scans the profile's index
 * entries and heap-fetches each row to evaluate the coalesce; with neither it
 * scans every non-null profile row in the table.
 */
function profileActivityWork(
  indexes: Map<string, DeclaredIndex>,
  rows: ProfileSessionRow[],
  profileId: string
): number {
  const hasIndex = [...indexes.values()].some(
    index =>
      index.concurrently === true &&
      index.where?.sql === PROFILE_ACTIVITY_WHERE &&
      index.columns[0]?.name === 'profile_id' &&
      index.columns[1]?.name === PROFILE_ACTIVITY_EXPRESSION
  );
  if (hasIndex) return 2;

  const profileRows = rows.filter(row => row.profile_id === profileId);
  const hasLegacyIndex = [...indexes.values()].some(
    index =>
      index.concurrently === true &&
      index.where === null &&
      index.columns.length === 1 &&
      index.columns[0]?.name === 'profile_id'
  );
  if (hasLegacyIndex) return profileRows.length * 2;

  return rows.filter(row => row.profile_id !== null).length + profileRows.length;
}

/**
 * Deterministic structural work model for `selectBindingsWithProfiles` and the
 * profile `ON DELETE CASCADE` binding scan. Owner-leading and profile_id
 * indexes restrict each operation to matching rows; without them the scan
 * walks every tenant's bindings.
 */
function ownerBindingListWork(
  indexes: Map<string, DeclaredIndex>,
  rows: BindingRow[],
  owner: { userId: string | null; organizationId: string | null }
): number {
  const hasIndex = [...indexes.values()].some(index => {
    if (index.concurrently !== true) return false;
    if (owner.userId !== null) {
      return (
        index.where?.sql === USER_REPO_WHERE &&
        index.columns[0]?.name === 'owned_by_user_id' &&
        index.columns[1]?.name === 'repo_full_name'
      );
    }
    return (
      index.where?.sql === ORG_REPO_WHERE &&
      index.columns[0]?.name === 'owned_by_organization_id' &&
      index.columns[1]?.name === 'repo_full_name'
    );
  });
  const ownerRows = rows.filter(row =>
    owner.userId !== null
      ? row.owned_by_user_id === owner.userId
      : row.owned_by_organization_id === owner.organizationId
  );
  return hasIndex ? ownerRows.length + 1 : rows.length + ownerRows.length;
}

function profileCascadeWork(
  indexes: Map<string, DeclaredIndex>,
  rows: BindingRow[],
  profileId: string
): number {
  const hasIndex = [...indexes.values()].some(
    index =>
      index.concurrently === true &&
      index.where === null &&
      index.columns.length === 1 &&
      index.columns[0]?.name === 'profile_id'
  );
  const profileRows = rows.filter(row => row.profile_id === profileId);
  return hasIndex ? profileRows.length + 1 : rows.length + profileRows.length;
}

describe('cloud agent profile activity and repo binding indexes', () => {
  it('declares the concurrent partial composite indexes in the schema', () => {
    const sessionIndexes = indexDefinitions(schema.cli_sessions_v2);
    expect(sessionIndexes.get(PROFILE_ACTIVITY_INDEX)).toEqual({
      columns: [
        { name: 'profile_id', order: 'asc', nulls: 'last' },
        { name: PROFILE_ACTIVITY_EXPRESSION, order: 'asc', nulls: 'last' },
      ],
      unique: false,
      concurrently: true,
      where: { sql: PROFILE_ACTIVITY_WHERE, params: [] },
    });

    const bindingIndexes = indexDefinitions(schema.agent_environment_profile_repo_bindings);
    expect(bindingIndexes.get(USER_REPO_INDEX)).toEqual({
      columns: [
        { name: 'owned_by_user_id', order: 'asc', nulls: 'last' },
        { name: 'repo_full_name', order: 'asc', nulls: 'last' },
      ],
      unique: false,
      concurrently: true,
      where: { sql: USER_REPO_WHERE, params: [] },
    });
    expect(bindingIndexes.get(ORG_REPO_INDEX)).toEqual({
      columns: [
        { name: 'owned_by_organization_id', order: 'asc', nulls: 'last' },
        { name: 'repo_full_name', order: 'asc', nulls: 'last' },
      ],
      unique: false,
      concurrently: true,
      where: { sql: ORG_REPO_WHERE, params: [] },
    });
    expect(bindingIndexes.get(BINDING_PROFILE_INDEX)).toEqual({
      columns: [{ name: 'profile_id', order: 'asc', nulls: 'last' }],
      unique: false,
      concurrently: true,
      where: null,
    });
  });

  it('keeps existing indexes, keys, foreign keys, and check constraints unchanged', () => {
    const sessionIndexes = indexDefinitions(schema.cli_sessions_v2);
    expect([...sessionIndexes.keys()]).toEqual([
      'IDX_cli_sessions_v2_parent_session_id_kilo_user_id',
      LEGACY_PROFILE_INDEX,
      PROFILE_ACTIVITY_INDEX,
      'UQ_cli_sessions_v2_public_id',
      'UQ_cli_sessions_v2_cloud_agent_session_id',
      'IDX_cli_sessions_v2_organization_id',
      'IDX_cli_sessions_v2_org_cloud_agent',
      'IDX_cli_sessions_v2_user_updated',
      'IDX_cli_sessions_v2_user_session',
      'IDX_cli_sessions_v2_user_activity',
      'IDX_cli_sessions_v2_briefing_activity',
      'IDX_cli_sessions_v2_user_created',
      'IDX_cli_sessions_v2_user_worktree_updated',
      'IDX_cli_sessions_v2_org_worktree_updated',
      'IDX_cli_sessions_v2_workspace_activity',
      'IDX_cli_sessions_v2_workspace_active',
      'cli_sessions_v2_git_url_branch_idx',
      'IDX_cli_sessions_v2_git_url_pr_number',
      'IDX_cli_sessions_v2_live_roster_active',
      'IDX_cli_sessions_v2_standalone_organization',
      'IDX_cli_sessions_v2_standalone_user',
      'IDX_cli_sessions_v2_user_cloud_agent_created',
      'IDX_cli_sessions_v2_user_cloud_agent_live_recency',
      'IDX_cli_sessions_v2_user_cloud_agent_scope_unlinked',
      'IDX_cli_sessions_v2_user_org_cloud_agent_repo_usage',
      'IDX_cli_sessions_v2_worktree_org_verified_pr_updated',
    ]);
    expect(sessionIndexes.get(LEGACY_PROFILE_INDEX)).toEqual({
      columns: [{ name: 'profile_id', order: 'asc', nulls: 'last' }],
      unique: false,
      concurrently: true,
      where: null,
    });

    const bindingIndexes = indexDefinitions(schema.agent_environment_profile_repo_bindings);
    expect([...bindingIndexes.keys()]).toEqual([
      'UQ_agent_env_profile_repo_bindings_user',
      'UQ_agent_env_profile_repo_bindings_org',
      USER_REPO_INDEX,
      ORG_REPO_INDEX,
      BINDING_PROFILE_INDEX,
    ]);
    expect(bindingIndexes.get('UQ_agent_env_profile_repo_bindings_user')).toEqual({
      columns: [
        { name: 'repo_full_name', order: 'asc', nulls: 'last' },
        { name: 'platform', order: 'asc', nulls: 'last' },
        { name: 'owned_by_user_id', order: 'asc', nulls: 'last' },
      ],
      unique: true,
      concurrently: undefined,
      where: { sql: USER_REPO_UNIQUE_WHERE, params: [] },
    });
    expect(bindingIndexes.get('UQ_agent_env_profile_repo_bindings_org')).toEqual({
      columns: [
        { name: 'repo_full_name', order: 'asc', nulls: 'last' },
        { name: 'platform', order: 'asc', nulls: 'last' },
        { name: 'owned_by_organization_id', order: 'asc', nulls: 'last' },
      ],
      unique: true,
      concurrently: undefined,
      where: { sql: ORG_REPO_UNIQUE_WHERE, params: [] },
    });

    const bindingConfig = getTableConfig(schema.agent_environment_profile_repo_bindings);
    expect(bindingConfig.foreignKeys.map(key => key.getName()).sort()).toEqual([
      'agent_environment_profile_repo_bindings_owned_by_organization_id_organizations_id_fk',
      'agent_environment_profile_repo_bindings_owned_by_user_id_kilocode_users_id_fk',
      'agent_environment_profile_repo_bindings_profile_id_agent_environment_profiles_id_fk',
    ]);
    expect(bindingConfig.checks.map(check => check.name)).toEqual([
      'agent_env_profile_repo_bindings_owner_check',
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
    expect(entry.idx).toBe(518);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe('0517_platform_integrations_discord_legacy_account_id_index');
    for (const earlier of journal.entries.slice(0, journal.entries.indexOf(entry))) {
      expect(entry.when).toBeGreaterThan(earlier.when);
    }

    const previousSnapshot = readSnapshot(previous.idx);
    const currentSnapshot = readSnapshot(entry.idx);
    expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
    expect(currentSnapshot.tables['public.cli_sessions_v2']?.indexes[LEGACY_PROFILE_INDEX]).toEqual(
      {
        name: LEGACY_PROFILE_INDEX,
        columns: [{ expression: 'profile_id', isExpression: false, asc: true, nulls: 'last' }],
        isUnique: false,
        concurrently: true,
        method: 'btree',
        with: {},
      }
    );
    expect(
      currentSnapshot.tables['public.cli_sessions_v2']?.indexes[PROFILE_ACTIVITY_INDEX]
    ).toEqual({
      name: PROFILE_ACTIVITY_INDEX,
      columns: [
        { expression: 'profile_id', isExpression: false, asc: true, nulls: 'last' },
        {
          expression: SNAPSHOT_PROFILE_ACTIVITY_EXPRESSION,
          isExpression: true,
          asc: true,
          nulls: 'last',
        },
      ],
      isUnique: false,
      where: PROFILE_ACTIVITY_WHERE,
      concurrently: true,
      method: 'btree',
      with: {},
    });
    expect(
      currentSnapshot.tables['public.agent_environment_profile_repo_bindings']?.indexes[
        USER_REPO_INDEX
      ]
    ).toEqual({
      name: USER_REPO_INDEX,
      columns: [
        { expression: 'owned_by_user_id', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'repo_full_name', isExpression: false, asc: true, nulls: 'last' },
      ],
      isUnique: false,
      where: USER_REPO_WHERE,
      concurrently: true,
      method: 'btree',
      with: {},
    });
    expect(
      currentSnapshot.tables['public.agent_environment_profile_repo_bindings']?.indexes[
        ORG_REPO_INDEX
      ]
    ).toMatchObject({
      name: ORG_REPO_INDEX,
      isUnique: false,
      where: ORG_REPO_WHERE,
      concurrently: true,
    });
    expect(
      currentSnapshot.tables['public.agent_environment_profile_repo_bindings']?.indexes[
        BINDING_PROFILE_INDEX
      ]
    ).toMatchObject({
      name: BINDING_PROFILE_INDEX,
      isUnique: false,
      concurrently: true,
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
      `DROP INDEX CONCURRENTLY IF EXISTS "${PROFILE_ACTIVITY_INDEX}";`,
      `CREATE INDEX CONCURRENTLY "${PROFILE_ACTIVITY_INDEX}" ON "cli_sessions_v2" USING btree ("profile_id",coalesce("last_activity_at", "created_at") DESC) WHERE "cli_sessions_v2"."profile_id" IS NOT NULL;`,
      `DROP INDEX CONCURRENTLY IF EXISTS "${USER_REPO_INDEX}";`,
      `CREATE INDEX CONCURRENTLY "${USER_REPO_INDEX}" ON "agent_environment_profile_repo_bindings" USING btree ("owned_by_user_id","repo_full_name") WHERE "agent_environment_profile_repo_bindings"."owned_by_user_id" IS NOT NULL;`,
      `DROP INDEX CONCURRENTLY IF EXISTS "${ORG_REPO_INDEX}";`,
      `CREATE INDEX CONCURRENTLY "${ORG_REPO_INDEX}" ON "agent_environment_profile_repo_bindings" USING btree ("owned_by_organization_id","repo_full_name") WHERE "agent_environment_profile_repo_bindings"."owned_by_organization_id" IS NOT NULL;`,
      `DROP INDEX CONCURRENTLY IF EXISTS "${BINDING_PROFILE_INDEX}";`,
      `CREATE INDEX CONCURRENTLY "${BINDING_PROFILE_INDEX}" ON "agent_environment_profile_repo_bindings" USING btree ("profile_id");`,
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

  it('reduces structural profile-activity scan work for getProfile', () => {
    const rows: ProfileSessionRow[] = [];
    for (let session = 0; session < 10000; session++) {
      rows.push({
        profile_id: `other-profile-${session % 100}`,
        last_activity_at: 100 + session,
        created_at: 50 + session,
      });
    }
    for (let session = 0; session < 50; session++) {
      rows.push({
        profile_id: 'profile-a',
        last_activity_at: session % 2 === 0 ? 500 + session : null,
        created_at: 400 + session,
      });
    }

    const indexes = indexDefinitions(schema.cli_sessions_v2);
    const indexed = profileActivityWork(indexes, rows, 'profile-a');
    const legacyIndexes = new Map<string, DeclaredIndex>([
      [
        LEGACY_PROFILE_INDEX,
        {
          columns: [{ name: 'profile_id', order: 'asc', nulls: 'last' }],
          unique: false,
          concurrently: true,
          where: null,
        },
      ],
    ]);
    const legacy = profileActivityWork(legacyIndexes, rows, 'profile-a');
    const unindexed = profileActivityWork(new Map(), rows, 'profile-a');

    expect(indexes.get(PROFILE_ACTIVITY_INDEX)?.concurrently).toBe(true);
    expect(indexes.has(LEGACY_PROFILE_INDEX)).toBe(true);
    expect(indexed).toBe(2);
    expect(legacy).toBe(50 + 50);
    expect(indexed).toBeLessThan(legacy / 10);
    expect(unindexed).toBe(10050 + 50);
  });

  it('reduces structural owner-list and profile-cascade binding scan work', () => {
    const rows: BindingRow[] = [];
    for (let binding = 0; binding < 10000; binding++) {
      rows.push({
        profile_id: `other-profile-${binding % 100}`,
        repo_full_name: `org/repo-${binding}`,
        owned_by_user_id: `other-user-${binding % 50}`,
        owned_by_organization_id: null,
      });
    }
    for (let binding = 0; binding < 3; binding++) {
      rows.push({
        profile_id: 'profile-a',
        repo_full_name: `me/repo-${binding}`,
        owned_by_user_id: 'user-a',
        owned_by_organization_id: null,
      });
      rows.push({
        profile_id: 'profile-b',
        repo_full_name: `org-a/repo-${binding}`,
        owned_by_user_id: null,
        owned_by_organization_id: 'org-a',
      });
    }

    const indexes = indexDefinitions(schema.agent_environment_profile_repo_bindings);

    const personalList = ownerBindingListWork(indexes, rows, {
      userId: 'user-a',
      organizationId: null,
    });
    const unindexedPersonalList = ownerBindingListWork(new Map(), rows, {
      userId: 'user-a',
      organizationId: null,
    });
    expect(personalList).toBe(4);
    expect(personalList).toBeLessThan(unindexedPersonalList / 100);

    const orgList = ownerBindingListWork(indexes, rows, {
      userId: null,
      organizationId: 'org-a',
    });
    const unindexedOrgList = ownerBindingListWork(new Map(), rows, {
      userId: null,
      organizationId: 'org-a',
    });
    expect(orgList).toBe(4);
    expect(orgList).toBeLessThan(unindexedOrgList / 100);

    const cascade = profileCascadeWork(indexes, rows, 'profile-a');
    const unindexedCascade = profileCascadeWork(new Map(), rows, 'profile-a');
    expect(cascade).toBe(4);
    expect(cascade).toBeLessThan(unindexedCascade / 100);
  });
});
