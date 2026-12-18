/**
 * Guards the concurrent partial index added to `cli_sessions_v2` for live
 * cloud-agent candidate queries. Like `migration-journal.test.ts` this reads
 * the generated files and schema definitions only, so it runs without a
 * database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0507_cli_sessions_v2_cloud_agent_candidates_index';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const INDEX_NAME = 'IDX_cli_sessions_v2_user_cloud_agent_created';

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

describe('cli_sessions_v2 cloud-agent candidate index', () => {
  it('declares the concurrent partial candidate index in the schema', () => {
    const indexes = indexDefinitions(schema.cli_sessions_v2);

    expect(indexes.get(INDEX_NAME)).toEqual({
      columns: [
        { name: 'kilo_user_id', order: 'asc', nulls: 'last' },
        { name: 'created_at', order: 'desc', nulls: 'first' },
      ],
      unique: false,
      concurrently: true,
      where: {
        sql: '"cli_sessions_v2"."parent_session_id" IS NULL AND "cli_sessions_v2"."cloud_agent_session_id" IS NOT NULL',
        params: [],
      },
    });
  });

  it('keeps every existing cli_sessions_v2 index unchanged', () => {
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
    expect(indexes.get('UQ_cli_sessions_v2_cloud_agent_session_id')).toEqual({
      columns: [{ name: 'cloud_agent_session_id', order: 'asc', nulls: 'last' }],
      unique: true,
      concurrently: undefined,
      where: {
        sql: '"cli_sessions_v2"."cloud_agent_session_id" is not null',
        params: [],
      },
    });
    expect(indexes.get('IDX_cli_sessions_v2_workspace_activity')).toEqual({
      columns: [
        { name: 'kilo_user_id', order: 'asc', nulls: 'last' },
        { name: 'cloud_agent_worktree_id', order: 'asc', nulls: 'last' },
        {
          name: 'coalesce("cli_sessions_v2"."last_activity_at", "cli_sessions_v2"."created_at") DESC',
          order: 'asc',
          nulls: 'last',
        },
        { name: 'session_id', order: 'desc', nulls: 'last' },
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
        { name: 'kilo_user_id', order: 'asc', nulls: 'last' },
        { name: 'cloud_agent_worktree_id', order: 'asc', nulls: 'last' },
      ],
      unique: false,
      concurrently: true,
      where: {
        sql: `"cli_sessions_v2"."parent_session_id" IS NULL AND "cli_sessions_v2"."status" IN ('question', 'permission', 'busy', 'retry')`,
        params: [],
      },
    });
  });

  it('chains journal idx 507 and snapshot to 0506 with no pending schema diff', async () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const metaDir = path.join(migrationsDir, 'meta');
    const journal = JSON.parse(fs.readFileSync(path.join(metaDir, '_journal.json'), 'utf-8')) as {
      entries: { idx: number; when: number; tag: string }[];
    };
    const entry = journal.entries.find(item => item.tag === MIGRATION_TAG);
    expect(entry?.idx).toBe(507);
    const previous = journal.entries.find(item => item.idx === 506);
    expect(previous).toBeDefined();
    expect(entry?.when).toBeGreaterThan(previous?.when ?? Infinity);

    const previousSnapshot = JSON.parse(
      fs.readFileSync(path.join(metaDir, '0506_snapshot.json'), 'utf-8')
    ) as { id: string };
    const snapshotPath = path.join(metaDir, '0507_snapshot.json');
    const latestSnapshot: Parameters<typeof generateMigration>[0] & { id: string; prevId: string } =
      JSON.parse(fs.readFileSync(snapshotPath, 'utf-8'));
    expect(latestSnapshot.prevId).toBe(previousSnapshot.id);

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
      `CREATE INDEX CONCURRENTLY "${INDEX_NAME}" ON "cli_sessions_v2" USING btree ("kilo_user_id","created_at" DESC NULLS FIRST) WHERE "cli_sessions_v2"."parent_session_id" IS NULL AND "cli_sessions_v2"."cloud_agent_session_id" IS NOT NULL;`,
      'RESET lock_timeout;',
      'RESET statement_timeout;',
      'BEGIN;',
    ]);

    // Strip the allowed concurrent forms; any remaining CREATE/DROP INDEX is a
    // blocking build, and no ALTER TABLE may touch the table.
    const withoutConcurrent = sql
      .replace(/DROP INDEX CONCURRENTLY IF EXISTS "[^"]+"/g, '')
      .replace(/CREATE (?:UNIQUE )?INDEX CONCURRENTLY/g, '');
    expect(withoutConcurrent).not.toMatch(/CREATE (?:UNIQUE )?INDEX\b/);
    expect(withoutConcurrent).not.toMatch(/DROP INDEX\b/);
    expect(withoutConcurrent).not.toMatch(/ALTER TABLE\b/);
    expect(sql).not.toMatch(/CREATE (?:UNIQUE )?INDEX(?! CONCURRENTLY)/);
    expect(sql).not.toMatch(/CREATE (?:UNIQUE )?INDEX CONCURRENTLY IF NOT EXISTS/);
  });

  it('matches the index predicate and order to the live cloud-agent candidate query', () => {
    const source = readActiveSessionsSource();
    expect(source).toContain('eq(cli_sessions_v2.kilo_user_id, userId)');
    expect(source).toContain('isNull(cli_sessions_v2.parent_session_id)');
    expect(source).toContain('isNotNull(cli_sessions_v2.cloud_agent_session_id)');
    expect(source).toContain('.orderBy(desc(cli_sessions_v2.created_at))');
    expect(source).toContain('.limit(CLOUD_AGENT_CANDIDATE_LIMIT)');
    // All three organizationId modes stay served by the same leading columns.
    expect(source).toContain('organizationId === null');
    expect(source).toContain("typeof organizationId === 'string'");
    expect(source).toContain(
      'activeOrganizationAccessSql(cli_sessions_v2.organization_id, userId)'
    );

    const candidate = indexDefinitions(schema.cli_sessions_v2).get(INDEX_NAME);
    expect(candidate?.where?.sql).toBe(
      '"cli_sessions_v2"."parent_session_id" IS NULL AND "cli_sessions_v2"."cloud_agent_session_id" IS NOT NULL'
    );
    // The ordered walk is (kilo_user_id equality, created_at DESC ... LIMIT),
    // so both filters and the descending sort must live in the partial index.
    expect(candidate?.columns).toEqual([
      { name: 'kilo_user_id', order: 'asc', nulls: 'last' },
      { name: 'created_at', order: 'desc', nulls: 'first' },
    ]);
  });

  it('walks only top-level cloud-agent rows for the ordered candidate scan', () => {
    const candidate = indexDefinitions(schema.cli_sessions_v2).get(INDEX_NAME);
    const whereSql = candidate?.where?.sql ?? '';
    const enforcesTopLevelCloudAgent =
      /"cli_sessions_v2"\."parent_session_id" IS NULL/.test(whereSql) &&
      /"cli_sessions_v2"\."cloud_agent_session_id" IS NOT NULL/.test(whereSql);

    const rows = Array.from({ length: 10_000 }, (_, i) => ({
      parentSessionId: i % 50 === 0 || i % 10 === 1 ? null : 'parent',
      cloudAgentSessionId: i % 50 === 0 ? `agent-${i}` : null,
    }));
    const scannedRows = enforcesTopLevelCloudAgent
      ? rows.filter(row => row.parentSessionId === null && row.cloudAgentSessionId !== null)
      : rows;

    expect(scannedRows).toHaveLength(200);
    expect(scannedRows.length).toBeLessThan(rows.length / 10);
    expect(
      scannedRows.every(row => row.parentSessionId === null && row.cloudAgentSessionId !== null)
    ).toBe(true);
  });
});
