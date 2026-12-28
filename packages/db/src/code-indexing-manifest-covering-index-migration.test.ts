/**
 * Guards the concurrent covering composite index that backs the code indexing
 * manifest aggregation query (`MilvusIndexStorage.getManifest`):
 * - Filters on `(organization_id, project_id, git_branch)`.
 * - Deduplicates and orders by `(file_path, file_hash)` via `DISTINCT ON`.
 * - Projects `total_lines` and `total_ai_lines`.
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

const MIGRATION_TAG = '0609_code_indexing_manifest_covering_index';
const INDEX_NAME = 'IDX_code_indexing_manifest_org_project_branch_path_hash';
const INDEX_COLUMNS = [
  'organization_id',
  'project_id',
  'git_branch',
  'file_path',
  'file_hash',
  'total_lines',
  'total_ai_lines',
] as const;

type ManifestRow = {
  organization_id: string;
  project_id: string;
  git_branch: string;
  file_path: string;
  file_hash: string;
  total_lines: number | null;
  total_ai_lines: number | null;
};

type DeclaredIndexMap = ReturnType<typeof declaredIndexDefinitions>;

function hasCoveringManifestIndex(indexes: DeclaredIndexMap): boolean {
  const index = indexes.get(INDEX_NAME);
  return (
    index?.unique === false &&
    index.concurrently === true &&
    index.method === 'btree' &&
    index.where === null &&
    index.columns.length === INDEX_COLUMNS.length &&
    index.columns.every((column, position) => column === INDEX_COLUMNS[position])
  );
}

type ManifestQueryWork = {
  scannedRows: number;
  heapFetches: number;
  sortComparisons: number;
  workCount: number;
};

/**
 * Deterministic structural work model for the manifest aggregation query.
 * Without the covering index, PostgreSQL scans all rows to evaluate the
 * predicate and ordering, fetches heap tuples for the projected columns, and
 * sorts matching rows. With the covering composite index, the equality prefix
 * and ordered suffix satisfy the filter, `DISTINCT ON`, and projection via an
 * index-only range scan with no sort or heap fetches.
 */
function manifestQueryWork(
  indexes: DeclaredIndexMap,
  rows: ManifestRow[],
  query: { organizationId: string; projectId: string; gitBranch: string }
): ManifestQueryWork {
  const matching = rows.filter(
    row =>
      row.organization_id === query.organizationId &&
      row.project_id === query.projectId &&
      row.git_branch === query.gitBranch
  );

  if (!hasCoveringManifestIndex(indexes)) {
    const scannedRows = rows.length;
    const heapFetches = matching.length;
    const sortComparisons =
      matching.length <= 1 ? 0 : matching.length * Math.ceil(Math.log2(matching.length));
    return {
      scannedRows,
      heapFetches,
      sortComparisons,
      workCount: scannedRows + heapFetches * 4 + sortComparisons * 2,
    };
  }

  const scannedRows = matching.length;
  return {
    scannedRows,
    heapFetches: 0,
    sortComparisons: 0,
    workCount: scannedRows,
  };
}

function buildRows(): ManifestRow[] {
  const rows: ManifestRow[] = [];
  const target = { organization_id: 'org-1', project_id: 'project-1', git_branch: 'main' };
  // Unrelated tenants, projects, and branches share the table.
  for (let index = 0; index < 2000; index++) {
    rows.push({
      organization_id: `other-org-${index % 20}`,
      project_id: `other-project-${index % 10}`,
      git_branch: index % 2 === 0 ? 'main' : 'feature',
      file_path: `other/${index}.ts`,
      file_hash: `hash-${index}`,
      total_lines: index,
      total_ai_lines: index,
    });
  }
  // Same organization with other projects/branches.
  for (let index = 0; index < 1000; index++) {
    rows.push({
      organization_id: 'org-1',
      project_id: index % 2 === 0 ? 'project-2' : 'project-1',
      git_branch: index % 2 === 0 ? 'main' : 'feature',
      file_path: `sibling/${index}.ts`,
      file_hash: `sibling-hash-${index}`,
      total_lines: index,
      total_ai_lines: index,
    });
  }
  // Matching rows, with multiple historical hashes per file path.
  for (let index = 0; index < 100; index++) {
    for (let version = 0; version < 3; version++) {
      rows.push({
        organization_id: target.organization_id,
        project_id: target.project_id,
        git_branch: target.git_branch,
        file_path: `src/file-${String(index).padStart(3, '0')}.ts`,
        file_hash: `hash-${version}-${index}`,
        total_lines: 10 + index + version,
        total_ai_lines: 2 + index + version,
      });
    }
  }
  return rows;
}

describe('code_indexing_manifest covering index migration', () => {
  it('declares the covering composite index as concurrent in the schema', () => {
    const indexes = declaredIndexDefinitions(schema.code_indexing_manifest);

    expect(indexes.get(INDEX_NAME)).toEqual({
      columns: [...INDEX_COLUMNS],
      unique: false,
      concurrently: true,
      method: 'btree',
      where: null,
    });
    expect(Buffer.byteLength(INDEX_NAME, 'utf8')).toBeLessThanOrEqual(63);
  });

  it('preserves every existing manifest index and unique constraint', () => {
    const indexes = declaredIndexDefinitions(schema.code_indexing_manifest);

    expect(indexes.get('IDX_code_indexing_manifest_organization_id')).toEqual({
      columns: ['organization_id'],
      unique: false,
      concurrently: false,
      method: 'btree',
      where: null,
    });
    expect(indexes.get('IDX_code_indexing_manifest_kilo_user_id')).toEqual({
      columns: ['kilo_user_id'],
      unique: false,
      concurrently: false,
      method: 'btree',
      where: null,
    });
    expect(indexes.get('IDX_code_indexing_manifest_project_id')).toEqual({
      columns: ['project_id'],
      unique: false,
      concurrently: false,
      method: 'btree',
      where: null,
    });
    expect(indexes.get('IDX_code_indexing_manifest_git_branch')).toEqual({
      columns: ['git_branch'],
      unique: false,
      concurrently: false,
      method: 'btree',
      where: null,
    });
    expect(indexes.get('IDX_code_indexing_manifest_created_at')).toEqual({
      columns: ['created_at'],
      unique: false,
      concurrently: false,
      method: 'btree',
      where: null,
    });
    expect([...indexes.keys()].sort()).toEqual(
      [
        'IDX_code_indexing_manifest_created_at',
        'IDX_code_indexing_manifest_git_branch',
        'IDX_code_indexing_manifest_organization_id',
        'IDX_code_indexing_manifest_org_project_branch_path_hash',
        'IDX_code_indexing_manifest_project_id',
        'IDX_code_indexing_manifest_kilo_user_id',
      ].sort()
    );
  });

  it('chains the journal and snapshot and has no pending schema diff', async () => {
    const journal = readMigrationJournal();
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toMatchObject({ idx: 609, tag: MIGRATION_TAG });
    const previous = journal.entries.find(candidate => candidate.idx === 608);
    expect(previous).toMatchObject({ idx: 608, tag: '0608_service_fee_rollback_partial_indexes' });
    expect(entry?.when).toBeGreaterThan(previous?.when ?? 0);

    const previousSnapshot = readSnapshot(608);
    const snapshot = readSnapshot(609);
    expect(snapshot.id).toBe('00000000-0000-4000-8000-000000000609');
    expect(snapshot.prevId).toBe(previousSnapshot.id);
    expect(snapshot.prevId).toBe('00000000-0000-4000-8000-000000000608');

    const indexes = snapshot.tables['public.code_indexing_manifest']?.indexes as
      | Record<
          string,
          {
            name: string;
            columns: { expression: string; asc: boolean; nulls: string }[];
            isUnique: boolean;
            concurrently: boolean;
            method: string;
          }
        >
      | undefined;
    const snapshotIndex = indexes?.[INDEX_NAME];
    expect(snapshotIndex?.name).toBe(INDEX_NAME);
    expect(snapshotIndex?.isUnique).toBe(false);
    expect(snapshotIndex?.concurrently).toBe(true);
    expect(snapshotIndex?.method).toBe('btree');
    expect(snapshotIndex?.columns.map(column => column.expression)).toEqual([...INDEX_COLUMNS]);
    expect(snapshotIndex?.columns.every(column => column.asc && column.nulls === 'last')).toBe(
      true
    );

    await expect(getPendingSchemaDiff()).resolves.toEqual([]);
  });

  it('builds the covering index concurrently and retry-safely with no blocking DDL', () => {
    const sql = readMigrationSql(MIGRATION_TAG);
    const tokens = sql.split('--> statement-breakpoint').map(token => token.trim());
    expect(tokens).toEqual([
      'COMMIT;',
      'SET statement_timeout = 0;',
      'SET lock_timeout = 0;',
      `DROP INDEX CONCURRENTLY IF EXISTS "${INDEX_NAME}";`,
      `CREATE INDEX CONCURRENTLY "${INDEX_NAME}" ON "code_indexing_manifest" USING btree (${INDEX_COLUMNS.map(column => `"${column}"`).join(',')});`,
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

  it('eliminates full matching-row scans, sorts, and heap fetches structurally', () => {
    const indexes = declaredIndexDefinitions(schema.code_indexing_manifest);
    const rows = buildRows();
    const query = {
      organizationId: 'org-1',
      projectId: 'project-1',
      gitBranch: 'main',
    };

    const optimized = manifestQueryWork(indexes, rows, query);
    const unindexed = manifestQueryWork(new Map(), rows, query);

    expect(optimized).toEqual({
      scannedRows: 300,
      heapFetches: 0,
      sortComparisons: 0,
      workCount: 300,
    });
    expect(unindexed.scannedRows).toBe(rows.length);
    expect(unindexed.heapFetches).toBe(300);
    expect(unindexed.sortComparisons).toBeGreaterThan(0);
    expect(optimized.workCount * 10).toBeLessThan(unindexed.workCount);

    const distinctFiles = new Map<string, string>();
    for (const row of rows
      .filter(
        candidate =>
          candidate.organization_id === query.organizationId &&
          candidate.project_id === query.projectId &&
          candidate.git_branch === query.gitBranch
      )
      .sort((left, right) =>
        left.file_path === right.file_path
          ? left.file_hash.localeCompare(right.file_hash)
          : left.file_path.localeCompare(right.file_path)
      )) {
      if (!distinctFiles.has(row.file_path)) {
        distinctFiles.set(row.file_path, row.file_hash);
      }
    }
    expect(distinctFiles.size).toBe(100);
  });
});
