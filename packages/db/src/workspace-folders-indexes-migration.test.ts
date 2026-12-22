/**
 * Guards the concurrent partial indexes added for workspace sidebar queries:
 * `IDX_cli_sessions_v2_standalone_session_scope` on
 * `cli_sessions_v2 (kilo_user_id, cloud_agent_session_scope_id)` and
 * `IDX_operation_ledgers_create_cloud_session_id` on
 * `operation_ledgers (kilo_user_id, ("canonical_result"->>'cloudAgentSessionId'))`.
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

const MIGRATION_TAG = '0556_workspace_folders_indexes';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const SESSION_SCOPE_INDEX = 'IDX_cli_sessions_v2_standalone_session_scope';
const CREATE_CLOUD_INDEX = 'IDX_operation_ledgers_create_cloud_session_id';
const SESSION_SCOPE_WHERE = `"cli_sessions_v2"."cloud_agent_worktree_id" IS NULL AND "cli_sessions_v2"."cloud_agent_session_scope_id" IS NOT NULL`;
const CREATE_CLOUD_WHERE = `"operation_ledgers"."domain" = 'session' AND "operation_ledgers"."intent" = 'create_cloud' AND "operation_ledgers"."canonical_result"->>'cloudAgentSessionId' IS NOT NULL`;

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
          where: where ? dialect.sqlToQuery(where) : null,
        },
      ];
    })
  );
}

function readMigrationSql(): string {
  return fs.readFileSync(path.join(__dirname, 'migrations', MIGRATION_FILE), 'utf-8');
}

describe('workspace folders indexes', () => {
  it('declares both partial indexes as concurrent in the schema', () => {
    const standaloneScope = indexDefinitions(schema.cli_sessions_v2).get(SESSION_SCOPE_INDEX);
    expect(standaloneScope).toEqual({
      columns: ['kilo_user_id', 'cloud_agent_session_scope_id'],
      unique: false,
      concurrently: true,
      where: { sql: SESSION_SCOPE_WHERE, params: [] },
    });

    const createCloud = indexDefinitions(schema.operation_ledgers).get(CREATE_CLOUD_INDEX);
    expect(createCloud).toEqual({
      columns: ['kilo_user_id', `("canonical_result"->>'cloudAgentSessionId')`],
      unique: false,
      concurrently: true,
      where: { sql: CREATE_CLOUD_WHERE, params: [] },
    });
  });

  it('links the generated snapshot to the previous migration and records both indexes', () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; when: number; tag: string }[] };
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(556);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe('0555_usage_v2_numeric_organization');
    for (const earlier of journal.entries.slice(0, journal.entries.indexOf(entry))) {
      expect(entry.when).toBeGreaterThan(earlier.when);
    }

    const readSnapshot = (idx: number) =>
      JSON.parse(
        fs.readFileSync(
          path.join(migrationsDir, 'meta', `${idx.toString().padStart(4, '0')}_snapshot.json`),
          'utf-8'
        )
      ) as {
        id: string;
        prevId: string;
        tables: Record<string, { indexes: Record<string, unknown> }>;
      };
    const previousSnapshot = readSnapshot(previous.idx);
    const currentSnapshot = readSnapshot(entry.idx);
    expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
    expect(currentSnapshot.tables['public.cli_sessions_v2']?.indexes[SESSION_SCOPE_INDEX]).toEqual({
      name: SESSION_SCOPE_INDEX,
      columns: [
        { expression: 'kilo_user_id', isExpression: false, asc: true, nulls: 'last' },
        {
          expression: 'cloud_agent_session_scope_id',
          isExpression: false,
          asc: true,
          nulls: 'last',
        },
      ],
      isUnique: false,
      where: SESSION_SCOPE_WHERE,
      concurrently: true,
      method: 'btree',
      with: {},
    });
    expect(currentSnapshot.tables['public.operation_ledgers']?.indexes[CREATE_CLOUD_INDEX]).toEqual(
      {
        name: CREATE_CLOUD_INDEX,
        columns: [
          { expression: 'kilo_user_id', isExpression: false, asc: true, nulls: 'last' },
          {
            expression: `("canonical_result"->>'cloudAgentSessionId')`,
            asc: true,
            isExpression: true,
            nulls: 'last',
          },
        ],
        isUnique: false,
        where: CREATE_CLOUD_WHERE,
        concurrently: true,
        method: 'btree',
        with: {},
      }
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
      `DROP INDEX CONCURRENTLY IF EXISTS "${SESSION_SCOPE_INDEX}";`,
      `CREATE INDEX CONCURRENTLY "${SESSION_SCOPE_INDEX}" ON "cli_sessions_v2" USING btree ("kilo_user_id","cloud_agent_session_scope_id") WHERE ${SESSION_SCOPE_WHERE};`,
      `DROP INDEX CONCURRENTLY IF EXISTS "${CREATE_CLOUD_INDEX}";`,
      `CREATE INDEX CONCURRENTLY "${CREATE_CLOUD_INDEX}" ON "operation_ledgers" USING btree ("kilo_user_id",("canonical_result"->>'cloudAgentSessionId')) WHERE ${CREATE_CLOUD_WHERE};`,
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
});
