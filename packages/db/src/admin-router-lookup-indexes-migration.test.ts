/**
 * Guards the concurrent lookup indexes added for admin query paths:
 * - `IDX_claude_billing_connections_connection_id`
 * - `IDX_kilocode_users_blocked_reason_covering`
 * - `IDX_code_indexing_manifest_org_project_path_created`
 * - `IDX_code_indexing_manifest_org_project_branch_created`
 *
 * Like `migration-journal.test.ts` this reads generated files, schema
 * definitions, and pure structural work-count models only, so it runs without a
 * database.
 */
import { describe, expect, it } from '@jest/globals';
import { getTableConfig } from 'drizzle-orm/pg-core';
import * as schema from './schema';
import {
  declaredIndexDefinitions,
  getPendingSchemaDiff,
  readMigrationJournal,
  readMigrationSql,
  readSnapshot,
  type DeclaredIndex,
} from './__tests__/migration-test-helpers';

const MIGRATION_TAG = '0630_admin_router_lookup_indexes';
const PREVIOUS_TAG = '0629_agent_briefing_snapshots_generation_id_index';
const PREVIOUS_WHEN = 1798482464954;

const CLAUDE_INDEX = 'IDX_claude_billing_connections_connection_id';
const USERS_INDEX = 'IDX_kilocode_users_blocked_reason_covering';
const MANIFEST_PATH_INDEX = 'IDX_code_indexing_manifest_org_project_path_created';
const MANIFEST_BRANCH_INDEX = 'IDX_code_indexing_manifest_org_project_branch_created';

type SnapshotIndex = {
  name: string;
  columns: { expression: string; isExpression: boolean; asc: boolean; nulls: string }[];
  isUnique: boolean;
  where?: string;
  concurrently: boolean;
  method: string;
  with: Record<string, unknown>;
};

function ascending(column: string) {
  return { expression: column, isExpression: false, asc: true, nulls: 'last' };
}

function hasExactColumns(index: DeclaredIndex | undefined, columns: string[]): boolean {
  return index?.columns.join(',') === columns.join(',');
}

describe('admin router lookup indexes migration', () => {
  it('declares the four non-unique concurrent lookup indexes', () => {
    const claude = declaredIndexDefinitions(schema.claude_billing_connections).get(CLAUDE_INDEX);
    expect(claude).toEqual({
      columns: ['connection_id'],
      unique: false,
      concurrently: true,
      method: 'btree',
      where: {
        sql: `"claude_billing_connections"."connection_id" IS NOT NULL`,
        params: [],
      },
    });

    const users = declaredIndexDefinitions(schema.kilocode_users).get(USERS_INDEX);
    expect(users).toEqual({
      columns: ['blocked_reason', 'blocked_by_kilo_user_id', 'blocked_at', 'updated_at'],
      unique: false,
      concurrently: true,
      method: 'btree',
      where: {
        sql: `"kilocode_users"."blocked_reason" IS NOT NULL`,
        params: [],
      },
    });

    const manifest = declaredIndexDefinitions(schema.code_indexing_manifest);
    expect(manifest.get(MANIFEST_PATH_INDEX)).toEqual({
      columns: ['organization_id', 'project_id', 'file_path', 'created_at'],
      unique: false,
      concurrently: true,
      method: 'btree',
      where: null,
    });
    expect(manifest.get(MANIFEST_BRANCH_INDEX)).toEqual({
      columns: ['organization_id', 'project_id', 'git_branch', 'created_at'],
      unique: false,
      concurrently: true,
      method: 'btree',
      where: null,
    });
  });

  it('keeps existing constraints and indexes unchanged', () => {
    const claudeConfig = getTableConfig(schema.claude_billing_connections);
    expect(claudeConfig.uniqueConstraints.map(constraint => constraint.name)).toEqual([
      'UQ_claude_billing_connections_user_profile_id',
    ]);
    expect(claudeConfig.checks.map(constraint => constraint.name)).toEqual([
      'claude_billing_connections_status_check',
      'claude_billing_connections_owner_check',
    ]);
    const claudeIndexes = declaredIndexDefinitions(schema.claude_billing_connections);
    expect(claudeIndexes.get('IDX_claude_billing_connections_created_by_removed')).toEqual({
      columns: ['created_by'],
      unique: false,
      concurrently: true,
      method: 'btree',
      where: {
        sql: `"claude_billing_connections"."status" = 'removed'`,
        params: [],
      },
    });
    expect(claudeIndexes.get('IDX_claude_billing_connections_kilo_user_org')).toBeDefined();
    expect(claudeIndexes.get('IDX_claude_billing_connections_org_kilo_user')).toBeDefined();

    const userIndexes = declaredIndexDefinitions(schema.kilocode_users);
    expect(userIndexes.get('IDX_kilocode_users_blocked_reason')).toEqual({
      columns: ['blocked_reason'],
      unique: false,
      concurrently: true,
      method: 'btree',
      where: {
        sql: `"kilocode_users"."blocked_reason" IS NOT NULL`,
        params: [],
      },
    });
    expect(userIndexes.get('IDX_kilocode_users_blocked_at')).toBeDefined();
    expect(userIndexes.get('IDX_kilocode_users_blocked_by_kilo_user_id')).toBeDefined();

    const manifestIndexes = declaredIndexDefinitions(schema.code_indexing_manifest);
    expect(manifestIndexes.get('IDX_code_indexing_manifest_org_project_branch_path_hash')).toEqual({
      columns: [
        'organization_id',
        'project_id',
        'git_branch',
        'file_path',
        'file_hash',
        'total_lines',
        'total_ai_lines',
      ],
      unique: false,
      concurrently: true,
      method: 'btree',
      where: null,
    });
    const manifestConstraints = getTableConfig(schema.code_indexing_manifest).uniqueConstraints;
    expect(manifestConstraints.map(constraint => constraint.name)).toEqual([
      'UQ_code_indexing_manifest_org_user_project_hash_branch',
    ]);
  });

  it('links the snapshot and journal entry to the prevId chain', () => {
    const journal = readMigrationJournal();
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(630);
    expect(entry.when).toBeGreaterThan(PREVIOUS_WHEN);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe(PREVIOUS_TAG);
    for (const earlier of journal.entries.slice(0, journal.entries.indexOf(entry))) {
      expect(entry.when).toBeGreaterThan(earlier.when);
    }

    const previousSnapshot = readSnapshot<SnapshotIndex>(previous.idx);
    const currentSnapshot = readSnapshot<SnapshotIndex>(entry.idx);
    expect(currentSnapshot.prevId).toBe(previousSnapshot.id);

    const claude = currentSnapshot.tables['public.claude_billing_connections']?.indexes;
    expect(claude?.[CLAUDE_INDEX]).toEqual({
      name: CLAUDE_INDEX,
      columns: [ascending('connection_id')],
      isUnique: false,
      where: `"claude_billing_connections"."connection_id" IS NOT NULL`,
      concurrently: true,
      method: 'btree',
      with: {},
    });

    const users = currentSnapshot.tables['public.kilocode_users']?.indexes;
    expect(users?.[USERS_INDEX]).toEqual({
      name: USERS_INDEX,
      columns: [
        ascending('blocked_reason'),
        ascending('blocked_by_kilo_user_id'),
        ascending('blocked_at'),
        ascending('updated_at'),
      ],
      isUnique: false,
      where: `"kilocode_users"."blocked_reason" IS NOT NULL`,
      concurrently: true,
      method: 'btree',
      with: {},
    });

    const manifest = currentSnapshot.tables['public.code_indexing_manifest']?.indexes;
    expect(manifest?.[MANIFEST_PATH_INDEX]).toEqual({
      name: MANIFEST_PATH_INDEX,
      columns: [
        ascending('organization_id'),
        ascending('project_id'),
        ascending('file_path'),
        ascending('created_at'),
      ],
      isUnique: false,
      concurrently: true,
      method: 'btree',
      with: {},
    });
    expect(manifest?.[MANIFEST_BRANCH_INDEX]).toEqual({
      name: MANIFEST_BRANCH_INDEX,
      columns: [
        ascending('organization_id'),
        ascending('project_id'),
        ascending('git_branch'),
        ascending('created_at'),
      ],
      isUnique: false,
      concurrently: true,
      method: 'btree',
      with: {},
    });
  });

  it('has no pending schema diff against the latest migration snapshot', async () => {
    const journal = readMigrationJournal();
    expect(journal.entries.some(entry => entry.tag === MIGRATION_TAG)).toBe(true);
    expect(await getPendingSchemaDiff(journal)).toEqual([]);
  });

  it('breaks out retry-safe concurrent index builds with no blocking DDL', () => {
    const sql = readMigrationSql(MIGRATION_TAG);
    const tokens = sql.split('--> statement-breakpoint').map(token => token.trim());
    expect(tokens).toEqual([
      'COMMIT;',
      'SET statement_timeout = 0;',
      'SET lock_timeout = 0;',
      `DROP INDEX CONCURRENTLY IF EXISTS "${CLAUDE_INDEX}";`,
      `CREATE INDEX CONCURRENTLY "${CLAUDE_INDEX}" ON "claude_billing_connections" USING btree ("connection_id") WHERE "claude_billing_connections"."connection_id" IS NOT NULL;`,
      `DROP INDEX CONCURRENTLY IF EXISTS "${USERS_INDEX}";`,
      `CREATE INDEX CONCURRENTLY "${USERS_INDEX}" ON "kilocode_users" USING btree ("blocked_reason","blocked_by_kilo_user_id","blocked_at","updated_at") WHERE "kilocode_users"."blocked_reason" IS NOT NULL;`,
      `DROP INDEX CONCURRENTLY IF EXISTS "${MANIFEST_PATH_INDEX}";`,
      `CREATE INDEX CONCURRENTLY "${MANIFEST_PATH_INDEX}" ON "code_indexing_manifest" USING btree ("organization_id","project_id","file_path","created_at");`,
      `DROP INDEX CONCURRENTLY IF EXISTS "${MANIFEST_BRANCH_INDEX}";`,
      `CREATE INDEX CONCURRENTLY "${MANIFEST_BRANCH_INDEX}" ON "code_indexing_manifest" USING btree ("organization_id","project_id","git_branch","created_at");`,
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
  });

  it('reduces structural work for Claude billing connection lookups', () => {
    type Row = { id: number; connection_id: string | null };
    const rows: Row[] = [];
    for (let i = 0; i < 2_000; i++) {
      rows.push({ id: i, connection_id: i % 4 === 0 ? null : `ocon_other_${i}` });
    }
    rows.push({ id: 9_001, connection_id: 'ocon_target' });
    const target = 'ocon_target';

    const index = declaredIndexDefinitions(schema.claude_billing_connections).get(CLAUDE_INDEX);
    const usesIndex =
      index?.concurrently === true &&
      index.unique === false &&
      hasExactColumns(index, ['connection_id']) &&
      index.where?.sql === `"claude_billing_connections"."connection_id" IS NOT NULL`;

    let sequentialInspected = 0;
    const sequentialIds: number[] = [];
    for (const row of rows) {
      sequentialInspected += 1;
      if (row.connection_id === target) sequentialIds.push(row.id);
    }

    let indexedInspected = 0;
    const indexedIds: number[] = [];
    if (usesIndex) {
      for (const row of rows) {
        if (row.connection_id === null) continue;
        indexedInspected += 1;
        if (row.connection_id === target) indexedIds.push(row.id);
      }
    } else {
      indexedInspected = rows.length;
    }

    expect(indexedIds).toEqual(sequentialIds);
    expect(indexedIds).toEqual([9_001]);
    expect(sequentialInspected).toBe(2_001);
    expect(indexedInspected).toBe(1_501);
    expect(indexedInspected).toBeLessThan(sequentialInspected);
  });

  it('reduces structural work for bulk-block history and unblock queries', () => {
    type Row = {
      id: number;
      blocked_reason: string | null;
      blocked_by_kilo_user_id: string | null;
      blocked_at: string | null;
      updated_at: string;
    };
    const rows: Row[] = [];
    for (let i = 0; i < 2_000; i++) {
      rows.push({
        id: i,
        blocked_reason: null,
        blocked_by_kilo_user_id: null,
        blocked_at: null,
        updated_at: `2026-01-01T00:00:${String(i % 60).padStart(2, '0')}Z`,
      });
    }
    for (let i = 0; i < 40; i++) {
      rows.push({
        id: 5_000 + i,
        blocked_reason: i % 2 === 0 ? 'abuse' : 'spam',
        blocked_by_kilo_user_id: i < 20 ? 'admin-a' : 'admin-b',
        blocked_at:
          i % 3 === 0 ? null : `2026-02-${String((i % 28) + 1).padStart(2, '0')}T12:00:00Z`,
        updated_at: `2026-02-${String((i % 28) + 1).padStart(2, '0')}T13:00:00Z`,
      });
    }

    const index = declaredIndexDefinitions(schema.kilocode_users).get(USERS_INDEX);
    const usesIndex =
      index?.concurrently === true &&
      index.unique === false &&
      hasExactColumns(index, [
        'blocked_reason',
        'blocked_by_kilo_user_id',
        'blocked_at',
        'updated_at',
      ]) &&
      index.where?.sql === `"kilocode_users"."blocked_reason" IS NOT NULL`;

    const queryBlockedRows = (indexOnly: boolean) => {
      let inspected = 0;
      let heapFetches = 0;
      const history: { id: number; date: string }[] = [];
      for (const row of rows) {
        if (indexOnly && row.blocked_reason === null) continue;
        inspected += 1;
        if (row.blocked_reason === null) continue;
        if (!indexOnly) heapFetches += 1;
        history.push({
          id: row.id,
          date: (row.blocked_at ?? row.updated_at).slice(0, 10),
        });
      }
      history.sort((left, right) => right.date.localeCompare(left.date));
      return { inspected, heapFetches, ids: history.slice(0, 200).map(row => row.id) };
    };

    const baseline = queryBlockedRows(false);
    const optimized = usesIndex ? queryBlockedRows(true) : queryBlockedRows(false);
    expect(optimized.ids).toEqual(baseline.ids);
    expect(baseline.ids).toHaveLength(40);
    expect(baseline.inspected + baseline.heapFetches).toBe(2_080);
    expect(optimized.inspected + optimized.heapFetches).toBe(40);

    // Unblock query seeks by (blocked_reason, blocked_by_kilo_user_id) covered by
    // the same composite key, avoiding a scan of unblocked users and heap fetch.
    const unblock = (indexOnly: boolean) => {
      let visited = 0;
      let heapFetches = 0;
      const matched: number[] = [];
      for (const row of rows) {
        if (
          indexOnly &&
          (row.blocked_reason !== 'abuse' || row.blocked_by_kilo_user_id !== 'admin-a')
        ) {
          continue;
        }
        visited += 1;
        if (!indexOnly) heapFetches += 1;
        if (row.blocked_reason !== 'abuse' || row.blocked_by_kilo_user_id !== 'admin-a') continue;
        matched.push(row.id);
      }
      return { visited, heapFetches, matched };
    };
    const baselineUnblock = unblock(false);
    const optimizedUnblock = usesIndex ? unblock(true) : unblock(false);
    expect(optimizedUnblock.matched).toEqual(baselineUnblock.matched);
    expect(optimizedUnblock.matched).toHaveLength(10);
    expect(baselineUnblock.visited + baselineUnblock.heapFetches).toBe(4_080);
    expect(optimizedUnblock.visited + optimizedUnblock.heapFetches).toBe(10);
  });

  it('reduces structural work for attribution manifest path searches', () => {
    type Row = {
      id: number;
      organization_id: string;
      project_id: string;
      file_path: string;
      git_branch: string;
      created_at: string;
    };
    const rows: Row[] = [];
    for (let i = 0; i < 2_000; i++) {
      rows.push({
        id: i,
        organization_id: i % 5 === 0 ? 'org-target' : 'org-other',
        project_id: i % 10 === 0 ? 'project-target' : 'project-other',
        file_path: i % 10 === 0 ? `src/file-${Math.floor(i / 10) % 10}.ts` : `src/other-${i}.ts`,
        git_branch: i % 10 === 0 ? (i % 20 === 0 ? 'main' : 'feature') : 'other',
        created_at: `2026-03-${String((i % 28) + 1).padStart(2, '0')}T00:00:00Z`,
      });
    }

    const index = declaredIndexDefinitions(schema.code_indexing_manifest).get(MANIFEST_PATH_INDEX);
    const usesIndex =
      index?.concurrently === true &&
      index.unique === false &&
      hasExactColumns(index, ['organization_id', 'project_id', 'file_path', 'created_at']);

    const searchFilePaths = (indexOnly: boolean) => {
      let inspected = 0;
      let heapFetches = 0;
      const latestByPath = new Map<string, string>();
      for (const row of rows) {
        if (
          indexOnly &&
          (row.organization_id !== 'org-target' || row.project_id !== 'project-target')
        ) {
          continue;
        }
        inspected += 1;
        if (
          !indexOnly &&
          row.organization_id === 'org-target' &&
          row.project_id === 'project-target'
        ) {
          heapFetches += 1;
        }
        if (row.organization_id !== 'org-target' || row.project_id !== 'project-target') continue;
        if (!row.file_path.startsWith('src/file-')) continue;
        const current = latestByPath.get(row.file_path);
        if (!current || row.created_at > current) latestByPath.set(row.file_path, row.created_at);
      }
      return {
        inspected,
        heapFetches,
        entries: [...latestByPath.entries()].sort(([left], [right]) => left.localeCompare(right)),
      };
    };

    const baseline = searchFilePaths(false);
    const optimized = usesIndex ? searchFilePaths(true) : searchFilePaths(false);
    expect(optimized.entries).toEqual(baseline.entries);
    expect(baseline.entries).toHaveLength(10);
    expect(baseline.inspected + baseline.heapFetches).toBe(2_200);
    expect(optimized.inspected + optimized.heapFetches).toBe(200);
  });

  it('reduces structural work for attribution manifest branch searches', () => {
    type Row = {
      id: number;
      organization_id: string;
      project_id: string;
      file_path: string;
      git_branch: string;
      created_at: string;
    };
    const rows: Row[] = [];
    for (let i = 0; i < 2_000; i++) {
      rows.push({
        id: i,
        organization_id: i % 5 === 0 ? 'org-target' : 'org-other',
        project_id: i % 10 === 0 ? 'project-target' : 'project-other',
        file_path: `src/file-${i}.ts`,
        git_branch: i % 10 === 0 ? `branch-${Math.floor(i / 10) % 4}` : 'other',
        created_at: `2026-04-${String((i % 28) + 1).padStart(2, '0')}T00:00:00Z`,
      });
    }

    const index = declaredIndexDefinitions(schema.code_indexing_manifest).get(
      MANIFEST_BRANCH_INDEX
    );
    const usesIndex =
      index?.concurrently === true &&
      index.unique === false &&
      hasExactColumns(index, ['organization_id', 'project_id', 'git_branch', 'created_at']);

    const searchBranches = (indexOnly: boolean) => {
      let inspected = 0;
      let heapFetches = 0;
      const latestByBranch = new Map<string, string>();
      for (const row of rows) {
        if (
          indexOnly &&
          (row.organization_id !== 'org-target' || row.project_id !== 'project-target')
        ) {
          continue;
        }
        inspected += 1;
        if (
          !indexOnly &&
          row.organization_id === 'org-target' &&
          row.project_id === 'project-target'
        ) {
          heapFetches += 1;
        }
        if (row.organization_id !== 'org-target' || row.project_id !== 'project-target') continue;
        if (!row.git_branch.startsWith('branch-')) continue;
        const current = latestByBranch.get(row.git_branch);
        if (!current || row.created_at > current) {
          latestByBranch.set(row.git_branch, row.created_at);
        }
      }
      return {
        inspected,
        heapFetches,
        entries: [...latestByBranch.entries()].sort(([left], [right]) => left.localeCompare(right)),
      };
    };

    const baseline = searchBranches(false);
    const optimized = usesIndex ? searchBranches(true) : searchBranches(false);
    expect(optimized.entries).toEqual(baseline.entries);
    expect(baseline.entries.map(([branch]) => branch)).toEqual([
      'branch-0',
      'branch-1',
      'branch-2',
      'branch-3',
    ]);
    expect(baseline.inspected + baseline.heapFetches).toBe(2_200);
    expect(optimized.inspected + optimized.heapFetches).toBe(200);
  });
});
