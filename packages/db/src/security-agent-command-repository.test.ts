/**
 * Guards the partial active-status indexes on `security_agent_commands` and the
 * bounded retention delete in the command repository. Like
 * `migration-journal.test.ts` this reads generated files and compiles query
 * expressions locally, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';
import {
  DEFAULT_RETAINED_SECURITY_AGENT_COMMAND_DELETE_LIMIT,
  deleteRetainedSecurityAgentCommands,
  listActiveSecurityAgentCommandsForOwner,
} from './security-agent-command-repository';

const MIGRATION_TAG = '0497_security_agent_commands_active_partial_indexes';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const ORG_INDEX = 'idx_security_agent_commands_org_active_created';
const USER_INDEX = 'idx_security_agent_commands_user_active_created';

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
          where: where ? dialect.sqlToQuery(where) : null,
        },
      ];
    })
  );
}

function readMigrationSql(): string {
  return fs.readFileSync(path.join(__dirname, 'migrations', MIGRATION_FILE), 'utf-8');
}

type SelectCapture = { where?: SQL; orderBy?: SQL[]; limit?: number };
type DeleteCapture = { where?: SQL };

function createSelectDb(capture: SelectCapture, rows: unknown[] = []) {
  return {
    select: () => ({
      from: () => ({
        where: (where: SQL) => {
          capture.where = where;
          return {
            orderBy: (...orderBy: SQL[]) => {
              capture.orderBy = orderBy;
              return {
                limit: async (limit: number) => {
                  capture.limit = limit;
                  return rows;
                },
              };
            },
          };
        },
      }),
    }),
  } as unknown as Parameters<typeof listActiveSecurityAgentCommandsForOwner>[0];
}

function createDeleteDb(capture: DeleteCapture, rowCount: number | null, deleted = false) {
  let deleteCalls = 0;
  const db = {
    delete: () => {
      deleteCalls += 1;
      return {
        where: async (where: SQL) => {
          capture.where = where;
          if (deleted) throw new Error('unexpected RETURNING');
          return { rowCount };
        },
      };
    },
  };
  return {
    db: db as unknown as Parameters<typeof deleteRetainedSecurityAgentCommands>[0],
    deleteCalls: () => deleteCalls,
  };
}

describe('security_agent_commands active partial indexes', () => {
  it('declares both concurrent partial indexes in the schema', () => {
    const indexes = indexDefinitions(schema.security_agent_commands);

    expect(indexes.get(ORG_INDEX)).toEqual({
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
    expect(indexes.get(USER_INDEX)).toEqual({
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

  it('keeps the existing indexes and check constraints unchanged', () => {
    const indexes = indexDefinitions(schema.security_agent_commands);
    expect(indexes.get('idx_security_agent_commands_org_created')).toEqual({
      columns: [
        { name: 'owned_by_organization_id', order: 'asc', nulls: 'last' },
        { name: 'created_at', order: 'desc', nulls: 'last' },
      ],
      unique: false,
      concurrently: undefined,
      where: null,
    });
    expect(indexes.get('idx_security_agent_commands_user_created')).toEqual({
      columns: [
        { name: 'owned_by_user_id', order: 'asc', nulls: 'last' },
        { name: 'created_at', order: 'desc', nulls: 'last' },
      ],
      unique: false,
      concurrently: undefined,
      where: null,
    });
    expect(indexes.get('idx_security_agent_commands_status_updated')).toEqual({
      columns: [
        { name: 'status', order: 'asc', nulls: 'last' },
        { name: 'updated_at', order: 'asc', nulls: 'last' },
      ],
      unique: false,
      concurrently: undefined,
      where: null,
    });
    expect(indexes.get('idx_security_agent_commands_finding_created')).toBeDefined();
    expect(indexes.get('UQ_security_agent_commands_org_operation_key')).toBeDefined();
    expect(indexes.get('UQ_security_agent_commands_user_operation_key')).toBeDefined();

    const checks = getTableConfig(schema.security_agent_commands).checks.map(check => check.name);
    expect(checks).toEqual([
      'security_agent_commands_owner_check',
      'security_agent_commands_type_check',
      'security_agent_commands_origin_check',
      'security_agent_commands_status_check',
    ]);
  });

  it('links the generated snapshot to the previous migration and records the indexes', () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; when: number; tag: string }[] };
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(497);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe('0496_kilocode_users_user_numeric_id_covering_index');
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
    const indexes = currentSnapshot.tables['public.security_agent_commands']?.indexes ?? {};
    expect(indexes[ORG_INDEX]).toEqual({
      name: ORG_INDEX,
      columns: [
        { expression: 'owned_by_organization_id', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'created_at', isExpression: false, asc: false, nulls: 'first' },
      ],
      isUnique: false,
      concurrently: true,
      method: 'btree',
      where: `"security_agent_commands"."owned_by_organization_id" IS NOT NULL AND "security_agent_commands"."status" IN ('accepted', 'running')`,
      with: {},
    });
    expect(indexes[USER_INDEX]).toEqual({
      name: USER_INDEX,
      columns: [
        { expression: 'owned_by_user_id', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'created_at', isExpression: false, asc: false, nulls: 'first' },
      ],
      isUnique: false,
      concurrently: true,
      method: 'btree',
      where: `"security_agent_commands"."owned_by_user_id" IS NOT NULL AND "security_agent_commands"."status" IN ('accepted', 'running')`,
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
      `DROP INDEX CONCURRENTLY IF EXISTS "${ORG_INDEX}";`,
      `CREATE INDEX CONCURRENTLY "${ORG_INDEX}" ON "security_agent_commands" USING btree ("owned_by_organization_id","created_at" DESC NULLS FIRST) WHERE "security_agent_commands"."owned_by_organization_id" IS NOT NULL AND "security_agent_commands"."status" IN ('accepted', 'running');`,
      `DROP INDEX CONCURRENTLY IF EXISTS "${USER_INDEX}";`,
      `CREATE INDEX CONCURRENTLY "${USER_INDEX}" ON "security_agent_commands" USING btree ("owned_by_user_id","created_at" DESC NULLS FIRST) WHERE "security_agent_commands"."owned_by_user_id" IS NOT NULL AND "security_agent_commands"."status" IN ('accepted', 'running');`,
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
});

describe('security agent command repository queries', () => {
  it('filters active commands with a literal status predicate and owner column', async () => {
    const dialect = new PgDialect();
    const capture: SelectCapture = {};
    const rows = [{ id: 'command-1' }];
    await expect(
      listActiveSecurityAgentCommandsForOwner(
        createSelectDb(capture, rows),
        { type: 'user', id: 'user_123' },
        50
      )
    ).resolves.toBe(rows);

    if (!capture.where) throw new Error('missing where predicate');
    const where = dialect.sqlToQuery(capture.where);
    expect(where.sql).toContain(`"security_agent_commands"."owned_by_user_id" = $1`);
    expect(where.sql).toContain(`"security_agent_commands"."status" IN ('accepted', 'running')`);
    expect(where.sql).not.toContain('owned_by_organization_id');
    expect(where.params).toEqual(['user_123']);
    expect(capture.orderBy?.map(order => dialect.sqlToQuery(order).sql)).toEqual([
      `"security_agent_commands"."created_at" desc`,
    ]);
    expect(capture.limit).toBe(50);

    const orgCapture: SelectCapture = {};
    await listActiveSecurityAgentCommandsForOwner(createSelectDb(orgCapture), {
      type: 'org',
      id: 'org_456',
    });
    if (!orgCapture.where) throw new Error('missing org where predicate');
    const orgWhere = dialect.sqlToQuery(orgCapture.where);
    expect(orgWhere.sql).toContain(`"security_agent_commands"."owned_by_organization_id" = $1`);
    expect(orgWhere.sql).toContain(`"security_agent_commands"."status" IN ('accepted', 'running')`);
    expect(orgWhere.params).toEqual(['org_456']);
    expect(orgCapture.limit).toBe(100);
  });

  it('deletes retained terminal commands in a bounded batch without RETURNING', async () => {
    const dialect = new PgDialect();
    const terminalBefore = new Date('2026-01-01T00:00:00.000Z');
    const capture: DeleteCapture = {};
    const { db, deleteCalls } = createDeleteDb(capture, 7);

    await expect(deleteRetainedSecurityAgentCommands(db, terminalBefore)).resolves.toBe(7);
    expect(deleteCalls()).toBe(1);
    if (!capture.where) throw new Error('missing delete predicate');
    const query = dialect.sqlToQuery(capture.where);
    expect(query.sql).toContain(
      `WHERE "security_agent_commands"."status" IN ('succeeded', 'failed', 'no_op')`
    );
    expect(query.sql).toContain(`"security_agent_commands"."updated_at" < $1::timestamptz`);
    expect(query.sql).toContain('LIMIT $2');
    expect(query.sql).toContain('FOR UPDATE SKIP LOCKED');
    expect(query.params).toEqual([
      terminalBefore.toISOString(),
      DEFAULT_RETAINED_SECURITY_AGENT_COMMAND_DELETE_LIMIT,
    ]);
    expect(DEFAULT_RETAINED_SECURITY_AGENT_COMMAND_DELETE_LIMIT).toBe(1000);

    const customCapture: DeleteCapture = {};
    const custom = createDeleteDb(customCapture, 3);
    const customDeleted = await deleteRetainedSecurityAgentCommands(custom.db, terminalBefore, 25);
    expect(customDeleted).toBe(3);
    if (!customCapture.where) throw new Error('missing custom delete predicate');
    expect(dialect.sqlToQuery(customCapture.where).params).toEqual([
      terminalBefore.toISOString(),
      25,
    ]);

    const nullCountCapture: DeleteCapture = {};
    const nullCount = createDeleteDb(nullCountCapture, null);
    const nullCountDeleted = await deleteRetainedSecurityAgentCommands(
      nullCount.db,
      terminalBefore
    );
    expect(nullCountDeleted).toBe(0);
  });

  it('rejects non-positive or non-integer limits before deleting', async () => {
    const terminalBefore = new Date('2026-01-01T00:00:00.000Z');
    for (const limit of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      const capture: DeleteCapture = {};
      const { db, deleteCalls } = createDeleteDb(capture, 1);
      await expect(deleteRetainedSecurityAgentCommands(db, terminalBefore, limit)).rejects.toThrow(
        RangeError
      );
      expect(deleteCalls()).toBe(0);
      expect(capture.where).toBeUndefined();
    }
  });
});
