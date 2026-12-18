/**
 * Guards the partial active-status indexes on `security_agent_commands` and the
 * bounded retention delete. Like `migration-journal.test.ts` this reads the
 * generated files and schema definitions only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import type { WorkerDb } from './client';
import * as schema from './schema';
import {
  DEFAULT_RETAINED_SECURITY_AGENT_COMMAND_DELETE_LIMIT,
  deleteRetainedSecurityAgentCommands,
  listActiveSecurityAgentCommandsForOwner,
} from './security-agent-command-repository';

const MIGRATION_TAG = '0503_security_agent_commands_active_indexes';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const ORG_INDEX_NAME = 'idx_security_agent_commands_org_active_created';
const USER_INDEX_NAME = 'idx_security_agent_commands_user_active_created';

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

function recordingDeleteDb(rowCount: number | null) {
  const dialect = new PgDialect();
  const queries: WhereQuery[] = [];
  let deleteCalls = 0;
  let returningCalls = 0;
  let queriedTable: unknown;

  const db = {
    delete: (table: unknown) => {
      queriedTable = table;
      deleteCalls++;
      return {
        where: (condition: SQL) => {
          queries.push(dialect.sqlToQuery(condition) as WhereQuery);
          const result = Promise.resolve({ rowCount }) as Promise<{ rowCount: number | null }> & {
            returning: () => Promise<unknown[]>;
          };
          result.returning = () => {
            returningCalls++;
            return Promise.resolve([]);
          };
          return result;
        },
      };
    },
  } as unknown as Pick<WorkerDb, 'delete' | 'insert' | 'select' | 'update'>;

  return {
    db,
    queries,
    get deleteCalls() {
      return deleteCalls;
    },
    get returningCalls() {
      return returningCalls;
    },
    get queriedTable() {
      return queriedTable;
    },
  };
}

describe('security_agent_commands active partial indexes', () => {
  it('declares both active-status indexes as concurrent partial indexes ordered by created_at desc', () => {
    const indexes = indexDefinitions(schema.security_agent_commands);

    expect(indexes.get(ORG_INDEX_NAME)).toEqual({
      columns: [
        { name: 'owned_by_organization_id', order: 'asc', nulls: 'last' },
        { name: 'created_at', order: 'desc', nulls: 'first' },
      ],
      unique: false,
      concurrently: true,
      where: {
        sql: `"security_agent_commands"."owned_by_organization_id" IS NOT NULL AND "security_agent_commands"."status" IN ('accepted', 'running')`,
        params: [],
      },
    });
    expect(indexes.get(USER_INDEX_NAME)).toEqual({
      columns: [
        { name: 'owned_by_user_id', order: 'asc', nulls: 'last' },
        { name: 'created_at', order: 'desc', nulls: 'first' },
      ],
      unique: false,
      concurrently: true,
      where: {
        sql: `"security_agent_commands"."owned_by_user_id" IS NOT NULL AND "security_agent_commands"."status" IN ('accepted', 'running')`,
        params: [],
      },
    });
  });

  it('keeps the pre-existing indexes and check constraints unchanged', () => {
    const config = getTableConfig(schema.security_agent_commands);
    expect(config.indexes.map(index => index.config.name)).toEqual([
      'idx_security_agent_commands_org_created',
      'idx_security_agent_commands_user_created',
      'idx_security_agent_commands_status_updated',
      'idx_security_agent_commands_finding_created',
      ORG_INDEX_NAME,
      USER_INDEX_NAME,
      'UQ_security_agent_commands_org_operation_key',
      'UQ_security_agent_commands_user_operation_key',
    ]);
    expect(config.checks.map(check => check.name)).toEqual([
      'security_agent_commands_owner_check',
      'security_agent_commands_type_check',
      'security_agent_commands_origin_check',
      'security_agent_commands_status_check',
    ]);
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

  it('uses retry-safe concurrent index statements with no blocking DDL', () => {
    const sql = readMigrationSql();
    const tokens = sql.split('--> statement-breakpoint').map(token => token.trim());
    expect(tokens).toEqual([
      'COMMIT;',
      'SET statement_timeout = 0;',
      'SET lock_timeout = 0;',
      `DROP INDEX CONCURRENTLY IF EXISTS "${ORG_INDEX_NAME}";`,
      `CREATE INDEX CONCURRENTLY "${ORG_INDEX_NAME}" ON "security_agent_commands" USING btree ("owned_by_organization_id","created_at" DESC NULLS FIRST) WHERE "security_agent_commands"."owned_by_organization_id" IS NOT NULL AND "security_agent_commands"."status" IN ('accepted', 'running');`,
      `DROP INDEX CONCURRENTLY IF EXISTS "${USER_INDEX_NAME}";`,
      `CREATE INDEX CONCURRENTLY "${USER_INDEX_NAME}" ON "security_agent_commands" USING btree ("owned_by_user_id","created_at" DESC NULLS FIRST) WHERE "security_agent_commands"."owned_by_user_id" IS NOT NULL AND "security_agent_commands"."status" IN ('accepted', 'running');`,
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

function recordingSelectDb() {
  const dialect = new PgDialect();
  const queries: WhereQuery[] = [];

  const db = {
    select: () => ({
      from: () => ({
        where: (condition: SQL) => {
          queries.push(dialect.sqlToQuery(condition) as WhereQuery);
          return {
            orderBy: () => ({
              limit: () => Promise.resolve([]),
            }),
          };
        },
      }),
    }),
  } as unknown as Pick<WorkerDb, 'delete' | 'insert' | 'select' | 'update'>;

  return { db, queries };
}

describe('listActiveSecurityAgentCommandsForOwner', () => {
  it('filters active statuses with a literal SQL predicate for partial index matching', async () => {
    const recorder = recordingSelectDb();

    await expect(
      listActiveSecurityAgentCommandsForOwner(recorder.db, { type: 'user', id: 'owner-1' })
    ).resolves.toEqual([]);

    expect(recorder.queries).toHaveLength(1);
    const query = recorder.queries[0];
    if (!query) throw new Error('expected a select query');
    expect(query.sql).toContain(`"security_agent_commands"."status" IN ('accepted', 'running')`);
    expect(query.params).toEqual(['owner-1']);
  });
});

describe('deleteRetainedSecurityAgentCommands', () => {
  const terminalBefore = new Date('2026-04-01T12:00:00.000Z');

  it('bounds the delete with LIMIT and FOR UPDATE SKIP LOCKED and does not stream returned ids', async () => {
    const recorder = recordingDeleteDb(7);

    await expect(deleteRetainedSecurityAgentCommands(recorder.db, terminalBefore)).resolves.toBe(7);

    expect(recorder.queriedTable).toBe(schema.security_agent_commands);
    expect(recorder.deleteCalls).toBe(1);
    expect(recorder.returningCalls).toBe(0);
    expect(recorder.queries).toHaveLength(1);

    const query = recorder.queries[0];
    if (!query) throw new Error('expected a delete query');
    expect(query.sql).toContain('"security_agent_commands"."id" IN (');
    expect(query.sql).toMatch(/SELECT id\s+FROM security_agent_commands/);
    expect(query.sql).toMatch(/WHERE status IN \('succeeded', 'failed', 'no_op'\)/);
    expect(query.sql).toMatch(/AND updated_at < \$\d+/);
    expect(query.sql).toMatch(/LIMIT \$\d+/);
    expect(query.sql).toContain('FOR UPDATE SKIP LOCKED');
    expect(query.sql).not.toMatch(/\bORDER BY\b/);
    expect(query.sql).not.toMatch(/\bRETURNING\b/);
    expect(query.params).toEqual([
      terminalBefore.toISOString(),
      DEFAULT_RETAINED_SECURITY_AGENT_COMMAND_DELETE_LIMIT,
    ]);
  });

  it('accepts an explicit delete limit from callers', async () => {
    const recorder = recordingDeleteDb(3);

    await expect(
      deleteRetainedSecurityAgentCommands(recorder.db, terminalBefore, 25)
    ).resolves.toBe(3);

    expect(recorder.queries).toHaveLength(1);
    expect(recorder.queries[0]?.params).toEqual([terminalBefore.toISOString(), 25]);
  });

  it('returns zero when rowCount is unavailable', async () => {
    const recorder = recordingDeleteDb(null);

    await expect(deleteRetainedSecurityAgentCommands(recorder.db, terminalBefore)).resolves.toBe(0);
  });

  it.each([
    0,
    -1,
    1.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    Number.MAX_SAFE_INTEGER + 1,
  ])('returns zero without querying when the limit is %p', async limit => {
    const recorder = recordingDeleteDb(5);

    await expect(
      deleteRetainedSecurityAgentCommands(recorder.db, terminalBefore, limit)
    ).resolves.toBe(0);
    expect(recorder.deleteCalls).toBe(0);
  });
});
