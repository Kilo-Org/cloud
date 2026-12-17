/**
 * Guards the concurrent partial index for the live cloud-agent candidate query:
 * `IDX_cli_sessions_v2_user_cloud_root_created` on
 * `cli_sessions_v2 (kilo_user_id, created_at DESC NULLS FIRST)` scoped to
 * top-level cloud-agent sessions.
 * Like `migration-journal.test.ts` this reads the generated files and schema
 * definitions only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0492_cli_sessions_v2_cloud_agent_candidates_index';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const INDEX_NAME = 'IDX_cli_sessions_v2_user_cloud_root_created';
const CLOUD_ROOT_WHERE =
  '"cli_sessions_v2"."parent_session_id" IS NULL AND "cli_sessions_v2"."cloud_agent_session_id" IS NOT NULL';

type IndexColumn = { expression: string; order: string; nulls: string };
type ColumnIndexConfig = { order?: string; nulls?: string };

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
              expression: typeof name === 'string' ? name : dialect.sqlToQuery(column as SQL).sql,
              order: indexConfig?.order ?? 'asc',
              nulls: indexConfig?.nulls ?? 'last',
            };
          }),
          unique: index.config.unique,
          concurrently: index.config.concurrently,
          where: where ? dialect.sqlToQuery(where) : null,
        },
      ];
    })
  );
}

function readMigrationSql(): string {
  return fs.readFileSync(path.join(__dirname, 'migrations', MIGRATION_FILE), 'utf-8');
}

type SyntheticSession = {
  session_id: string;
  kilo_user_id: string;
  created_at: string;
  parent_session_id: string | null;
  cloud_agent_session_id: string | null;
  organization_id: string | null;
};

type OrganizationMode = string | null | undefined;

/**
 * Deterministic model of the live cloud-agent candidate query: a partial index
 * matching the top-level cloud predicate walks only cloud roots for the user in
 * `created_at DESC` order, while the legacy user index must walk and
 * heap-fetch every CLI and subagent session in the user's history. Both
 * indexes can be scanned backwards for `created_at DESC`, so neither sorts.
 */
function candidateScanWork(
  index: { columns: IndexColumn[]; where: { sql: string } | null } | undefined,
  rows: SyntheticSession[],
  userId: string,
  organizationId: OrganizationMode,
  limit: number
): { indexEntries: number; heapFetches: number; sortComparisons: number; total: number } {
  if (!index) {
    const matching = rows.filter(row => row.kilo_user_id === userId);
    return {
      indexEntries: rows.length,
      heapFetches: rows.length,
      sortComparisons: Math.max(0, matching.length - 1),
      total: rows.length * 2 + Math.max(0, matching.length - 1),
    };
  }

  const userFirst = index.columns[0]?.expression === 'kilo_user_id';
  const matchesPredicate =
    index.where?.sql === CLOUD_ROOT_WHERE &&
    index.where.sql.includes('"parent_session_id" IS NULL') &&
    index.where.sql.includes('"cloud_agent_session_id" IS NOT NULL');
  const createdAt = index.columns[1];
  const orderedNewestFirst =
    createdAt?.expression === 'created_at' &&
    ((createdAt.order === 'desc' && createdAt.nulls === 'first') ||
      (createdAt.order === 'asc' && createdAt.nulls === 'last'));

  let candidates = rows.filter(row => {
    if (userFirst && row.kilo_user_id !== userId) return false;
    if (
      matchesPredicate &&
      (row.parent_session_id !== null || row.cloud_agent_session_id === null)
    ) {
      return false;
    }
    if (typeof organizationId === 'string') return row.organization_id === organizationId;
    if (organizationId === null) return row.organization_id === null;
    return true;
  });
  if (orderedNewestFirst) {
    candidates = [...candidates].sort((a, b) => (a.created_at < b.created_at ? 1 : -1));
  }
  candidates = candidates.slice(0, limit);

  const indexEntries = rows.filter(row => {
    if (userFirst && row.kilo_user_id !== userId) return false;
    if (
      matchesPredicate &&
      (row.parent_session_id !== null || row.cloud_agent_session_id === null)
    ) {
      return false;
    }
    return true;
  }).length;
  const heapFetches = indexEntries;
  const sortComparisons = orderedNewestFirst ? 0 : Math.max(0, candidates.length - 1);
  return {
    indexEntries,
    heapFetches,
    sortComparisons,
    total: indexEntries + heapFetches + sortComparisons,
  };
}

function syntheticSessions(): SyntheticSession[] {
  const rows: SyntheticSession[] = [];
  let newest = 0;
  const created = () => {
    const second = newest++;
    const minutes = Math.floor(second / 60);
    const seconds = second % 60;
    return `2026-01-01T00:${minutes.toString().padStart(2, '0')}:${seconds.toString().padStart(2, '0')}Z`;
  };

  for (let i = 0; i < 1200; i++) {
    rows.push({
      session_id: `cli-${i}`,
      kilo_user_id: 'user-1',
      created_at: created(),
      parent_session_id: null,
      cloud_agent_session_id: null,
      organization_id: i % 2 === 0 ? null : 'org-a',
    });
  }
  for (let i = 0; i < 800; i++) {
    rows.push({
      session_id: `child-${i}`,
      kilo_user_id: 'user-1',
      created_at: created(),
      parent_session_id: `root-${i}`,
      cloud_agent_session_id: `cloud-child-${i}`,
      organization_id: null,
    });
  }
  for (let i = 0; i < 100; i++) {
    rows.push({
      session_id: `root-${i}`,
      kilo_user_id: 'user-1',
      created_at: created(),
      parent_session_id: null,
      cloud_agent_session_id: `cloud-root-${i}`,
      organization_id: i < 50 ? null : i < 80 ? 'org-a' : 'org-b',
    });
  }
  return rows;
}

describe('cli_sessions_v2 cloud-agent candidates index', () => {
  it('declares the concurrent partial index in the schema', () => {
    const indexes = indexDefinitions(schema.cli_sessions_v2);

    expect(indexes.get(INDEX_NAME)).toEqual({
      columns: [
        { expression: 'kilo_user_id', order: 'asc', nulls: 'last' },
        { expression: 'created_at', order: 'desc', nulls: 'first' },
      ],
      unique: false,
      concurrently: true,
      where: { sql: CLOUD_ROOT_WHERE, params: [] },
    });
  });

  it('keeps frequently updated columns out of the index keys and predicate', () => {
    const index = indexDefinitions(schema.cli_sessions_v2).get(INDEX_NAME);
    if (!index) throw new Error('missing cloud-agent candidates index');
    const indexed = index.columns.map(column => column.expression);
    for (const column of ['status', 'status_updated_at', 'last_activity_at', 'updated_at']) {
      expect(indexed).not.toContain(column);
      expect(index.where?.sql).not.toContain(column);
    }
  });

  it('keeps the existing cli_sessions_v2 indexes unchanged', () => {
    const indexes = indexDefinitions(schema.cli_sessions_v2);

    expect(indexes.get('IDX_cli_sessions_v2_user_created')).toEqual({
      columns: [
        { expression: 'kilo_user_id', order: 'asc', nulls: 'last' },
        { expression: 'created_at', order: 'asc', nulls: 'last' },
      ],
      unique: false,
      concurrently: true,
      where: null,
    });
    expect(indexes.get('IDX_cli_sessions_v2_user_activity')).toEqual({
      columns: [
        { expression: 'kilo_user_id', order: 'asc', nulls: 'last' },
        {
          expression:
            'coalesce("cli_sessions_v2"."last_activity_at", "cli_sessions_v2"."created_at")',
          order: 'asc',
          nulls: 'last',
        },
      ],
      unique: false,
      concurrently: true,
      where: null,
    });
    expect(indexes.get('IDX_cli_sessions_v2_workspace_activity')).toEqual({
      columns: [
        { expression: 'kilo_user_id', order: 'asc', nulls: 'last' },
        { expression: 'cloud_agent_worktree_id', order: 'asc', nulls: 'last' },
        {
          expression:
            'coalesce("cli_sessions_v2"."last_activity_at", "cli_sessions_v2"."created_at") DESC',
          order: 'asc',
          nulls: 'last',
        },
        { expression: 'session_id', order: 'desc', nulls: 'last' },
      ],
      unique: false,
      concurrently: true,
      where: {
        sql: '"cli_sessions_v2"."parent_session_id" IS NULL AND "cli_sessions_v2"."cloud_agent_worktree_id" IS NOT NULL',
        params: [],
      },
    });
    expect(indexes.get('IDX_cli_sessions_v2_workspace_active')).toEqual({
      columns: [
        { expression: 'kilo_user_id', order: 'asc', nulls: 'last' },
        { expression: 'cloud_agent_worktree_id', order: 'asc', nulls: 'last' },
      ],
      unique: false,
      concurrently: true,
      where: {
        sql: '"cli_sessions_v2"."parent_session_id" IS NULL AND "cli_sessions_v2"."status" IN (\'question\', \'permission\', \'busy\', \'retry\')',
        params: [],
      },
    });
  });

  it('links the generated snapshot to the previous migration and records the index', () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; when: number; tag: string }[] };
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(492);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe('0491_bouncer_usage_event_outbox_retention_indexes');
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
    const tableIndexes = currentSnapshot.tables['public.cli_sessions_v2']?.indexes;
    expect(tableIndexes?.[INDEX_NAME]).toEqual({
      name: INDEX_NAME,
      columns: [
        { expression: 'kilo_user_id', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'created_at', isExpression: false, asc: false, nulls: 'first' },
      ],
      isUnique: false,
      where: CLOUD_ROOT_WHERE,
      concurrently: true,
      method: 'btree',
      with: {},
    });
    expect(Object.keys(tableIndexes ?? {})).toEqual(
      expect.arrayContaining([
        'IDX_cli_sessions_v2_user_created',
        'IDX_cli_sessions_v2_user_activity',
        'IDX_cli_sessions_v2_workspace_activity',
        'IDX_cli_sessions_v2_workspace_active',
        INDEX_NAME,
      ])
    );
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
      `CREATE INDEX CONCURRENTLY "${INDEX_NAME}" ON "cli_sessions_v2" USING btree ("kilo_user_id","created_at" DESC NULLS FIRST) WHERE ${CLOUD_ROOT_WHERE};`,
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

  it('matches the live cloud-agent candidate query predicates', () => {
    const source = fs.readFileSync(
      path.join(__dirname, '../../../apps/web/src/lib/active-sessions-list.ts'),
      'utf-8'
    );
    expect(source).toContain('eq(cli_sessions_v2.kilo_user_id, userId)');
    expect(source).toContain('isNull(cli_sessions_v2.parent_session_id)');
    expect(source).toContain('isNotNull(cli_sessions_v2.cloud_agent_session_id)');
    expect(source).toContain('isNull(cli_sessions_v2.organization_id)');
    expect(source).toContain('eq(cli_sessions_v2.organization_id, organizationId)');
    expect(source).toContain('orderBy(desc(cli_sessions_v2.created_at))');
    expect(source).toContain('limit(CLOUD_AGENT_CANDIDATE_LIMIT)');
  });

  it('bounds ordered index scan work for every organization filter mode', () => {
    const indexes = indexDefinitions(schema.cli_sessions_v2);
    const candidateIndex = indexes.get(INDEX_NAME);
    const legacyIndex = indexes.get('IDX_cli_sessions_v2_user_created');
    if (!candidateIndex || !legacyIndex) throw new Error('missing cli_sessions_v2 indexes');

    const rows = syntheticSessions();
    for (const organizationId of [undefined, null, 'org-a'] as OrganizationMode[]) {
      const indexed = candidateScanWork(candidateIndex, rows, 'user-1', organizationId, 500);
      const legacy = candidateScanWork(legacyIndex, rows, 'user-1', organizationId, 500);

      expect(indexed.sortComparisons).toBe(0);
      expect(indexed.indexEntries).toBe(100);
      expect(legacy.indexEntries).toBe(2100);
      expect(indexed.total).toBeLessThan(legacy.total / 10);
    }
  });
});
