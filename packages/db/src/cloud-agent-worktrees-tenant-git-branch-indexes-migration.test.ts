/**
 * Guards the concurrent tenant-scoped live partial indexes that back the
 * pull_request webhook workspace branch lookup on cloud_agent_worktrees:
 * - `IDX_cloud_agent_worktrees_org_git_url_branch_live` for organization
 *   installations.
 * - `IDX_cloud_agent_worktrees_user_git_url_branch_live` for personal
 *   installations.
 * Reads generated files and schema definitions only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import * as schema from './schema';
import {
  declaredIndexDefinitions,
  getPendingSchemaDiff,
  readMigrationJournal,
  readMigrationSql,
  readSnapshot,
} from './__tests__/migration-test-helpers';

const MIGRATION_TAG = '0606_cloud_agent_worktrees_tenant_git_branch_indexes';
const ORG_INDEX = 'IDX_cloud_agent_worktrees_org_git_url_branch_live';
const USER_INDEX = 'IDX_cloud_agent_worktrees_user_git_url_branch_live';
const LEGACY_INDEX = 'IDX_cloud_agent_worktrees_git_url_branch';
const ORG_WHERE =
  '"cloud_agent_worktrees"."organization_id" IS NOT NULL AND "cloud_agent_worktrees"."git_url" IS NOT NULL AND "cloud_agent_worktrees"."git_branch" IS NOT NULL AND "cloud_agent_worktrees"."deletion_started_at" IS NULL';
const USER_WHERE =
  '"cloud_agent_worktrees"."organization_id" IS NULL AND "cloud_agent_worktrees"."git_url" IS NOT NULL AND "cloud_agent_worktrees"."git_branch" IS NOT NULL AND "cloud_agent_worktrees"."deletion_started_at" IS NULL';
const LEGACY_WHERE = '"cloud_agent_worktrees"."git_branch" is not null';

type WorktreeRow = {
  worktree_id: string;
  kilo_user_id: string;
  organization_id: string | null;
  git_url: string | null;
  git_branch: string | null;
  deletion_started_at: string | null;
  deletion_completed_at: string | null;
};

type DeclaredIndexMap = ReturnType<typeof declaredIndexDefinitions>;

function hasOrgBranchIndex(indexes: DeclaredIndexMap): boolean {
  const index = indexes.get(ORG_INDEX);
  return (
    index?.concurrently === true &&
    index.where?.sql === ORG_WHERE &&
    index.columns.join(',') === 'organization_id,git_url,git_branch'
  );
}

function hasUserBranchIndex(indexes: DeclaredIndexMap): boolean {
  const index = indexes.get(USER_INDEX);
  return (
    index?.concurrently === true &&
    index.where?.sql === USER_WHERE &&
    index.columns.join(',') === 'kilo_user_id,git_url,git_branch'
  );
}

/**
 * Deterministic structural work model for `hasCloudAgentWorkspaceOnBranch`.
 * The legacy index only keys on (git_url, git_branch), so it returns every
 * tenant's, in-flight deletion's, and tombstoned row sharing the branch. The
 * tenant-scoped live partial index returns only live rows for the tenant.
 */
function branchLookupWork(
  indexes: DeclaredIndexMap,
  rows: WorktreeRow[],
  query: {
    git_url: string | null;
    git_branch: string;
    owner: { kilo_user_id: string; organization_id: string | null };
  }
): number {
  const legacy = rows.filter(
    row =>
      row.git_branch !== null &&
      row.git_url === query.git_url &&
      row.git_branch === query.git_branch
  );
  if (query.owner.organization_id !== null) {
    if (!hasOrgBranchIndex(indexes)) return legacy.length;
    return rows.filter(
      row =>
        row.organization_id === query.owner.organization_id &&
        row.git_url === query.git_url &&
        row.git_branch === query.git_branch &&
        row.deletion_started_at === null
    ).length;
  }
  if (!hasUserBranchIndex(indexes)) return legacy.length;
  return rows.filter(
    row =>
      row.organization_id === null &&
      row.kilo_user_id === query.owner.kilo_user_id &&
      row.git_url === query.git_url &&
      row.git_branch === query.git_branch &&
      row.deletion_started_at === null
  ).length;
}

function buildRows(): WorktreeRow[] {
  const rows: WorktreeRow[] = [];
  const gitUrl = 'https://github.com/acme/repo';
  const gitBranch = 'feature/perf';
  // Cross-tenant live rows on the same repository/branch dominate the table.
  for (let index = 0; index < 1000; index++) {
    rows.push({
      worktree_id: `org-other-${index}`,
      kilo_user_id: `other-user-${index}`,
      organization_id: `other-org-${index}`,
      git_url: gitUrl,
      git_branch: gitBranch,
      deletion_started_at: null,
      deletion_completed_at: null,
    });
  }
  for (let index = 0; index < 1000; index++) {
    rows.push({
      worktree_id: `personal-other-${index}`,
      kilo_user_id: `other-personal-${index}`,
      organization_id: null,
      git_url: gitUrl,
      git_branch: gitBranch,
      deletion_started_at: null,
      deletion_completed_at: null,
    });
  }
  // In-flight deletions and permanent tombstones for the target owner.
  for (let index = 0; index < 500; index++) {
    rows.push({
      worktree_id: `org-inflight-${index}`,
      kilo_user_id: 'member-a',
      organization_id: 'org-1',
      git_url: gitUrl,
      git_branch: gitBranch,
      deletion_started_at: '2026-01-01',
      deletion_completed_at: null,
    });
    rows.push({
      worktree_id: `org-tombstone-${index}`,
      kilo_user_id: 'member-a',
      organization_id: 'org-1',
      git_url: gitUrl,
      git_branch: gitBranch,
      deletion_started_at: '2025-12-01',
      deletion_completed_at: '2025-12-02',
    });
    rows.push({
      worktree_id: `user-tombstone-${index}`,
      kilo_user_id: 'user-a',
      organization_id: null,
      git_url: gitUrl,
      git_branch: gitBranch,
      deletion_started_at: '2025-12-01',
      deletion_completed_at: '2025-12-02',
    });
  }
  // Null git_url rows sharing the branch are excluded by the partial predicate.
  for (let index = 0; index < 100; index++) {
    rows.push({
      worktree_id: `org-null-url-${index}`,
      kilo_user_id: 'member-a',
      organization_id: 'org-1',
      git_url: null,
      git_branch: gitBranch,
      deletion_started_at: null,
      deletion_completed_at: null,
    });
  }
  // The single live matching row for each target owner.
  rows.push({
    worktree_id: 'org-live',
    kilo_user_id: 'member-a',
    organization_id: 'org-1',
    git_url: gitUrl,
    git_branch: gitBranch,
    deletion_started_at: null,
    deletion_completed_at: null,
  });
  rows.push({
    worktree_id: 'user-live',
    kilo_user_id: 'user-a',
    organization_id: null,
    git_url: gitUrl,
    git_branch: gitBranch,
    deletion_started_at: null,
    deletion_completed_at: null,
  });
  return rows;
}

describe('cloud_agent_worktrees tenant git branch indexes migration', () => {
  it('declares the tenant-scoped live partial indexes as concurrent', () => {
    const indexes = declaredIndexDefinitions(schema.cloud_agent_worktrees);

    expect(indexes.get(ORG_INDEX)).toEqual({
      columns: ['organization_id', 'git_url', 'git_branch'],
      unique: false,
      concurrently: true,
      method: 'btree',
      where: { sql: ORG_WHERE, params: [] },
    });
    expect(indexes.get(USER_INDEX)).toEqual({
      columns: ['kilo_user_id', 'git_url', 'git_branch'],
      unique: false,
      concurrently: true,
      method: 'btree',
      where: { sql: USER_WHERE, params: [] },
    });
  });

  it('preserves the existing git_url_branch index and identifier lengths', () => {
    const indexes = declaredIndexDefinitions(schema.cloud_agent_worktrees);
    expect(indexes.get(LEGACY_INDEX)).toEqual({
      columns: ['git_url', 'git_branch'],
      unique: false,
      concurrently: true,
      method: 'btree',
      where: { sql: LEGACY_WHERE, params: [] },
    });
    expect(Buffer.byteLength(ORG_INDEX, 'utf8')).toBeLessThanOrEqual(63);
    expect(Buffer.byteLength(USER_INDEX, 'utf8')).toBeLessThanOrEqual(63);
    expect([...indexes.keys()].slice(-3)).toEqual([LEGACY_INDEX, ORG_INDEX, USER_INDEX]);
  });

  it('chains the journal and snapshot and has no pending schema diff', async () => {
    const journal = readMigrationJournal();
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(606);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    expect(previous).toMatchObject({
      idx: 605,
      tag: '0605_platform_integrations_github_lookup_indexes',
    });
    if (!previous) throw new Error('missing previous journal entry');
    expect(entry.when).toBeGreaterThan(previous.when);

    const previousSnapshot = readSnapshot(previous.idx);
    const snapshot = readSnapshot(entry.idx);
    expect(snapshot.id).toBe('00000000-0000-4000-8000-000000000606');
    expect(snapshot.prevId).toBe(previousSnapshot.id);
    const indexes = snapshot.tables['public.cloud_agent_worktrees']?.indexes;
    expect(indexes?.[ORG_INDEX]).toMatchObject({
      name: ORG_INDEX,
      isUnique: false,
      where: ORG_WHERE,
      concurrently: true,
    });
    expect(indexes?.[USER_INDEX]).toMatchObject({
      name: USER_INDEX,
      isUnique: false,
      where: USER_WHERE,
      concurrently: true,
    });

    await expect(getPendingSchemaDiff()).resolves.toEqual([]);
  });

  it('builds concurrent indexes retry-safely with no blocking DDL', () => {
    const sql = readMigrationSql(MIGRATION_TAG);
    const tokens = sql.split('--> statement-breakpoint').map(token => token.trim());
    expect(tokens).toEqual([
      'COMMIT;',
      'SET statement_timeout = 0;',
      'SET lock_timeout = 0;',
      `DROP INDEX CONCURRENTLY IF EXISTS "${ORG_INDEX}";`,
      `CREATE INDEX CONCURRENTLY "${ORG_INDEX}" ON "cloud_agent_worktrees" USING btree ("organization_id","git_url","git_branch") WHERE ${ORG_WHERE};`,
      `DROP INDEX CONCURRENTLY IF EXISTS "${USER_INDEX}";`,
      `CREATE INDEX CONCURRENTLY "${USER_INDEX}" ON "cloud_agent_worktrees" USING btree ("kilo_user_id","git_url","git_branch") WHERE ${USER_WHERE};`,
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

  it('reduces structural branch-lookup work for org and personal owners', () => {
    const indexes = declaredIndexDefinitions(schema.cloud_agent_worktrees);
    const rows = buildRows();
    const gitUrl = 'https://github.com/acme/repo';
    const query = { git_url: gitUrl, git_branch: 'feature/perf' };

    const organization = { kilo_user_id: 'member-a', organization_id: 'org-1' };
    const orgScoped = branchLookupWork(indexes, rows, { ...query, owner: organization });
    const orgLegacy = branchLookupWork(new Map(), rows, { ...query, owner: organization });
    expect(orgScoped).toBeLessThan(orgLegacy / 100);
    expect(orgScoped).toBe(1);

    const personal = { kilo_user_id: 'user-a', organization_id: null };
    const userScoped = branchLookupWork(indexes, rows, { ...query, owner: personal });
    const userLegacy = branchLookupWork(new Map(), rows, { ...query, owner: personal });
    expect(userScoped).toBeLessThan(userLegacy / 100);
    expect(userScoped).toBe(1);
  });
});
