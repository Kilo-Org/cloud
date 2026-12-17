/**
 * Guards the concurrent partial index on cli_sessions_v2 for live cloud-agent
 * candidates. Like `migration-journal.test.ts` this reads the generated files
 * and schema definitions only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0495_cli_sessions_v2_cloud_agent_candidates_index';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const INDEX_NAME = 'IDX_cli_sessions_v2_user_cloud_agent_created';
const INDEX_PREDICATE = `"cli_sessions_v2"."parent_session_id" IS NULL AND "cli_sessions_v2"."cloud_agent_session_id" IS NOT NULL`;

type WhereQuery = { sql: string; params: unknown[] };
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
            const columnConfig = (column as { indexConfig?: ColumnIndexConfig }).indexConfig;
            return {
              name: typeof name === 'string' ? name : dialect.sqlToQuery(column as SQL).sql,
              order: columnConfig?.order ?? 'asc',
              nulls: columnConfig?.nulls ?? 'last',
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

function readRepoFile(relativePath: string): string {
  return fs.readFileSync(path.join(__dirname, '..', '..', '..', relativePath), 'utf-8');
}

type SyntheticSession = {
  session_id: string;
  kilo_user_id: string;
  parent_session_id: string | null;
  cloud_agent_session_id: string | null;
  created_at: string;
};

type CandidateIndex = {
  columns: { name: string; order: string; nulls: string }[];
  where: { sql: string } | null;
};

/**
 * Deterministic model of the live cloud-agent candidate lookup for one user:
 * the partial index visits only top-level cloud-agent rows in created_at
 * order, while the unfiltered user_created index must walk and heap-fetch every
 * CLI and subagent session row to evaluate the predicates.
 */
function liveCloudAgentCandidateWork(
  index: CandidateIndex | undefined,
  rows: SyntheticSession[],
  userId: string,
  limit: number
): number {
  const userRows = rows
    .filter(row => row.kilo_user_id === userId)
    .sort((a, b) => b.created_at.localeCompare(a.created_at));
  const matchesPredicate =
    index?.where?.sql === INDEX_PREDICATE &&
    index.columns[0]?.name === 'kilo_user_id' &&
    index.columns[1]?.name === 'created_at' &&
    index.columns[1].order === 'desc' &&
    index.columns[1].nulls === 'first';

  if (matchesPredicate) {
    const candidates = userRows.filter(
      row => row.parent_session_id === null && row.cloud_agent_session_id !== null
    );
    return Math.min(candidates.length, limit);
  }

  let visited = 0;
  let matched = 0;
  for (const row of userRows) {
    visited++;
    if (row.parent_session_id === null && row.cloud_agent_session_id !== null) {
      matched++;
      if (matched === limit) break;
    }
  }
  // Heap-fetching every visited row to test the two partial predicates costs
  // another read per visited index entry.
  return visited * 2;
}

describe('cli_sessions_v2 cloud-agent candidates index', () => {
  it('declares the concurrent partial index in the schema', () => {
    const indexes = indexDefinitions(schema.cli_sessions_v2);

    expect(indexes.get(INDEX_NAME)).toEqual({
      columns: [
        { name: 'kilo_user_id', order: 'asc', nulls: 'last' },
        { name: 'created_at', order: 'desc', nulls: 'first' },
      ],
      unique: false,
      concurrently: true,
      where: { sql: INDEX_PREDICATE, params: [] },
    });
  });

  it('keeps the existing cli_sessions_v2 indexes unchanged', () => {
    const indexes = indexDefinitions(schema.cli_sessions_v2);

    expect([...indexes.keys()]).toEqual([
      'IDX_cli_sessions_v2_parent_session_id_kilo_user_id',
      'IDX_cli_sessions_v2_profile_id',
      'UQ_cli_sessions_v2_public_id',
      'UQ_cli_sessions_v2_cloud_agent_session_id',
      'IDX_cli_sessions_v2_organization_id',
      'IDX_cli_sessions_v2_user_updated',
      'IDX_cli_sessions_v2_user_activity',
      'IDX_cli_sessions_v2_briefing_activity',
      'IDX_cli_sessions_v2_user_created',
      INDEX_NAME,
      'IDX_cli_sessions_v2_user_worktree_updated',
      'IDX_cli_sessions_v2_workspace_activity',
      'IDX_cli_sessions_v2_workspace_active',
      'cli_sessions_v2_git_url_branch_idx',
      'IDX_cli_sessions_v2_git_url_pr_number',
    ]);
    expect(indexes.get('IDX_cli_sessions_v2_user_created')).toEqual({
      columns: [
        { name: 'kilo_user_id', order: 'asc', nulls: 'last' },
        { name: 'created_at', order: 'asc', nulls: 'last' },
      ],
      unique: false,
      concurrently: true,
      where: null,
    });
    expect(indexes.get(INDEX_NAME)).toBeDefined();
    expect(indexes.get('UQ_cli_sessions_v2_cloud_agent_session_id')?.unique).toBe(true);
    expect(indexes.get('IDX_cli_sessions_v2_workspace_active')?.concurrently).toBe(true);
  });

  it('links the generated snapshot to the previous migration and records the index', () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; when: number; tag: string }[] };
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(495);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe('0494_device_session_realtime_closes_lookup_indexes');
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
      where: INDEX_PREDICATE,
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
      `DROP INDEX CONCURRENTLY IF EXISTS "${INDEX_NAME}";`,
      `CREATE INDEX CONCURRENTLY "${INDEX_NAME}" ON "cli_sessions_v2" USING btree ("kilo_user_id","created_at" DESC NULLS FIRST) WHERE ${INDEX_PREDICATE};`,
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
    expect(sql).not.toContain('CREATE INDEX CONCURRENTLY IF NOT EXISTS');
  });

  it('matches the live cloud-agent candidate query predicates', () => {
    const source = readRepoFile('apps/web/src/lib/active-sessions-list.ts');

    expect(source).toContain('eq(cli_sessions_v2.kilo_user_id, userId)');
    expect(source).toContain('isNull(cli_sessions_v2.parent_session_id)');
    expect(source).toContain('isNotNull(cli_sessions_v2.cloud_agent_session_id)');
    expect(source).toContain('.orderBy(desc(cli_sessions_v2.created_at))');
    expect(source).toContain('.limit(CLOUD_AGENT_CANDIDATE_LIMIT)');
    // The organization and liveness predicates narrow the same candidate rows
    // in every scope mode, so the partial index serves unfiltered, personal and
    // organization-scoped calls alike.
    expect(source).toContain('const orgPredicate =');
    expect(source).toContain('organizationId === undefined');
    expect(source).toContain(
      'activeOrganizationAccessSql(cli_sessions_v2.organization_id, userId)'
    );
    expect(source).toContain('livePredicate');

    const candidateIndex = indexDefinitions(schema.cli_sessions_v2).get(INDEX_NAME);
    expect(candidateIndex?.where?.sql).toBe(
      `"cli_sessions_v2"."parent_session_id" IS NULL AND "cli_sessions_v2"."cloud_agent_session_id" IS NOT NULL`
    );
  });

  it('reduces live cloud-agent candidate scan work to matching rows', () => {
    const rows: SyntheticSession[] = [];
    for (let session = 0; session < 2_000; session++) {
      const cloudAgent = session % 10 === 0;
      const topLevelCloudAgent = session === 0;
      rows.push({
        session_id: `ses_${session}`,
        kilo_user_id: 'user-1',
        parent_session_id: cloudAgent && !topLevelCloudAgent ? 'ses_parent' : null,
        cloud_agent_session_id: cloudAgent ? `agent_${session}` : null,
        created_at: `2026-01-01T${String(Math.floor(session / 60) % 24).padStart(2, '0')}:${String(session % 60).padStart(2, '0')}:00Z`,
      });
    }
    const indexed = indexDefinitions(schema.cli_sessions_v2).get(INDEX_NAME);
    const limit = 1;

    const unindexedWork = liveCloudAgentCandidateWork(undefined, rows, 'user-1', limit);
    const indexedWork = liveCloudAgentCandidateWork(indexed, rows, 'user-1', limit);

    expect(indexedWork).toBe(1);
    expect(indexedWork).toBeLessThan(unindexedWork / 100);
  });
});
