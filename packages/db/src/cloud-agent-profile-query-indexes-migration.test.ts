/**
 * Guards the concurrent indexes behind the Cloud Agent profile queries:
 * `getProfile`'s last-used activity aggregation over `cli_sessions_v2` and
 * owner/profile lookups on `agent_environment_profile_repo_bindings`. Like
 * `migration-journal.test.ts` this reads generated files, schema definitions,
 * and pure row-scan simulations only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0516_cloud_agent_profile_query_indexes';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const ACTIVITY_INDEX_NAME = 'IDX_cli_sessions_v2_profile_activity';
const USER_REPO_INDEX_NAME = 'IDX_agent_env_profile_repo_bindings_user_repo';
const ORG_REPO_INDEX_NAME = 'IDX_agent_env_profile_repo_bindings_org_repo';
const PROFILE_ID_INDEX_NAME = 'IDX_agent_env_profile_repo_bindings_profile_id';

type WhereQuery = { sql: string; params: unknown[] };

function indexDefinitions(table: PgTable) {
  const config = getTableConfig(table);
  const dialect = new PgDialect();
  return new Map(
    config.indexes.map(index => {
      const where = index.config.where;
      return [
        index.config.name,
        {
          columns: index.config.columns.map(column => {
            const name = (column as { name?: unknown }).name;
            return typeof name === 'string' ? name : dialect.sqlToQuery(column as SQL).sql;
          }),
          unique: index.config.unique,
          concurrently: index.config.concurrently,
          where: where ? (dialect.sqlToQuery(where) as WhereQuery) : null,
        },
      ];
    })
  );
}

function readMigrationSql(): string {
  return fs.readFileSync(path.join(__dirname, 'migrations', MIGRATION_FILE), 'utf-8');
}

function readJournal() {
  return JSON.parse(
    fs.readFileSync(path.join(__dirname, 'migrations', 'meta', '_journal.json'), 'utf-8')
  ) as { entries: { idx: number; when: number; tag: string }[] };
}

describe('Cloud Agent profile query indexes', () => {
  it('declares the concurrent partial activity index on cli_sessions_v2', () => {
    const indexes = indexDefinitions(schema.cli_sessions_v2);

    expect(indexes.get(ACTIVITY_INDEX_NAME)).toEqual({
      columns: [
        'profile_id',
        'coalesce("cli_sessions_v2"."last_activity_at", "cli_sessions_v2"."created_at") DESC',
      ],
      unique: false,
      concurrently: true,
      where: {
        sql: `"cli_sessions_v2"."profile_id" is not null`,
        params: [],
      },
    });
  });

  it('declares the owner-leading and profile indexes on repo bindings', () => {
    const indexes = indexDefinitions(schema.agent_environment_profile_repo_bindings);

    expect(indexes.get(USER_REPO_INDEX_NAME)).toEqual({
      columns: ['owned_by_user_id', 'repo_full_name'],
      unique: false,
      concurrently: true,
      where: {
        sql: `"agent_environment_profile_repo_bindings"."owned_by_user_id" is not null`,
        params: [],
      },
    });
    expect(indexes.get(ORG_REPO_INDEX_NAME)).toEqual({
      columns: ['owned_by_organization_id', 'repo_full_name'],
      unique: false,
      concurrently: true,
      where: {
        sql: `"agent_environment_profile_repo_bindings"."owned_by_organization_id" is not null`,
        params: [],
      },
    });
    expect(indexes.get(PROFILE_ID_INDEX_NAME)).toEqual({
      columns: ['profile_id'],
      unique: false,
      concurrently: true,
      where: null,
    });
  });

  it('keeps the existing profile and repo binding indexes unchanged', () => {
    const sessionIndexes = indexDefinitions(schema.cli_sessions_v2);
    expect(sessionIndexes.get('IDX_cli_sessions_v2_profile_id')).toEqual({
      columns: ['profile_id'],
      unique: false,
      concurrently: true,
      where: null,
    });

    const bindingIndexes = indexDefinitions(schema.agent_environment_profile_repo_bindings);
    expect(bindingIndexes.get('UQ_agent_env_profile_repo_bindings_user')).toEqual({
      columns: ['repo_full_name', 'platform', 'owned_by_user_id'],
      unique: true,
      concurrently: undefined,
      where: {
        sql: `"agent_environment_profile_repo_bindings"."owned_by_user_id" is not null`,
        params: [],
      },
    });
    expect(bindingIndexes.get('UQ_agent_env_profile_repo_bindings_org')).toEqual({
      columns: ['repo_full_name', 'platform', 'owned_by_organization_id'],
      unique: true,
      concurrently: undefined,
      where: {
        sql: `"agent_environment_profile_repo_bindings"."owned_by_organization_id" is not null`,
        params: [],
      },
    });
  });

  it('links the generated snapshot and journal entry to the prevId chain', () => {
    const journal = readJournal();
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry?.idx).toBe(516);
    for (const prior of journal.entries.slice(0, entry?.idx ?? 0)) {
      expect(entry?.when).toBeGreaterThan(prior.when);
    }

    const previousSnapshot = JSON.parse(
      fs.readFileSync(path.join(__dirname, 'migrations', 'meta', '0515_snapshot.json'), 'utf-8')
    ) as { id: string };
    const snapshot = JSON.parse(
      fs.readFileSync(path.join(__dirname, 'migrations', 'meta', '0516_snapshot.json'), 'utf-8')
    ) as { prevId: string; tables: Record<string, { indexes: Record<string, unknown> }> };
    expect(snapshot.prevId).toBe(previousSnapshot.id);

    expect(snapshot.tables['public.cli_sessions_v2']?.indexes[ACTIVITY_INDEX_NAME]).toEqual({
      name: ACTIVITY_INDEX_NAME,
      columns: [
        { expression: 'profile_id', isExpression: false, asc: true, nulls: 'last' },
        {
          expression: 'coalesce("last_activity_at", "created_at") DESC',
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
      snapshot.tables['public.agent_environment_profile_repo_bindings']?.indexes;
    expect(bindingIndexes?.[USER_REPO_INDEX_NAME]).toEqual({
      name: USER_REPO_INDEX_NAME,
      columns: ['owned_by_user_id', 'repo_full_name'].map(expression => ({
        expression,
        isExpression: false,
        asc: true,
        nulls: 'last',
      })),
      isUnique: false,
      where: `"agent_environment_profile_repo_bindings"."owned_by_user_id" is not null`,
      concurrently: true,
      method: 'btree',
      with: {},
    });
    expect(bindingIndexes?.[ORG_REPO_INDEX_NAME]).toEqual({
      name: ORG_REPO_INDEX_NAME,
      columns: ['owned_by_organization_id', 'repo_full_name'].map(expression => ({
        expression,
        isExpression: false,
        asc: true,
        nulls: 'last',
      })),
      isUnique: false,
      where: `"agent_environment_profile_repo_bindings"."owned_by_organization_id" is not null`,
      concurrently: true,
      method: 'btree',
      with: {},
    });
    expect(bindingIndexes?.[PROFILE_ID_INDEX_NAME]).toEqual({
      name: PROFILE_ID_INDEX_NAME,
      columns: [
        {
          expression: 'profile_id',
          isExpression: false,
          asc: true,
          nulls: 'last',
        },
      ],
      isUnique: false,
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
      `DROP INDEX CONCURRENTLY IF EXISTS "${ACTIVITY_INDEX_NAME}";`,
      `CREATE INDEX CONCURRENTLY "${ACTIVITY_INDEX_NAME}" ON "cli_sessions_v2" USING btree ("profile_id",coalesce("last_activity_at", "created_at") DESC) WHERE "cli_sessions_v2"."profile_id" is not null;`,
      `DROP INDEX CONCURRENTLY IF EXISTS "${USER_REPO_INDEX_NAME}";`,
      `CREATE INDEX CONCURRENTLY "${USER_REPO_INDEX_NAME}" ON "agent_environment_profile_repo_bindings" USING btree ("owned_by_user_id","repo_full_name") WHERE "agent_environment_profile_repo_bindings"."owned_by_user_id" is not null;`,
      `DROP INDEX CONCURRENTLY IF EXISTS "${ORG_REPO_INDEX_NAME}";`,
      `CREATE INDEX CONCURRENTLY "${ORG_REPO_INDEX_NAME}" ON "agent_environment_profile_repo_bindings" USING btree ("owned_by_organization_id","repo_full_name") WHERE "agent_environment_profile_repo_bindings"."owned_by_organization_id" is not null;`,
      `DROP INDEX CONCURRENTLY IF EXISTS "${PROFILE_ID_INDEX_NAME}";`,
      `CREATE INDEX CONCURRENTLY "${PROFILE_ID_INDEX_NAME}" ON "agent_environment_profile_repo_bindings" USING btree ("profile_id");`,
      'RESET lock_timeout;',
      'RESET statement_timeout;',
      'BEGIN;',
    ]);

    // Strip the allowed concurrent forms; any remaining CREATE/DROP INDEX is a
    // blocking build, and no ALTER TABLE may touch either table.
    const withoutConcurrent = sql
      .replace(/DROP INDEX CONCURRENTLY IF EXISTS "[^"]+"/g, '')
      .replace(/CREATE (?:UNIQUE )?INDEX CONCURRENTLY/g, '');
    expect(withoutConcurrent).not.toMatch(/CREATE (?:UNIQUE )?INDEX\b/);
    expect(withoutConcurrent).not.toMatch(/DROP INDEX\b/);
    expect(withoutConcurrent).not.toMatch(/ALTER TABLE\b/);
    expect(sql).not.toMatch(/CREATE (?:UNIQUE )?INDEX(?! CONCURRENTLY)/);
  });

  it('turns profile last-used and owner binding reads into scoped index work', () => {
    const sessionIndexes = indexDefinitions(schema.cli_sessions_v2);
    const bindingIndexes = indexDefinitions(schema.agent_environment_profile_repo_bindings);

    const activityIndex = sessionIndexes.get(ACTIVITY_INDEX_NAME);
    expect(activityIndex?.columns).toEqual([
      'profile_id',
      'coalesce("cli_sessions_v2"."last_activity_at", "cli_sessions_v2"."created_at") DESC',
    ]);
    expect(activityIndex?.where).toEqual({
      sql: `"cli_sessions_v2"."profile_id" is not null`,
      params: [],
    });

    const userRepoIndex = bindingIndexes.get(USER_REPO_INDEX_NAME);
    expect(userRepoIndex?.columns).toEqual(['owned_by_user_id', 'repo_full_name']);
    const orgRepoIndex = bindingIndexes.get(ORG_REPO_INDEX_NAME);
    expect(orgRepoIndex?.columns).toEqual(['owned_by_organization_id', 'repo_full_name']);
    const profileIdIndex = bindingIndexes.get(PROFILE_ID_INDEX_NAME);
    expect(profileIdIndex?.columns).toEqual(['profile_id']);

    type SessionRow = {
      id: number;
      profile_id: string | null;
      last_activity_at: number | null;
      created_at: number;
    };
    const sessions: SessionRow[] = [];
    for (let i = 0; i < 5_000; i++) {
      sessions.push({
        id: i,
        profile_id: i % 10 === 0 ? 'profile-target' : `profile-${i % 17}`,
        last_activity_at: i % 3 === 0 ? i : null,
        created_at: i,
      });
    }
    sessions.push({
      id: 10_001,
      profile_id: 'profile-target',
      last_activity_at: null,
      created_at: 20_000,
    });
    sessions.push({
      id: 10_002,
      profile_id: 'profile-target',
      last_activity_at: 15_000,
      created_at: 1,
    });

    const activity = (row: SessionRow) => row.last_activity_at ?? row.created_at;

    const baselineProfileMax = (profileId: string) => {
      let inspected = 0;
      let best: number | null = null;
      for (const row of sessions) {
        if (row.profile_id !== profileId) continue;
        inspected += 1;
        const value = activity(row);
        if (best === null || value > best) best = value;
      }
      return { inspected, best };
    };

    const optimizedProfileMax = (profileId: string) => {
      // The partial composite index represents only rows with a profile_id,
      // ordered by profile_id and the coalesced activity descending.
      const indexed = sessions
        .filter(row => row.profile_id !== null)
        .sort(
          (a, b) =>
            (a.profile_id ?? '').localeCompare(b.profile_id ?? '') || activity(b) - activity(a)
        );
      let inspected = 0;
      let best: number | null = null;
      for (const row of indexed) {
        if (row.profile_id !== profileId) continue;
        inspected += 1;
        best = activity(row);
        break;
      }
      return { inspected, best };
    };

    const baselineActivity = baselineProfileMax('profile-target');
    const optimizedActivity = optimizedProfileMax('profile-target');
    expect(activityIndex?.columns[0]).toBe('profile_id');
    expect(activityIndex?.columns[1]).toBe(
      'coalesce("cli_sessions_v2"."last_activity_at", "cli_sessions_v2"."created_at") DESC'
    );
    expect(optimizedActivity.best).toBe(baselineActivity.best);
    expect(baselineActivity.best).toBe(20_000);
    expect(optimizedActivity.inspected).toBe(1);
    expect(baselineActivity.inspected).toBeGreaterThan(100);

    type BindingRow = {
      id: number;
      owned_by_user_id: string | null;
      owned_by_organization_id: string | null;
      repo_full_name: string;
      profile_id: string;
    };
    const bindings: BindingRow[] = [];
    for (let i = 0; i < 2_000; i++) {
      bindings.push({
        id: i,
        owned_by_user_id: i % 2 === 0 ? `user-${i % 50}` : null,
        owned_by_organization_id: i % 2 === 0 ? null : `org-${i % 25}`,
        repo_full_name: `${i % 10 === 0 ? 'acme' : 'other'}/repo-${i}`,
        profile_id: `profile-${i % 5}`,
      });
    }
    bindings.push(
      {
        id: 9_001,
        owned_by_user_id: 'user-target',
        owned_by_organization_id: null,
        repo_full_name: 'zeta/one',
        profile_id: 'profile-target',
      },
      {
        id: 9_002,
        owned_by_user_id: 'user-target',
        owned_by_organization_id: null,
        repo_full_name: 'alpha/two',
        profile_id: 'profile-other',
      },
      {
        id: 9_003,
        owned_by_user_id: null,
        owned_by_organization_id: 'org-target',
        repo_full_name: 'beta/three',
        profile_id: 'profile-target',
      }
    );

    const baselineUserBindings = (userId: string) => {
      let inspected = 0;
      const matches: string[] = [];
      for (const row of bindings) {
        inspected += 1;
        if (row.owned_by_user_id !== userId) continue;
        matches.push(row.repo_full_name);
      }
      return { inspected, matches: matches.sort() };
    };
    const optimizedUserBindings = (userId: string) => {
      const byOwner = new Map<string, string[]>();
      for (const row of bindings) {
        if (row.owned_by_user_id === null) continue;
        const repos = byOwner.get(row.owned_by_user_id) ?? [];
        repos.push(row.repo_full_name);
        byOwner.set(row.owned_by_user_id, repos);
      }
      const matches = (byOwner.get(userId) ?? []).sort();
      return { inspected: matches.length, matches };
    };

    const baselineUser = baselineUserBindings('user-target');
    const optimizedUser = optimizedUserBindings('user-target');
    expect(userRepoIndex?.columns[0]).toBe('owned_by_user_id');
    expect(optimizedUser.matches).toEqual(baselineUser.matches);
    expect(optimizedUser.matches).toEqual(['alpha/two', 'zeta/one']);
    expect(optimizedUser.inspected).toBe(2);
    expect(baselineUser.inspected).toBe(2_003);

    const baselineOrgBindings = (orgId: string) => {
      let inspected = 0;
      const matches: string[] = [];
      for (const row of bindings) {
        inspected += 1;
        if (row.owned_by_organization_id !== orgId) continue;
        matches.push(row.repo_full_name);
      }
      return { inspected, matches };
    };
    const optimizedOrgBindings = (orgId: string) => {
      const byOwner = new Map<string, string[]>();
      for (const row of bindings) {
        if (row.owned_by_organization_id === null) continue;
        const repos = byOwner.get(row.owned_by_organization_id) ?? [];
        repos.push(row.repo_full_name);
        byOwner.set(row.owned_by_organization_id, repos);
      }
      const matches = (byOwner.get(orgId) ?? []).sort();
      return { inspected: matches.length, matches };
    };
    const baselineOrg = baselineOrgBindings('org-target');
    const optimizedOrg = optimizedOrgBindings('org-target');
    expect(orgRepoIndex?.columns[0]).toBe('owned_by_organization_id');
    expect(optimizedOrg.matches).toEqual(baselineOrg.matches);
    expect(optimizedOrg.matches).toEqual(['beta/three']);
    expect(optimizedOrg.inspected).toBe(1);
    expect(baselineOrg.inspected).toBe(2_003);

    const baselineCascade = (profileId: string) => {
      let inspected = 0;
      const matches: number[] = [];
      for (const row of bindings) {
        inspected += 1;
        if (row.profile_id === profileId) matches.push(row.id);
      }
      return { inspected, matches };
    };
    const optimizedCascade = (profileId: string) => {
      const byProfile = new Map<string, number[]>();
      for (const row of bindings) {
        const ids = byProfile.get(row.profile_id) ?? [];
        ids.push(row.id);
        byProfile.set(row.profile_id, ids);
      }
      const matches = byProfile.get(profileId) ?? [];
      return { inspected: matches.length, matches };
    };
    const baselineCascadeResult = baselineCascade('profile-target');
    const optimizedCascadeResult = optimizedCascade('profile-target');
    expect(profileIdIndex?.columns).toEqual(['profile_id']);
    expect(optimizedCascadeResult.matches).toEqual(baselineCascadeResult.matches);
    expect(optimizedCascadeResult.matches).toContain(9_001);
    expect(optimizedCascadeResult.matches).toContain(9_003);
    expect(baselineCascadeResult.inspected).toBe(2_003);
    expect(optimizedCascadeResult.inspected).toBeLessThan(baselineCascadeResult.inspected);
  });
});
