/**
 * Guards the concurrent indexes for cloud-agent profile activity lookups and
 * repository binding ownership lookups:
 * - `IDX_cli_sessions_v2_profile_activity` on
 *   `cli_sessions_v2 (profile_id, coalesce(last_activity_at, created_at) DESC)`
 *   where `profile_id IS NOT NULL`
 * - `IDX_agent_env_profile_repo_bindings_user_repo` and
 *   `IDX_agent_env_profile_repo_bindings_org_repo` on owner + `repo_full_name`
 *   for each owner kind
 * - `IDX_agent_env_profile_repo_bindings_profile_id` on `profile_id`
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

const MIGRATION_TAG = '0508_profile_activity_and_repo_binding_indexes';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;

const PROFILE_ACTIVITY_INDEX = 'IDX_cli_sessions_v2_profile_activity';
const USER_REPO_INDEX = 'IDX_agent_env_profile_repo_bindings_user_repo';
const ORG_REPO_INDEX = 'IDX_agent_env_profile_repo_bindings_org_repo';
const PROFILE_ID_INDEX = 'IDX_agent_env_profile_repo_bindings_profile_id';

type IndexColumn = {
  name: string;
  order: string;
  nulls: string;
  isExpression: boolean;
};
type DeclaredIndex = {
  columns: IndexColumn[];
  unique: boolean;
  concurrently: boolean | undefined;
  where: string | null;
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
            isExpression: typeof columnName !== 'string',
          };
        }),
        unique: index.config.unique,
        concurrently: index.config.concurrently,
        where: where ? dialect.sqlToQuery(where).sql : null,
      },
    ]);
  }
  return new Map(entries);
}

function readMigrationSql(): string {
  return fs.readFileSync(path.join(__dirname, 'migrations', MIGRATION_FILE), 'utf-8');
}

type ProfileSessionRow = {
  profile_id: string | null;
  last_activity_at: number | null;
  created_at: number;
};

/**
 * Deterministic structural work model for `getProfile`'s
 * `max(coalesce(last_activity_at, created_at))` lookup. The partial composite
 * index answers it with one seek; without it PostgreSQL scans every session
 * row and heap-fetches each matching row for the profile.
 */
function profileLastActivityWork(
  indexes: Map<string, DeclaredIndex>,
  rows: ProfileSessionRow[],
  profileId: string
): number {
  const activityIndex = [...indexes.values()].find(
    index =>
      index.concurrently === true &&
      index.where !== null &&
      index.columns[0]?.name === 'profile_id' &&
      index.columns[1]?.name.includes('coalesce("last_activity_at", "created_at")') &&
      index.columns[1]?.name.includes('DESC')
  );
  const matching = rows.filter(row => row.profile_id === profileId);
  return activityIndex ? 1 : rows.length + matching.length * 2;
}

type BindingRow = {
  owned_by_user_id: string | null;
  owned_by_organization_id: string | null;
  repo_full_name: string;
  profile_id: string;
};

/**
 * Deterministic structural work model for `selectBindingsWithProfiles`: the
 * owner-leading index reads only the owner's rows already ordered by
 * `repo_full_name`, while a missing index scans all tenants and sorts.
 */
function bindingListWork(
  indexes: Map<string, DeclaredIndex>,
  rows: BindingRow[],
  ownerColumn: 'owned_by_user_id' | 'owned_by_organization_id',
  ownerId: string
): number {
  const ownerIndex = [...indexes.values()].find(
    index =>
      index.concurrently === true &&
      index.where !== null &&
      index.columns[0]?.name === ownerColumn &&
      index.columns[1]?.name === 'repo_full_name'
  );
  const matching = rows.filter(row => row[ownerColumn] === ownerId);
  if (ownerIndex) return matching.length;
  const sorted = [...matching].sort((a, b) => a.repo_full_name.localeCompare(b.repo_full_name));
  void sorted.length;
  return rows.length + matching.length * 3;
}

/**
 * Deterministic structural work model for deleting a profile and cascading to
 * its bindings; an index on `profile_id` avoids a full table scan.
 */
function profileDeleteWork(
  indexes: Map<string, DeclaredIndex>,
  rows: BindingRow[],
  profileId: string
): number {
  const profileIndex = [...indexes.values()].find(
    index =>
      index.concurrently === true && index.where === null && index.columns[0]?.name === 'profile_id'
  );
  const matching = rows.filter(row => row.profile_id === profileId);
  return profileIndex ? matching.length : rows.length + matching.length;
}

describe('profile activity and repo binding indexes', () => {
  it('declares the four concurrent indexes in the schema', () => {
    const cliSessions = indexDefinitions(schema.cli_sessions_v2);
    expect(cliSessions.get(PROFILE_ACTIVITY_INDEX)).toEqual({
      columns: [
        { name: 'profile_id', order: 'asc', nulls: 'last', isExpression: false },
        {
          name: 'coalesce("last_activity_at", "created_at") DESC',
          order: 'asc',
          nulls: 'last',
          isExpression: true,
        },
      ],
      unique: false,
      concurrently: true,
      where: '"cli_sessions_v2"."profile_id" is not null',
    });

    const bindings = indexDefinitions(schema.agent_environment_profile_repo_bindings);
    expect(bindings.get(USER_REPO_INDEX)).toEqual({
      columns: [
        { name: 'owned_by_user_id', order: 'asc', nulls: 'last', isExpression: false },
        { name: 'repo_full_name', order: 'asc', nulls: 'last', isExpression: false },
      ],
      unique: false,
      concurrently: true,
      where: '"agent_environment_profile_repo_bindings"."owned_by_user_id" is not null',
    });
    expect(bindings.get(ORG_REPO_INDEX)).toEqual({
      columns: [
        { name: 'owned_by_organization_id', order: 'asc', nulls: 'last', isExpression: false },
        { name: 'repo_full_name', order: 'asc', nulls: 'last', isExpression: false },
      ],
      unique: false,
      concurrently: true,
      where: '"agent_environment_profile_repo_bindings"."owned_by_organization_id" is not null',
    });
    expect(bindings.get(PROFILE_ID_INDEX)).toEqual({
      columns: [{ name: 'profile_id', order: 'asc', nulls: 'last', isExpression: false }],
      unique: false,
      concurrently: true,
      where: null,
    });
  });

  it('keeps the existing indexes, unique constraints, and check constraints unchanged', () => {
    const cliSessions = indexDefinitions(schema.cli_sessions_v2);
    expect(cliSessions.get('IDX_cli_sessions_v2_profile_id')).toEqual({
      columns: [{ name: 'profile_id', order: 'asc', nulls: 'last', isExpression: false }],
      unique: false,
      concurrently: true,
      where: null,
    });
    expect(cliSessions.get('UQ_cli_sessions_v2_public_id')).toEqual({
      columns: [{ name: 'public_id', order: 'asc', nulls: 'last', isExpression: false }],
      unique: true,
      concurrently: undefined,
      where: '"cli_sessions_v2"."public_id" is not null',
    });

    const bindings = indexDefinitions(schema.agent_environment_profile_repo_bindings);
    expect(bindings.get('UQ_agent_env_profile_repo_bindings_user')).toEqual({
      columns: [
        { name: 'repo_full_name', order: 'asc', nulls: 'last', isExpression: false },
        { name: 'platform', order: 'asc', nulls: 'last', isExpression: false },
        { name: 'owned_by_user_id', order: 'asc', nulls: 'last', isExpression: false },
      ],
      unique: true,
      concurrently: undefined,
      where: '"agent_environment_profile_repo_bindings"."owned_by_user_id" is not null',
    });
    expect(bindings.get('UQ_agent_env_profile_repo_bindings_org')).toEqual({
      columns: [
        { name: 'repo_full_name', order: 'asc', nulls: 'last', isExpression: false },
        { name: 'platform', order: 'asc', nulls: 'last', isExpression: false },
        { name: 'owned_by_organization_id', order: 'asc', nulls: 'last', isExpression: false },
      ],
      unique: true,
      concurrently: undefined,
      where: '"agent_environment_profile_repo_bindings"."owned_by_organization_id" is not null',
    });

    const tableConfig = getTableConfig(schema.agent_environment_profile_repo_bindings);
    expect(tableConfig.uniqueConstraints).toEqual([]);
    expect(tableConfig.checks.map(check => check.name)).toEqual([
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
    expect(entry.idx).toBe(508);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe('0507_container_usage_interval_instance_started_index');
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
          expression: 'coalesce("last_activity_at", "created_at") DESC',
          asc: true,
          isExpression: true,
          nulls: 'last',
        },
      ],
      isUnique: false,
      where: '"cli_sessions_v2"."profile_id" is not null',
      concurrently: true,
      method: 'btree',
      with: {},
    });
    const bindingSnapshot =
      currentSnapshot.tables['public.agent_environment_profile_repo_bindings']?.indexes ?? {};
    expect(bindingSnapshot[USER_REPO_INDEX]).toEqual({
      name: USER_REPO_INDEX,
      columns: [
        { expression: 'owned_by_user_id', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'repo_full_name', isExpression: false, asc: true, nulls: 'last' },
      ],
      isUnique: false,
      where: '"agent_environment_profile_repo_bindings"."owned_by_user_id" is not null',
      concurrently: true,
      method: 'btree',
      with: {},
    });
    expect(bindingSnapshot[ORG_REPO_INDEX]).toEqual({
      name: ORG_REPO_INDEX,
      columns: [
        { expression: 'owned_by_organization_id', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'repo_full_name', isExpression: false, asc: true, nulls: 'last' },
      ],
      isUnique: false,
      where: '"agent_environment_profile_repo_bindings"."owned_by_organization_id" is not null',
      concurrently: true,
      method: 'btree',
      with: {},
    });
    expect(bindingSnapshot[PROFILE_ID_INDEX]).toEqual({
      name: PROFILE_ID_INDEX,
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
      `DROP INDEX CONCURRENTLY IF EXISTS "${PROFILE_ID_INDEX}";`,
      `CREATE INDEX CONCURRENTLY "${PROFILE_ID_INDEX}" ON "agent_environment_profile_repo_bindings" USING btree ("profile_id");`,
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

  it('reduces structural work for profile activity, binding listing, and profile delete', () => {
    const sessionRows: ProfileSessionRow[] = [];
    for (let profile = 0; profile < 100; profile++) {
      for (let session = 0; session < 100; session++) {
        sessionRows.push({
          profile_id: `profile-${profile}`,
          last_activity_at: session * 1000,
          created_at: session * 1000 - 500,
        });
      }
    }
    const cliSessions = indexDefinitions(schema.cli_sessions_v2);
    const indexedActivity = profileLastActivityWork(cliSessions, sessionRows, 'profile-42');
    const unindexedActivity = profileLastActivityWork(new Map(), sessionRows, 'profile-42');
    expect(cliSessions.get(PROFILE_ACTIVITY_INDEX)?.concurrently).toBe(true);
    expect(indexedActivity).toBe(1);
    expect(unindexedActivity).toBe(sessionRows.length + 100 * 2);
    expect(indexedActivity).toBeLessThan(unindexedActivity / 10);

    const bindingRows: BindingRow[] = [];
    for (let owner = 0; owner < 100; owner++) {
      for (let binding = 0; binding < 100; binding++) {
        const isUser = owner % 2 === 0;
        const repoFullName = `owner-${owner}/repo-${100 - binding}`;
        bindingRows.push({
          owned_by_user_id: isUser ? `user-${owner}` : null,
          owned_by_organization_id: isUser ? null : `org-${owner}`,
          repo_full_name: repoFullName,
          profile_id: `profile-${owner}`,
        });
      }
    }
    const bindings = indexDefinitions(schema.agent_environment_profile_repo_bindings);
    const indexedUserList = bindingListWork(bindings, bindingRows, 'owned_by_user_id', 'user-42');
    const unindexedUserList = bindingListWork(
      new Map(),
      bindingRows,
      'owned_by_user_id',
      'user-42'
    );
    expect(bindings.get(USER_REPO_INDEX)?.concurrently).toBe(true);
    expect(bindings.get(ORG_REPO_INDEX)?.concurrently).toBe(true);
    expect(indexedUserList).toBe(100);
    expect(unindexedUserList).toBe(bindingRows.length + 100 * 3);
    expect(indexedUserList).toBeLessThan(unindexedUserList / 10);

    const indexedOrgList = bindingListWork(
      bindings,
      bindingRows,
      'owned_by_organization_id',
      'org-43'
    );
    const unindexedOrgList = bindingListWork(
      new Map(),
      bindingRows,
      'owned_by_organization_id',
      'org-43'
    );
    expect(indexedOrgList).toBe(100);
    expect(indexedOrgList).toBeLessThan(unindexedOrgList / 10);

    const indexedDelete = profileDeleteWork(bindings, bindingRows, 'profile-42');
    const unindexedDelete = profileDeleteWork(new Map(), bindingRows, 'profile-42');
    expect(bindings.get(PROFILE_ID_INDEX)?.concurrently).toBe(true);
    expect(indexedDelete).toBe(100);
    expect(unindexedDelete).toBe(bindingRows.length + 100);
    expect(indexedDelete).toBeLessThan(unindexedDelete / 10);
  });
});
