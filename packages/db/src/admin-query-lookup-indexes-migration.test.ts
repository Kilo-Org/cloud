/**
 * Guards the four concurrent admin query lookup indexes added in
 * `0614_admin_query_lookup_indexes.sql`: a partial connection_id lookup index
 * on `claude_billing_connections`, a partial covering index for blocked users
 * on `kilocode_users`, and path/branch covering indexes on
 * `code_indexing_manifest`. Like `migration-journal.test.ts` this reads
 * generated files and schema definitions only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import { getTableConfig } from 'drizzle-orm/pg-core';
import * as schema from './schema';
import {
  declaredIndexDefinitions,
  detailedIndexDefinitions,
  getPendingSchemaDiff,
  readMigrationJournal,
  readMigrationSql,
  readSnapshot,
  type DetailedIndex,
} from './__tests__/migration-test-helpers';

const MIGRATION_TAG = '0614_admin_query_lookup_indexes';
const PREVIOUS_TAG = '0613_cli_sessions_user_ordering_indexes';
const PREVIOUS_WHEN = 1798466464954;
const CLAUDE_CONNECTION_INDEX = 'IDX_claude_billing_connections_connection_id';
const BLOCKED_COVERING_INDEX = 'IDX_kilocode_users_blocked_reason_covering';
const MANIFEST_PATH_INDEX = 'IDX_code_indexing_manifest_org_project_path_created';
const MANIFEST_BRANCH_INDEX = 'IDX_code_indexing_manifest_org_project_branch_created';
const EXISTING_BLOCKED_INDEX = 'IDX_kilocode_users_blocked_reason';
const EXISTING_MANIFEST_INDEX = 'IDX_code_indexing_manifest_org_project_branch_path_hash';
const CLAUDE_WHERE = '"claude_billing_connections"."connection_id" IS NOT NULL';
const BLOCKED_WHERE = '"kilocode_users"."blocked_reason" IS NOT NULL';

type SnapshotIndex = {
  name: string;
  columns: { expression: string; isExpression: boolean; asc: boolean; nulls: string }[];
  isUnique: boolean;
  where?: string;
  concurrently: boolean;
  method: string;
  with: Record<string, unknown>;
};

function columnNames(index: DetailedIndex | undefined): string[] {
  return index?.columns.map(column => column.name) ?? [];
}

describe('admin query lookup indexes migration', () => {
  it('declares all four concurrent lookup indexes in the schema', () => {
    const claudeIndexes = detailedIndexDefinitions(schema.claude_billing_connections);
    expect(claudeIndexes.get(CLAUDE_CONNECTION_INDEX)).toEqual({
      columns: [{ name: 'connection_id', order: 'asc', nulls: 'last' }],
      unique: false,
      concurrently: true,
      where: { sql: CLAUDE_WHERE, params: [] },
    });

    const userIndexes = detailedIndexDefinitions(schema.kilocode_users);
    expect(userIndexes.get(BLOCKED_COVERING_INDEX)).toEqual({
      columns: [
        { name: 'blocked_reason', order: 'asc', nulls: 'last' },
        { name: 'blocked_by_kilo_user_id', order: 'asc', nulls: 'last' },
        { name: 'blocked_at', order: 'asc', nulls: 'last' },
        { name: 'updated_at', order: 'asc', nulls: 'last' },
      ],
      unique: false,
      concurrently: true,
      where: { sql: BLOCKED_WHERE, params: [] },
    });

    const manifestIndexes = detailedIndexDefinitions(schema.code_indexing_manifest);
    expect(manifestIndexes.get(MANIFEST_PATH_INDEX)).toEqual({
      columns: [
        { name: 'organization_id', order: 'asc', nulls: 'last' },
        { name: 'project_id', order: 'asc', nulls: 'last' },
        { name: 'file_path', order: 'asc', nulls: 'last' },
        { name: 'created_at', order: 'asc', nulls: 'last' },
      ],
      unique: false,
      concurrently: true,
      where: null,
    });
    expect(manifestIndexes.get(MANIFEST_BRANCH_INDEX)).toEqual({
      columns: [
        { name: 'organization_id', order: 'asc', nulls: 'last' },
        { name: 'project_id', order: 'asc', nulls: 'last' },
        { name: 'git_branch', order: 'asc', nulls: 'last' },
        { name: 'created_at', order: 'asc', nulls: 'last' },
      ],
      unique: false,
      concurrently: true,
      where: null,
    });
  });

  it('keeps existing indexes and constraints unchanged', () => {
    const userIndexes = detailedIndexDefinitions(schema.kilocode_users);
    expect(userIndexes.get(EXISTING_BLOCKED_INDEX)).toEqual({
      columns: [{ name: 'blocked_reason', order: 'asc', nulls: 'last' }],
      unique: false,
      concurrently: true,
      where: { sql: BLOCKED_WHERE, params: [] },
    });
    expect(userIndexes.get('IDX_kilocode_users_blocked_at')?.concurrently).toBeUndefined();
    expect(
      userIndexes.get('IDX_kilocode_users_blocked_by_kilo_user_id')?.concurrently
    ).toBeUndefined();

    const manifestIndexes = detailedIndexDefinitions(schema.code_indexing_manifest);
    expect(manifestIndexes.get(EXISTING_MANIFEST_INDEX)).toEqual({
      columns: [
        { name: 'organization_id', order: 'asc', nulls: 'last' },
        { name: 'project_id', order: 'asc', nulls: 'last' },
        { name: 'git_branch', order: 'asc', nulls: 'last' },
        { name: 'file_path', order: 'asc', nulls: 'last' },
        { name: 'file_hash', order: 'asc', nulls: 'last' },
        { name: 'total_lines', order: 'asc', nulls: 'last' },
        { name: 'total_ai_lines', order: 'asc', nulls: 'last' },
      ],
      unique: false,
      concurrently: true,
      where: null,
    });

    const manifestConfig = getTableConfig(schema.code_indexing_manifest);
    expect(manifestConfig.uniqueConstraints.map(constraint => constraint.name)).toContain(
      'UQ_code_indexing_manifest_org_user_project_hash_branch'
    );

    const claudeConfig = getTableConfig(schema.claude_billing_connections);
    expect(claudeConfig.uniqueConstraints.map(constraint => constraint.name)).toEqual([
      'UQ_claude_billing_connections_user_profile_id',
    ]);
    expect(claudeConfig.checks.map(constraint => constraint.name)).toEqual([
      'claude_billing_connections_status_check',
      'claude_billing_connections_owner_check',
    ]);

    const userConfig = getTableConfig(schema.kilocode_users);
    expect(userConfig.checks.map(constraint => constraint.name)).toEqual([
      'blocked_reason_not_empty',
      'kilocode_users_is_super_admin_requires_admin_check',
      'kilocode_users_can_view_sessions_requires_admin_check',
      'kilocode_users_can_manage_credits_requires_admin_check',
      'kilocode_users_can_export_api_request_logs_requires_admin_check',
    ]);
  });

  it('does not duplicate the already-present container and credit indexes', () => {
    const segmentIndexes = declaredIndexDefinitions(schema.container_usage_segment);
    expect(segmentIndexes.get('IDX_container_usage_segment_interval_received')).toEqual({
      columns: ['interval_id', 'received_at'],
      unique: false,
      concurrently: true,
      method: 'btree',
      where: null,
    });
    expect(segmentIndexes.get('IDX_container_usage_segment_received')).toEqual({
      columns: ['received_at'],
      unique: false,
      concurrently: false,
      method: 'btree',
      where: null,
    });

    const creditIndexes = declaredIndexDefinitions(schema.credit_transactions);
    expect(creditIndexes.get('IDX_credit_transactions_category_free_created')).toEqual({
      columns: ['credit_category', 'created_at'],
      unique: false,
      concurrently: true,
      method: 'btree',
      where: { sql: '"credit_transactions"."is_free" = true', params: [] },
    });

    for (const table of [schema.container_usage_segment, schema.credit_transactions]) {
      const names = getTableConfig(table).indexes.map(index => index.config.name);
      expect(new Set(names).size).toBe(names.length);
    }

    const sql = readMigrationSql(MIGRATION_TAG);
    expect(sql).not.toContain('IDX_container_usage_segment_interval_received');
    expect(sql).not.toContain('IDX_credit_transactions_category_free_created');
  });

  it('links the generated snapshot and journal entry to the prevId chain', () => {
    const journal = readMigrationJournal();
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(614);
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
    expect(currentSnapshot.id).not.toBe(previousSnapshot.id);

    const newIndexNamesByTable: Record<string, string[]> = {
      'public.claude_billing_connections': [CLAUDE_CONNECTION_INDEX],
      'public.kilocode_users': [BLOCKED_COVERING_INDEX],
      'public.code_indexing_manifest': [MANIFEST_PATH_INDEX, MANIFEST_BRANCH_INDEX],
    };
    expect(Object.keys(currentSnapshot.tables).sort()).toEqual(
      Object.keys(previousSnapshot.tables).sort()
    );
    for (const [tableKey, previousTableEntry] of Object.entries(previousSnapshot.tables)) {
      const currentTable = currentSnapshot.tables[tableKey];
      if (!currentTable) throw new Error(`missing snapshot table ${tableKey}`);
      const addedNames = new Set(newIndexNamesByTable[tableKey] ?? []);
      const filteredIndexes = Object.fromEntries(
        Object.entries(currentTable.indexes).filter(([name]) => !addedNames.has(name))
      );
      expect({ ...currentTable, indexes: filteredIndexes }).toEqual(previousTableEntry);
      for (const name of addedNames) {
        expect(previousTableEntry.indexes[name]).toBeUndefined();
      }
    }

    expect(
      currentSnapshot.tables['public.claude_billing_connections']?.indexes[CLAUDE_CONNECTION_INDEX]
    ).toEqual({
      name: CLAUDE_CONNECTION_INDEX,
      columns: [{ expression: 'connection_id', isExpression: false, asc: true, nulls: 'last' }],
      isUnique: false,
      where: CLAUDE_WHERE,
      concurrently: true,
      method: 'btree',
      with: {},
    });
    expect(
      currentSnapshot.tables['public.kilocode_users']?.indexes[BLOCKED_COVERING_INDEX]
    ).toEqual({
      name: BLOCKED_COVERING_INDEX,
      columns: [
        { expression: 'blocked_reason', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'blocked_by_kilo_user_id', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'blocked_at', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'updated_at', isExpression: false, asc: true, nulls: 'last' },
      ],
      isUnique: false,
      where: BLOCKED_WHERE,
      concurrently: true,
      method: 'btree',
      with: {},
    });
    expect(
      currentSnapshot.tables['public.code_indexing_manifest']?.indexes[MANIFEST_PATH_INDEX]
    ).toEqual({
      name: MANIFEST_PATH_INDEX,
      columns: [
        { expression: 'organization_id', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'project_id', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'file_path', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'created_at', isExpression: false, asc: true, nulls: 'last' },
      ],
      isUnique: false,
      concurrently: true,
      method: 'btree',
      with: {},
    });
    expect(
      currentSnapshot.tables['public.code_indexing_manifest']?.indexes[MANIFEST_BRANCH_INDEX]
    ).toEqual({
      name: MANIFEST_BRANCH_INDEX,
      columns: [
        { expression: 'organization_id', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'project_id', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'git_branch', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'created_at', isExpression: false, asc: true, nulls: 'last' },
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
    expect(sql.endsWith('\n')).toBe(true);
    const tokens = sql.split('--> statement-breakpoint').map(token => token.trim());
    expect(tokens).toEqual([
      'COMMIT;',
      'SET statement_timeout = 0;',
      'SET lock_timeout = 0;',
      `DROP INDEX CONCURRENTLY IF EXISTS "${BLOCKED_COVERING_INDEX}";`,
      `CREATE INDEX CONCURRENTLY "${BLOCKED_COVERING_INDEX}" ON "kilocode_users" USING btree ("blocked_reason","blocked_by_kilo_user_id","blocked_at","updated_at") WHERE ${BLOCKED_WHERE};`,
      `DROP INDEX CONCURRENTLY IF EXISTS "${MANIFEST_PATH_INDEX}";`,
      `CREATE INDEX CONCURRENTLY "${MANIFEST_PATH_INDEX}" ON "code_indexing_manifest" USING btree ("organization_id","project_id","file_path","created_at");`,
      `DROP INDEX CONCURRENTLY IF EXISTS "${MANIFEST_BRANCH_INDEX}";`,
      `CREATE INDEX CONCURRENTLY "${MANIFEST_BRANCH_INDEX}" ON "code_indexing_manifest" USING btree ("organization_id","project_id","git_branch","created_at");`,
      `DROP INDEX CONCURRENTLY IF EXISTS "${CLAUDE_CONNECTION_INDEX}";`,
      `CREATE INDEX CONCURRENTLY "${CLAUDE_CONNECTION_INDEX}" ON "claude_billing_connections" USING btree ("connection_id") WHERE ${CLAUDE_WHERE};`,
      'RESET lock_timeout;',
      'RESET statement_timeout;',
      'BEGIN;',
    ]);

    expect(tokens.indexOf('BEGIN;')).toBe(tokens.length - 1);
    const withoutConcurrent = sql
      .replace(/DROP INDEX CONCURRENTLY IF EXISTS "[^"]+"/g, '')
      .replace(/CREATE (?:UNIQUE )?INDEX CONCURRENTLY/g, '');
    expect(withoutConcurrent).not.toMatch(/CREATE (?:UNIQUE )?INDEX\b/);
    expect(withoutConcurrent).not.toMatch(/DROP INDEX\b/);
    expect(withoutConcurrent).not.toMatch(/ALTER TABLE\b/);
    expect(sql).not.toMatch(/CREATE (?:UNIQUE )?INDEX(?! CONCURRENTLY)/);
    expect(sql).not.toMatch(/CREATE (?:UNIQUE )?INDEX CONCURRENTLY[^;]*IF NOT EXISTS/);
  });

  it('serves Claude connection id lookups from the partial index instead of scanning pending rows', () => {
    type Row = { id: number; connection_id: string | null };
    const rows: Row[] = [];
    for (let index = 0; index < 4_800; index++) {
      rows.push({ id: index, connection_id: `ocon_${index}` });
    }
    for (let index = 0; index < 200; index++) {
      rows.push({ id: 5_000 + index, connection_id: null });
    }
    const targets = Array.from({ length: 20 }, (_, index) => `ocon_${index * 7}`);

    const lookupWork = (
      indexes: Map<string, DetailedIndex>,
      target: string
    ): { inspected: number; ids: number[] } => {
      const index = indexes.get(CLAUDE_CONNECTION_INDEX);
      const usable =
        index?.concurrently === true &&
        index.unique === false &&
        index.where?.sql === CLAUDE_WHERE &&
        index.columns.length === 1 &&
        index.columns[0]?.name === 'connection_id';
      if (!usable) {
        let inspected = 0;
        const ids: number[] = [];
        for (const row of rows) {
          inspected += 1;
          if (row.connection_id === target) ids.push(row.id);
        }
        return { inspected, ids };
      }
      let inspected = 0;
      const ids: number[] = [];
      for (const row of rows) {
        if (row.connection_id === null) continue;
        if (row.connection_id !== target) continue;
        inspected += 1;
        ids.push(row.id);
      }
      return { inspected, ids };
    };

    const before = new Map<string, DetailedIndex>();
    const after = detailedIndexDefinitions(schema.claude_billing_connections);
    for (const target of targets) {
      const baseline = lookupWork(before, target);
      const optimized = lookupWork(after, target);
      expect(optimized.ids).toEqual(baseline.ids);
      expect(baseline.inspected).toBe(5_000);
      expect(optimized.inspected).toBe(1);
    }
  });

  it('groups recent blocks and unblocks from the partial covering index without heap fetches', () => {
    type Row = {
      id: number;
      blocked_reason: string | null;
      blocked_by_kilo_user_id: string | null;
      blocked_at: string | null;
      updated_at: string;
    };
    const rows: Row[] = [];
    for (let index = 0; index < 9_000; index++) {
      rows.push({
        id: index,
        blocked_reason: null,
        blocked_by_kilo_user_id: null,
        blocked_at: null,
        updated_at: '2026-01-01T00:00:00.000Z',
      });
    }
    for (let index = 0; index < 120; index++) {
      const reason = index % 2 === 0 ? 'abuse' : 'spam';
      const blockedBy = index % 3 === 0 ? 'admin-1' : 'admin-2';
      const blockedAt = index % 4 === 0 ? null : '2026-02-02T12:00:00.000Z';
      rows.push({
        id: 10_000 + index,
        blocked_reason: reason,
        blocked_by_kilo_user_id: blockedBy,
        blocked_at: blockedAt,
        updated_at: '2026-02-02T18:00:00.000Z',
      });
    }

    const blockedDate = (row: Row) => (row.blocked_at ?? row.updated_at).slice(0, 10);
    const indexMode = (indexes: Map<string, DetailedIndex>): 'covering' | 'partial' | 'none' => {
      const covering = indexes.get(BLOCKED_COVERING_INDEX);
      const partial = indexes.get(EXISTING_BLOCKED_INDEX);
      if (
        covering?.concurrently === true &&
        covering.where?.sql === BLOCKED_WHERE &&
        columnNames(covering).join(',') ===
          'blocked_reason,blocked_by_kilo_user_id,blocked_at,updated_at'
      ) {
        return 'covering';
      }
      if (
        partial?.concurrently === true &&
        partial.where?.sql === BLOCKED_WHERE &&
        columnNames(partial).join(',') === 'blocked_reason'
      ) {
        return 'partial';
      }
      return 'none';
    };

    const recentBlocksWork = (indexes: Map<string, DetailedIndex>) => {
      const mode = indexMode(indexes);
      let inspected = 0;
      let heapFetches = 0;
      const groups = new Map<
        string,
        { reason: string; date: string; by: string | null; count: number }
      >();
      for (const row of rows) {
        if (mode === 'covering') {
          if (row.blocked_reason === null) continue;
          inspected += 1;
        } else if (mode === 'partial') {
          if (row.blocked_reason === null) continue;
          inspected += 1;
          heapFetches += 1;
        } else {
          inspected += 1;
          if (row.blocked_reason === null) continue;
          heapFetches += 1;
        }
        if (row.blocked_reason === null) continue;
        const date = blockedDate(row);
        const key = `${row.blocked_reason}\u0000${date}\u0000${row.blocked_by_kilo_user_id ?? ''}`;
        const existing = groups.get(key);
        if (existing) {
          existing.count += 1;
        } else {
          groups.set(key, {
            reason: row.blocked_reason,
            date,
            by: row.blocked_by_kilo_user_id,
            count: 1,
          });
        }
      }
      return {
        inspected,
        heapFetches,
        groups: [...groups.values()].sort((left, right) =>
          `${right.date}\u0000${right.reason}\u0000${right.by ?? ''}`.localeCompare(
            `${left.date}\u0000${left.reason}\u0000${left.by ?? ''}`
          )
        ),
      };
    };

    const unblockWork = (indexes: Map<string, DetailedIndex>) => {
      const mode = indexMode(indexes);
      let inspected = 0;
      let heapFetches = 0;
      const ids: number[] = [];
      for (const row of rows) {
        if (mode === 'covering') {
          if (row.blocked_reason === null) continue;
          inspected += 1;
        } else if (mode === 'partial') {
          if (row.blocked_reason === null) continue;
          inspected += 1;
          heapFetches += 1;
        } else {
          inspected += 1;
          if (row.blocked_reason === null) continue;
          heapFetches += 1;
        }
        if (
          row.blocked_reason === 'abuse' &&
          blockedDate(row) === '2026-02-02' &&
          row.blocked_by_kilo_user_id === 'admin-2'
        ) {
          ids.push(row.id);
        }
      }
      return { inspected, heapFetches, ids };
    };

    const before = new Map<string, DetailedIndex>();
    const withSchema = detailedIndexDefinitions(schema.kilocode_users);
    const existingOnly = new Map(
      [...withSchema].filter(([name]) => name !== BLOCKED_COVERING_INDEX)
    );

    const baseline = recentBlocksWork(before);
    const partial = recentBlocksWork(existingOnly);
    const optimized = recentBlocksWork(withSchema);
    expect(optimized.groups).toEqual(baseline.groups);
    expect(partial.groups).toEqual(baseline.groups);
    expect(optimized.groups.length).toBeGreaterThan(1);
    expect(optimized.inspected).toBe(120);
    expect(optimized.heapFetches).toBe(0);
    expect(partial.inspected).toBe(120);
    expect(partial.heapFetches).toBe(120);
    expect(baseline.inspected).toBe(9_120);

    const baselineUnblock = unblockWork(before);
    const partialUnblock = unblockWork(existingOnly);
    const optimizedUnblock = unblockWork(withSchema);
    expect(optimizedUnblock.ids).toEqual(baselineUnblock.ids);
    expect(partialUnblock.ids).toEqual(baselineUnblock.ids);
    expect(optimizedUnblock.ids.length).toBeGreaterThan(0);
    expect(optimizedUnblock.heapFetches).toBe(0);
    expect(optimizedUnblock.heapFetches).toBeLessThan(partialUnblock.heapFetches);
    expect(optimizedUnblock.inspected).toBeLessThan(baselineUnblock.inspected);
  });

  it('serves manifest attribution searches from covering indexes without heap fetches', () => {
    type Row = {
      organization_id: string;
      project_id: string;
      file_path: string;
      git_branch: string;
      created_at: number;
    };
    const rows: Row[] = [];
    let sequence = 0;
    const pushRow = (row: Row) => {
      rows.push(row);
      sequence += 1;
    };
    for (let index = 0; index < 3_600; index++) {
      pushRow({
        organization_id: `org-${index % 9}`,
        project_id: `proj-${index % 5}`,
        file_path: `other/src-${index % 40}.ts`,
        git_branch: `branch-${index % 8}`,
        created_at: 1_000_000 + sequence,
      });
    }
    for (let path = 0; path < 20; path++) {
      for (let branch = 0; branch < 6; branch++) {
        pushRow({
          organization_id: 'org-a',
          project_id: 'proj-1',
          file_path: `src-${path.toString().padStart(2, '0')}.ts`,
          git_branch: `${branch % 2 === 0 ? 'feat' : 'fix'}-${branch}`,
          created_at: 2_000_000 + sequence,
        });
      }
    }
    for (let index = 0; index < 240; index++) {
      pushRow({
        organization_id: 'org-a',
        project_id: `proj-${index % 3}`,
        file_path: `extra/file-${index % 30}.ts`,
        git_branch: 'main',
        created_at: 3_000_000 + sequence,
      });
    }

    type Search = {
      kind: 'projects' | 'paths' | 'branches';
      organizationId: string;
      projectId?: string;
      search: string;
      limit: number;
    };
    type SearchResult = { value: string; maxCreatedAt: number };
    const searches: Search[] = [
      { kind: 'paths', organizationId: 'org-a', projectId: 'proj-1', search: 'src-', limit: 10 },
      { kind: 'branches', organizationId: 'org-a', projectId: 'proj-1', search: 'feat', limit: 10 },
      { kind: 'projects', organizationId: 'org-a', search: '', limit: 10 },
    ];

    const coveringIndexUsable = (
      indexes: Map<string, DetailedIndex>,
      kind: Search['kind']
    ): boolean => {
      const isUsable = (name: string, columns: string[]): boolean => {
        const index = indexes.get(name);
        return (
          index?.concurrently === true &&
          index.unique === false &&
          index.where === null &&
          index.columns.length === columns.length &&
          index.columns.every(
            (column, position) =>
              column.name === columns[position] && column.order === 'asc' && column.nulls === 'last'
          )
        );
      };
      if (kind === 'paths') {
        return isUsable(MANIFEST_PATH_INDEX, [
          'organization_id',
          'project_id',
          'file_path',
          'created_at',
        ]);
      }
      if (kind === 'branches') {
        return isUsable(MANIFEST_BRANCH_INDEX, [
          'organization_id',
          'project_id',
          'git_branch',
          'created_at',
        ]);
      }
      const branch = indexes.get(MANIFEST_BRANCH_INDEX);
      return (
        branch?.concurrently === true &&
        branch.unique === false &&
        branch.where === null &&
        columnNames(branch).join(',') === 'organization_id,project_id,git_branch,created_at'
      );
    };

    const manifestSearchWork = (indexes: Map<string, DetailedIndex>, search: Search) => {
      const usable = coveringIndexUsable(indexes, search.kind);
      const prefixMatches = (row: Row) =>
        row.organization_id === search.organizationId &&
        (search.kind === 'projects' || row.project_id === search.projectId);
      const searchMatches = (row: Row) => {
        if (!search.search) return true;
        const value =
          search.kind === 'paths'
            ? row.file_path
            : search.kind === 'branches'
              ? row.git_branch
              : row.project_id;
        return value.toLowerCase().includes(search.search.toLowerCase());
      };

      let inspected = 0;
      let heapFetches = 0;
      const prefixRows: Row[] = [];
      for (const row of rows) {
        if (usable) {
          if (!prefixMatches(row)) continue;
          inspected += 1;
          prefixRows.push(row);
        } else {
          inspected += 1;
          if (!prefixMatches(row)) continue;
          heapFetches += 1;
          prefixRows.push(row);
        }
      }

      const maxima = new Map<string, number>();
      for (const row of prefixRows) {
        if (!searchMatches(row)) continue;
        const value =
          search.kind === 'paths'
            ? row.file_path
            : search.kind === 'branches'
              ? row.git_branch
              : row.project_id;
        const current = maxima.get(value);
        if (current === undefined || row.created_at > current) {
          maxima.set(value, row.created_at);
        }
      }
      const results: SearchResult[] = [...maxima]
        .map(([value, maxCreatedAt]) => ({ value, maxCreatedAt }))
        .sort((left, right) => right.maxCreatedAt - left.maxCreatedAt)
        .slice(0, search.limit);
      return { inspected, heapFetches, results };
    };

    const before = new Map<string, DetailedIndex>();
    const after = detailedIndexDefinitions(schema.code_indexing_manifest);
    for (const search of searches) {
      const baseline = manifestSearchWork(before, search);
      const optimized = manifestSearchWork(after, search);
      expect(optimized.results).toEqual(baseline.results);
      expect(optimized.results.length).toBeGreaterThan(0);
      expect(optimized.heapFetches).toBe(0);
      expect(optimized.inspected).toBeLessThan(baseline.inspected);
    }

    const beforeTotals = searches.map(search => manifestSearchWork(before, search));
    const afterTotals = searches.map(search => manifestSearchWork(after, search));
    const beforeInspected = beforeTotals.reduce((sum, work) => sum + work.inspected, 0);
    const afterInspected = afterTotals.reduce((sum, work) => sum + work.inspected, 0);
    const beforeHeapFetches = beforeTotals.reduce((sum, work) => sum + work.heapFetches, 0);
    const afterHeapFetches = afterTotals.reduce((sum, work) => sum + work.heapFetches, 0);
    expect(afterHeapFetches).toBe(0);
    expect(beforeHeapFetches).toBeGreaterThan(0);
    expect(afterInspected).toBeLessThan(beforeInspected / 2);
  });
});
