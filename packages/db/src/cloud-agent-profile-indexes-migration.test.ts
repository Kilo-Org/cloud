/**
 * Guards the concurrent indexes for cloud-agent profile reads and cascades:
 * - `IDX_cli_sessions_v2_profile_activity` on
 *   `cli_sessions_v2 (profile_id, coalesce(last_activity_at, created_at) DESC)`
 *   `WHERE "cli_sessions_v2"."profile_id" is not null`
 * - `IDX_agent_env_profile_repo_bindings_user_repo` on
 *   `(owned_by_user_id, repo_full_name) WHERE owned_by_user_id is not null`
 * - `IDX_agent_env_profile_repo_bindings_org_repo` on
 *   `(owned_by_organization_id, repo_full_name) WHERE owned_by_organization_id is not null`
 * - `IDX_agent_env_profile_repo_bindings_profile_id` on `(profile_id)`
 *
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

const MIGRATION_TAG = '0512_cloud_agent_profile_indexes';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const PROFILE_ACTIVITY_INDEX = 'IDX_cli_sessions_v2_profile_activity';
const USER_REPO_INDEX = 'IDX_agent_env_profile_repo_bindings_user_repo';
const ORG_REPO_INDEX = 'IDX_agent_env_profile_repo_bindings_org_repo';
const BINDING_PROFILE_INDEX = 'IDX_agent_env_profile_repo_bindings_profile_id';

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
        concurrently: index.config.concurrently ?? false,
        where: where ? dialect.sqlToQuery(where) : null,
      },
    ]);
  }
  return new Map(entries);
}

function readMigrationSql(): string {
  return fs.readFileSync(path.join(__dirname, 'migrations', MIGRATION_FILE), 'utf-8');
}

type SessionRow = {
  profile_id: string | null;
  last_activity_at: number | null;
  created_at: number;
};

type BindingRow = {
  owned_by_user_id: string | null;
  owned_by_organization_id: string | null;
  repo_full_name: string;
  profile_id: string;
};

function hasProfileActivityIndex(indexes: Map<string, DeclaredIndex>): boolean {
  const index = indexes.get(PROFILE_ACTIVITY_INDEX);
  return (
    index?.concurrently === true &&
    index.where?.sql === `"cli_sessions_v2"."profile_id" is not null` &&
    index.columns[0]?.name === 'profile_id' &&
    index.columns[1]?.name ===
      `coalesce("cli_sessions_v2"."last_activity_at", "cli_sessions_v2"."created_at") DESC`
  );
}

function hasOwnerRepoIndex(indexes: Map<string, DeclaredIndex>, ownerColumn: string): boolean {
  const name = ownerColumn === 'owned_by_user_id' ? USER_REPO_INDEX : ORG_REPO_INDEX;
  const index = indexes.get(name);
  return (
    index?.concurrently === true &&
    index.where?.sql === `"agent_environment_profile_repo_bindings"."${ownerColumn}" is not null` &&
    index.columns[0]?.name === ownerColumn &&
    index.columns[1]?.name === 'repo_full_name'
  );
}

function hasBindingProfileIndex(indexes: Map<string, DeclaredIndex>): boolean {
  const index = indexes.get(BINDING_PROFILE_INDEX);
  return index?.concurrently === true && index.columns[0]?.name === 'profile_id';
}

/**
 * Deterministic structural work model for the production readers. The
 * activity index turns the profile aggregate into an index seek; without it
 * every historical session of the profile is scanned and heap-fetched. The
 * binding owner indexes avoid scanning every tenant's bindings and the profile
 * index avoids a full scan for cascades.
 */
function profileReadWork(
  sessionIndexes: Map<string, DeclaredIndex>,
  bindingIndexes: Map<string, DeclaredIndex>,
  sessions: SessionRow[],
  bindings: BindingRow[],
  profileId: string,
  owner: { kind: 'user' | 'org'; id: string }
): number {
  const profileSessions = sessions.filter(row => row.profile_id === profileId);
  const activityWork = hasProfileActivityIndex(sessionIndexes)
    ? 1
    : sessions.length + profileSessions.length;

  const ownerColumn = owner.kind === 'user' ? 'owned_by_user_id' : 'owned_by_organization_id';
  const ownerBindings = bindings.filter(row =>
    owner.kind === 'user'
      ? row.owned_by_user_id === owner.id && row.owned_by_organization_id === null
      : row.owned_by_organization_id === owner.id && row.owned_by_user_id === null
  );
  const bindingWork = hasOwnerRepoIndex(bindingIndexes, ownerColumn)
    ? ownerBindings.length + 1
    : bindings.length * 2 + ownerBindings.length;

  const profileBindings = bindings.filter(row => row.profile_id === profileId);
  const cascadeWork = hasBindingProfileIndex(bindingIndexes)
    ? profileBindings.length + 1
    : bindings.length + profileBindings.length;

  return activityWork + bindingWork + cascadeWork;
}

function simulateLastUsedAt(rows: SessionRow[], profileId: string): number | null {
  const candidates = rows.filter(row => row.profile_id === profileId);
  if (candidates.length === 0) return null;
  return Math.max(...candidates.map(row => row.last_activity_at ?? row.created_at));
}

function simulateBindings(bindings: BindingRow[], owner: { kind: 'user' | 'org'; id: string }) {
  return bindings
    .filter(row =>
      owner.kind === 'user'
        ? row.owned_by_user_id === owner.id && row.owned_by_organization_id === null
        : row.owned_by_organization_id === owner.id && row.owned_by_user_id === null
    )
    .sort((left, right) => left.repo_full_name.localeCompare(right.repo_full_name));
}

describe('cloud-agent profile concurrent indexes', () => {
  it('declares the four concurrent indexes on their tables', () => {
    const sessionIndexes = indexDefinitions(schema.cli_sessions_v2);
    expect(sessionIndexes.get(PROFILE_ACTIVITY_INDEX)).toEqual({
      columns: [
        { name: 'profile_id', order: 'asc', nulls: 'last' },
        {
          name: `coalesce("cli_sessions_v2"."last_activity_at", "cli_sessions_v2"."created_at") DESC`,
          order: 'asc',
          nulls: 'last',
        },
      ],
      unique: false,
      concurrently: true,
      where: {
        sql: `"cli_sessions_v2"."profile_id" is not null`,
        params: [],
      },
    });

    const bindingIndexes = indexDefinitions(schema.agent_environment_profile_repo_bindings);
    expect(bindingIndexes.get(USER_REPO_INDEX)).toEqual({
      columns: [
        { name: 'owned_by_user_id', order: 'asc', nulls: 'last' },
        { name: 'repo_full_name', order: 'asc', nulls: 'last' },
      ],
      unique: false,
      concurrently: true,
      where: {
        sql: `"agent_environment_profile_repo_bindings"."owned_by_user_id" is not null`,
        params: [],
      },
    });
    expect(bindingIndexes.get(ORG_REPO_INDEX)).toEqual({
      columns: [
        { name: 'owned_by_organization_id', order: 'asc', nulls: 'last' },
        { name: 'repo_full_name', order: 'asc', nulls: 'last' },
      ],
      unique: false,
      concurrently: true,
      where: {
        sql: `"agent_environment_profile_repo_bindings"."owned_by_organization_id" is not null`,
        params: [],
      },
    });
    expect(bindingIndexes.get(BINDING_PROFILE_INDEX)).toEqual({
      columns: [{ name: 'profile_id', order: 'asc', nulls: 'last' }],
      unique: false,
      concurrently: true,
      where: null,
    });
  });

  it('keeps existing indexes, unique constraints, primary keys, and foreign keys unchanged', () => {
    const sessionIndexes = indexDefinitions(schema.cli_sessions_v2);
    expect([...sessionIndexes.keys()]).toEqual([
      'IDX_cli_sessions_v2_parent_session_id_kilo_user_id',
      'IDX_cli_sessions_v2_profile_id',
      PROFILE_ACTIVITY_INDEX,
      'UQ_cli_sessions_v2_public_id',
      'UQ_cli_sessions_v2_cloud_agent_session_id',
      'IDX_cli_sessions_v2_organization_id',
      'IDX_cli_sessions_v2_user_updated',
      'IDX_cli_sessions_v2_user_activity',
      'IDX_cli_sessions_v2_briefing_activity',
      'IDX_cli_sessions_v2_user_created',
      'IDX_cli_sessions_v2_user_worktree_updated',
      'IDX_cli_sessions_v2_workspace_activity',
      'IDX_cli_sessions_v2_workspace_active',
      'cli_sessions_v2_git_url_branch_idx',
      'IDX_cli_sessions_v2_git_url_pr_number',
      'IDX_cli_sessions_v2_live_roster_active',
    ]);
    expect(sessionIndexes.get('IDX_cli_sessions_v2_profile_id')).toEqual({
      columns: [{ name: 'profile_id', order: 'asc', nulls: 'last' }],
      unique: false,
      concurrently: true,
      where: null,
    });

    const sessionConfig = getTableConfig(schema.cli_sessions_v2);
    expect(sessionConfig.primaryKeys.map(key => key.columns.map(column => column.name))).toEqual([
      ['session_id', 'kilo_user_id'],
    ]);
    expect(sessionConfig.foreignKeys.map(key => key.getName()).sort()).toEqual([
      'cli_sessions_v2_kilo_user_id_kilocode_users_id_fk',
      'cli_sessions_v2_organization_id_organizations_id_fk',
      'cli_sessions_v2_parent_session_id_kilo_user_id_fk',
      'cli_sessions_v2_profile_id_agent_environment_profiles_id_fk',
    ]);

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
      concurrently: false,
      where: {
        sql: `"agent_environment_profile_repo_bindings"."owned_by_user_id" is not null`,
        params: [],
      },
    });
    expect(bindingIndexes.get('UQ_agent_env_profile_repo_bindings_org')).toEqual({
      columns: [
        { name: 'repo_full_name', order: 'asc', nulls: 'last' },
        { name: 'platform', order: 'asc', nulls: 'last' },
        { name: 'owned_by_organization_id', order: 'asc', nulls: 'last' },
      ],
      unique: true,
      concurrently: false,
      where: {
        sql: `"agent_environment_profile_repo_bindings"."owned_by_organization_id" is not null`,
        params: [],
      },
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
    expect(entry.idx).toBe(512);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe('0511_blocked_openai_identities');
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

    expect(
      currentSnapshot.tables['public.cli_sessions_v2']?.indexes[PROFILE_ACTIVITY_INDEX]
    ).toEqual({
      name: PROFILE_ACTIVITY_INDEX,
      columns: [
        { expression: 'profile_id', isExpression: false, asc: true, nulls: 'last' },
        {
          expression: `coalesce("last_activity_at", "created_at") DESC`,
          isExpression: true,
          asc: true,
          nulls: 'last',
        },
      ],
      isUnique: false,
      where: `"cli_sessions_v2"."profile_id" is not null`,
      concurrently: true,
      method: 'btree',
      with: {},
    });

    const bindingIndexes =
      currentSnapshot.tables['public.agent_environment_profile_repo_bindings']?.indexes;
    expect(bindingIndexes?.[USER_REPO_INDEX]).toEqual({
      name: USER_REPO_INDEX,
      columns: [
        { expression: 'owned_by_user_id', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'repo_full_name', isExpression: false, asc: true, nulls: 'last' },
      ],
      isUnique: false,
      where: `"agent_environment_profile_repo_bindings"."owned_by_user_id" is not null`,
      concurrently: true,
      method: 'btree',
      with: {},
    });
    expect(bindingIndexes?.[ORG_REPO_INDEX]).toEqual({
      name: ORG_REPO_INDEX,
      columns: [
        { expression: 'owned_by_organization_id', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'repo_full_name', isExpression: false, asc: true, nulls: 'last' },
      ],
      isUnique: false,
      where: `"agent_environment_profile_repo_bindings"."owned_by_organization_id" is not null`,
      concurrently: true,
      method: 'btree',
      with: {},
    });
    expect(bindingIndexes?.[BINDING_PROFILE_INDEX]).toEqual({
      name: BINDING_PROFILE_INDEX,
      columns: [{ expression: 'profile_id', isExpression: false, asc: true, nulls: 'last' }],
      isUnique: false,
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
      `DROP INDEX CONCURRENTLY IF EXISTS "${PROFILE_ACTIVITY_INDEX}";`,
      `CREATE INDEX CONCURRENTLY "${PROFILE_ACTIVITY_INDEX}" ON "cli_sessions_v2" USING btree ("profile_id",coalesce("last_activity_at", "created_at") DESC) WHERE "cli_sessions_v2"."profile_id" is not null;`,
      `DROP INDEX CONCURRENTLY IF EXISTS "${USER_REPO_INDEX}";`,
      `CREATE INDEX CONCURRENTLY "${USER_REPO_INDEX}" ON "agent_environment_profile_repo_bindings" USING btree ("owned_by_user_id","repo_full_name") WHERE "agent_environment_profile_repo_bindings"."owned_by_user_id" is not null;`,
      `DROP INDEX CONCURRENTLY IF EXISTS "${ORG_REPO_INDEX}";`,
      `CREATE INDEX CONCURRENTLY "${ORG_REPO_INDEX}" ON "agent_environment_profile_repo_bindings" USING btree ("owned_by_organization_id","repo_full_name") WHERE "agent_environment_profile_repo_bindings"."owned_by_organization_id" is not null;`,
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

  it('matches the production cloud-agent profile queries that use these indexes', () => {
    const root = path.join(__dirname, '..', '..', '..');
    const profileSource = fs.readFileSync(
      path.join(root, 'packages/cloud-agent-profile/src/profile-service.ts'),
      'utf-8'
    );
    expect(profileSource).toContain(
      'max(coalesce(${cli_sessions_v2.last_activity_at}, ${cli_sessions_v2.created_at}))'
    );
    expect(profileSource).toContain('eq(cli_sessions_v2.profile_id, profileId)');

    const bindingSource = fs.readFileSync(
      path.join(root, 'packages/cloud-agent-profile/src/repo-binding-db.ts'),
      'utf-8'
    );
    const selectBindingsStart = bindingSource.indexOf(
      'export async function selectBindingsWithProfiles'
    );
    expect(selectBindingsStart).toBeGreaterThan(-1);
    const selectBindingsSource = bindingSource.slice(selectBindingsStart);
    expect(selectBindingsSource).toContain('.where(buildBindingOwnerCondition(owner))');
    expect(selectBindingsSource).toContain(
      'orderBy(agent_environment_profile_repo_bindings.repo_full_name)'
    );

    const ownerConditionStart = bindingSource.indexOf('function buildBindingOwnerCondition');
    const ownerConditionEnd = bindingSource.indexOf('function ownerColumns', ownerConditionStart);
    expect(ownerConditionStart).toBeGreaterThan(-1);
    expect(ownerConditionEnd).toBeGreaterThan(ownerConditionStart);
    const ownerConditionSource = bindingSource.slice(ownerConditionStart, ownerConditionEnd);
    expect(ownerConditionSource).toContain('owned_by_user_id');
    expect(ownerConditionSource).toContain('owned_by_organization_id');
    expect(ownerConditionSource).toContain('IS NULL');
  });

  it('reduces structural profile and binding work and preserves query edge cases', () => {
    const sessions: SessionRow[] = [];
    for (let index = 0; index < 10000; index++) {
      sessions.push({
        profile_id: 'profile-a',
        last_activity_at: index % 2 === 0 ? 100 + index : null,
        created_at: 50 + index,
      });
    }
    sessions.push({ profile_id: 'profile-b', last_activity_at: 999999, created_at: 1 });
    sessions.push({ profile_id: null, last_activity_at: 999999, created_at: 2 });

    const bindings: BindingRow[] = [];
    for (let index = 0; index < 10000; index++) {
      bindings.push({
        owned_by_user_id: `user-${index % 500}`,
        owned_by_organization_id: null,
        repo_full_name: `user-repo-${index}`,
        profile_id: index < 100 ? 'profile-a' : `profile-${index % 100}`,
      });
      bindings.push({
        owned_by_user_id: null,
        owned_by_organization_id: `org-${index % 500}`,
        repo_full_name: `org-repo-${index}`,
        profile_id: index < 100 ? 'profile-a' : `profile-${index % 100}`,
      });
    }

    const sessionIndexes = indexDefinitions(schema.cli_sessions_v2);
    const bindingIndexes = indexDefinitions(schema.agent_environment_profile_repo_bindings);
    const indexed = profileReadWork(
      sessionIndexes,
      bindingIndexes,
      sessions,
      bindings,
      'profile-a',
      { kind: 'user', id: 'user-0' }
    );
    const unindexed = profileReadWork(new Map(), new Map(), sessions, bindings, 'profile-a', {
      kind: 'user',
      id: 'user-0',
    });

    expect(hasProfileActivityIndex(sessionIndexes)).toBe(true);
    expect(hasOwnerRepoIndex(bindingIndexes, 'owned_by_user_id')).toBe(true);
    expect(hasOwnerRepoIndex(bindingIndexes, 'owned_by_organization_id')).toBe(true);
    expect(hasBindingProfileIndex(bindingIndexes)).toBe(true);

    // activity seek (1) + 20 owner bindings ordered by index (21) + 200
    // profile bindings for cascade (201).
    expect(indexed).toBe(223);
    expect(indexed).toBeLessThan(unindexed / 100);

    // Edge cases: missing profile returns null, null activity falls back to
    // created_at, null profile_id rows are excluded, and owners stay isolated.
    expect(simulateLastUsedAt(sessions, 'profile-missing')).toBeNull();
    expect(
      simulateLastUsedAt([{ profile_id: 'p', last_activity_at: null, created_at: 42 }], 'p')
    ).toBe(42);
    expect(simulateLastUsedAt(sessions, 'profile-a')).toBe(100 + 9998);

    const userBindings = simulateBindings(bindings, { kind: 'user', id: 'user-0' });
    expect(userBindings).toHaveLength(20);
    expect(
      userBindings.every(
        row => row.owned_by_user_id === 'user-0' && row.owned_by_organization_id === null
      )
    ).toBe(true);
    const orgBindings = simulateBindings(bindings, { kind: 'org', id: 'org-0' });
    expect(orgBindings).toHaveLength(20);
    expect(
      orgBindings.every(
        row => row.owned_by_organization_id === 'org-0' && row.owned_by_user_id === null
      )
    ).toBe(true);
    expect(simulateBindings(bindings, { kind: 'user', id: 'user-missing' })).toEqual([]);
  });
});
