/**
 * Guards the concurrent partial index for live cloud-agent candidate listing:
 * `IDX_cli_sessions_v2_cloud_agent_user_created` on `cli_sessions_v2
 * (kilo_user_id, created_at DESC NULLS FIRST)` filtered to top-level cloud
 * agent sessions. Like `migration-journal.test.ts` this reads generated files
 * and schema definitions only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0500_cli_sessions_v2_cloud_agent_candidates_index';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const INDEX_NAME = 'IDX_cli_sessions_v2_cloud_agent_user_created';
const PREDICATE_EXPECTATION =
  '"cli_sessions_v2"."parent_session_id" IS NULL AND "cli_sessions_v2"."cloud_agent_session_id" IS NOT NULL';
const MUTABLE_SESSION_COLUMNS = ['status', 'status_updated_at', 'last_activity_at', 'updated_at'];

type IndexColumn = { name: string; order: string; nulls: string };
type ColumnIndexConfig = { order?: string; nulls?: string };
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
            const indexConfig = (column as { indexConfig?: ColumnIndexConfig }).indexConfig;
            return {
              name: typeof name === 'string' ? name : dialect.sqlToQuery(column as SQL).sql,
              order: indexConfig?.order ?? 'asc',
              nulls: indexConfig?.nulls ?? 'last',
            };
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

function readActiveSessionsSource(): string {
  return fs.readFileSync(
    path.join(__dirname, '../../../apps/web/src/lib/active-sessions-list.ts'),
    'utf-8'
  );
}

type CandidateRow = {
  session_id: string;
  kilo_user_id: string;
  parent_session_id: string | null;
  cloud_agent_session_id: string | null;
  organization_id: string | null;
  created_at: string;
};

type OrganizationScope = string | null | undefined;

function matchesCandidate(
  row: CandidateRow,
  userId: string,
  scope: OrganizationScope,
  accessibleOrganizations: Set<string>
): boolean {
  if (row.kilo_user_id !== userId) return false;
  if (row.parent_session_id !== null) return false;
  if (row.cloud_agent_session_id === null) return false;
  if (scope === null) return row.organization_id === null;
  if (typeof scope === 'string') return row.organization_id === scope;
  return row.organization_id === null || accessibleOrganizations.has(row.organization_id);
}

/**
 * Deterministic model of the live cloud-agent candidate read. The partial
 * index serves both the row predicate and the newest-first ordering, so the
 * ordered scan reads only matching top-level cloud sessions. Without it, the
 * existing `(kilo_user_id, created_at)` index walks every CLI and subagent
 * session in the user's history and heap-fetches each row before filtering.
 */
function planCandidateScan(
  index: { columns: IndexColumn[]; where: WhereQuery | null } | undefined,
  rows: CandidateRow[],
  userId: string,
  scope: OrganizationScope,
  accessibleOrganizations: Set<string>,
  limit = 500
) {
  const [first, second] = index?.columns ?? [];
  const indexed =
    index?.where?.sql === PREDICATE_EXPECTATION &&
    first?.name === 'kilo_user_id' &&
    second?.name === 'created_at' &&
    second.order === 'desc' &&
    second.nulls === 'first';

  const userRows = rows.filter(row => row.kilo_user_id === userId);
  const candidates = userRows
    .filter(row => matchesCandidate(row, userId, scope, accessibleOrganizations))
    .sort((a, b) => b.created_at.localeCompare(a.created_at));
  const matchedRows = candidates.slice(0, limit).map(row => row.session_id);

  if (indexed) {
    return {
      rowsRead: matchedRows.length,
      heapFetches: matchedRows.length,
      sortComparisons: 0,
      total: matchedRows.length * 2,
      rows: matchedRows,
    };
  }

  const rowsRead = userRows.length;
  const heapFetches = userRows.length;
  const sortComparisons = Math.max(0, candidates.length - 1);
  return {
    rowsRead,
    heapFetches,
    sortComparisons,
    total: rowsRead + heapFetches + sortComparisons,
    rows: matchedRows,
  };
}

describe('cli_sessions_v2 live cloud-agent candidates partial index', () => {
  it('declares the concurrent partial index with newest-first created_at', () => {
    const indexes = indexDefinitions(schema.cli_sessions_v2);
    expect(indexes.get(INDEX_NAME)).toEqual({
      columns: [
        { name: 'kilo_user_id', order: 'asc', nulls: 'last' },
        { name: 'created_at', order: 'desc', nulls: 'first' },
      ],
      unique: false,
      concurrently: true,
      where: { sql: PREDICATE_EXPECTATION, params: [] },
    });
  });

  it('keeps existing cli_sessions_v2 indexes and omits mutable columns for HOT updates', () => {
    const indexes = indexDefinitions(schema.cli_sessions_v2);

    expect(indexes.get('IDX_cli_sessions_v2_user_created')).toEqual({
      columns: [
        { name: 'kilo_user_id', order: 'asc', nulls: 'last' },
        { name: 'created_at', order: 'asc', nulls: 'last' },
      ],
      unique: false,
      concurrently: true,
      where: null,
    });
    expect(indexes.get('UQ_cli_sessions_v2_cloud_agent_session_id')).toMatchObject({
      columns: [{ name: 'cloud_agent_session_id' }],
      unique: true,
    });
    expect(indexes.get('IDX_cli_sessions_v2_workspace_activity')).toMatchObject({
      unique: false,
      concurrently: true,
      where: {
        sql: `"cli_sessions_v2"."parent_session_id" IS NULL AND "cli_sessions_v2"."cloud_agent_worktree_id" IS NOT NULL`,
      },
    });
    expect(indexes.get('IDX_cli_sessions_v2_workspace_active')).toMatchObject({
      columns: [{ name: 'kilo_user_id' }, { name: 'cloud_agent_worktree_id' }],
      unique: false,
      concurrently: true,
      where: {
        sql: `"cli_sessions_v2"."parent_session_id" IS NULL AND "cli_sessions_v2"."status" IN ('question', 'permission', 'busy', 'retry')`,
      },
    });

    const candidate = indexes.get(INDEX_NAME);
    expect(candidate).toBeDefined();
    const indexColumnNames = candidate?.columns.map(column => column.name) ?? [];
    for (const column of MUTABLE_SESSION_COLUMNS) {
      expect(indexColumnNames).not.toContain(column);
    }
  });

  it('links the generated snapshot to the previous migration and records the index', () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; when: number; tag: string }[] };
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(500);
    expect(entry.tag).toBe(MIGRATION_TAG);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe('0499_github_signing_kms');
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
    expect(currentSnapshot.tables['public.cli_sessions_v2']?.indexes[INDEX_NAME]).toEqual({
      name: INDEX_NAME,
      columns: [
        { expression: 'kilo_user_id', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'created_at', isExpression: false, asc: false, nulls: 'first' },
      ],
      isUnique: false,
      where: PREDICATE_EXPECTATION,
      concurrently: true,
      method: 'btree',
      with: {},
    });
    for (const existing of [
      'IDX_cli_sessions_v2_user_created',
      'UQ_cli_sessions_v2_cloud_agent_session_id',
      'IDX_cli_sessions_v2_workspace_activity',
      'IDX_cli_sessions_v2_workspace_active',
    ]) {
      expect(currentSnapshot.tables['public.cli_sessions_v2']?.indexes[existing]).toBeDefined();
    }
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

  it('breaks out a retry-safe concurrent index build with no blocking DDL', () => {
    const sql = readMigrationSql();
    const tokens = sql.split('--> statement-breakpoint').map(token => token.trim());
    expect(tokens).toEqual([
      'COMMIT;',
      'SET statement_timeout = 0;',
      'SET lock_timeout = 0;',
      `DROP INDEX CONCURRENTLY IF EXISTS "${INDEX_NAME}";`,
      `CREATE INDEX CONCURRENTLY "${INDEX_NAME}" ON "cli_sessions_v2" USING btree ("kilo_user_id","created_at" DESC NULLS FIRST) WHERE ${PREDICATE_EXPECTATION};`,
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

  it('aligns the candidate query with the partial index and bounds scan work', () => {
    const source = readActiveSessionsSource();
    expect(source).toContain('eq(cli_sessions_v2.kilo_user_id, userId)');
    expect(source).toContain('isNull(cli_sessions_v2.parent_session_id)');
    expect(source).toContain('isNotNull(cli_sessions_v2.cloud_agent_session_id)');
    expect(source).toContain('.orderBy(desc(cli_sessions_v2.created_at))');
    expect(source).toContain('.limit(CLOUD_AGENT_CANDIDATE_LIMIT)');

    const rows: CandidateRow[] = [];
    for (let index = 0; index < 1000; index++) {
      rows.push({
        session_id: `cli-${index}`,
        kilo_user_id: 'user-1',
        parent_session_id: null,
        cloud_agent_session_id: null,
        organization_id: null,
        created_at: `2026-01-01T00:${(index % 60).toString().padStart(2, '0')}:00.000Z`,
      });
      rows.push({
        session_id: `subagent-${index}`,
        kilo_user_id: 'user-1',
        parent_session_id: `cli-${index}`,
        cloud_agent_session_id: `cloud-subagent-${index}`,
        organization_id: null,
        created_at: `2026-01-02T00:${(index % 60).toString().padStart(2, '0')}:00.000Z`,
      });
    }
    const topLevelCloud: CandidateRow[] = [
      {
        session_id: 'cloud-personal-old',
        kilo_user_id: 'user-1',
        parent_session_id: null,
        cloud_agent_session_id: 'cloud-p1',
        organization_id: null,
        created_at: '2026-01-03T00:00:00.000Z',
      },
      {
        session_id: 'cloud-personal-new',
        kilo_user_id: 'user-1',
        parent_session_id: null,
        cloud_agent_session_id: 'cloud-p2',
        organization_id: null,
        created_at: '2026-01-05T00:00:00.000Z',
      },
      {
        session_id: 'cloud-org-a',
        kilo_user_id: 'user-1',
        parent_session_id: null,
        cloud_agent_session_id: 'cloud-a1',
        organization_id: 'org-a',
        created_at: '2026-01-04T00:00:00.000Z',
      },
      {
        session_id: 'cloud-org-b',
        kilo_user_id: 'user-1',
        parent_session_id: null,
        cloud_agent_session_id: 'cloud-b1',
        organization_id: 'org-b',
        created_at: '2026-01-06T00:00:00.000Z',
      },
    ];
    rows.push(...topLevelCloud);

    const indexes = indexDefinitions(schema.cli_sessions_v2);
    const candidateIndex = indexes.get(INDEX_NAME);
    const legacyIndex = indexes.get('IDX_cli_sessions_v2_user_created');
    if (!legacyIndex) throw new Error('missing cli_sessions_v2 user_created index');
    const accessibleOrganizations = new Set(['org-a']);
    const legacyRowsRead = 2000 + topLevelCloud.length;

    const scopes: { scope: OrganizationScope; expected: string[] }[] = [
      {
        scope: null,
        expected: ['cloud-personal-new', 'cloud-personal-old'],
      },
      {
        scope: 'org-a',
        expected: ['cloud-org-a'],
      },
      {
        scope: undefined,
        expected: ['cloud-personal-new', 'cloud-org-a', 'cloud-personal-old'],
      },
    ];

    for (const { scope, expected } of scopes) {
      const indexed = planCandidateScan(
        candidateIndex,
        rows,
        'user-1',
        scope,
        accessibleOrganizations
      );
      const legacy = planCandidateScan(legacyIndex, rows, 'user-1', scope, accessibleOrganizations);

      expect(indexed.rows).toEqual(expected);
      expect(legacy.rows).toEqual(expected);
      expect(indexed.rowsRead).toBe(expected.length);
      expect(indexed.heapFetches).toBe(expected.length);
      expect(indexed.sortComparisons).toBe(0);
      expect(legacy.rowsRead).toBe(legacyRowsRead);
      expect(legacy.heapFetches).toBe(legacyRowsRead);
      expect(indexed.total).toBeLessThan(legacy.total / 100);
    }
  });
});
