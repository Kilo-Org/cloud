/**
 * Guards the active-status partial indexes on `security_agent_commands` and
 * their matching owner-poll query, plus the bounded retention deletion. Like
 * `migration-journal.test.ts` this reads generated files, schema definitions,
 * and compiled Drizzle SQL only, so it runs without a database.
 */
import { beforeEach, describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import { EventEmitter } from 'node:events';
import * as fs from 'fs';
import * as path from 'path';
import type pg from 'pg';
import { getWorkerDb } from './client';
import {
  DEFAULT_RETAINED_SECURITY_AGENT_COMMAND_DELETE_LIMIT,
  deleteRetainedSecurityAgentCommands,
  listActiveSecurityAgentCommandsForOwner,
} from './security-agent-command-repository';
import * as schema from './schema';

const MIGRATION_TAG = '0501_security_agent_commands_active_owner_indexes';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const ORG_INDEX_NAME = 'idx_security_agent_commands_org_active_created';
const USER_INDEX_NAME = 'idx_security_agent_commands_user_active_created';

type WhereQuery = { sql: string; params: unknown[] };
type RecordedQuery = { text: string; values: unknown[] };
type QueryCallback = (error: Error | null, result: unknown) => void;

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
          where: where ? (dialect.sqlToQuery(where) as WhereQuery) : null,
        },
      ];
    })
  );
}

function indexColumnOrder(table: PgTable, name: string): string[] {
  const index = getTableConfig(table).indexes.find(candidate => candidate.config.name === name);
  if (!index) throw new Error(`missing index ${name}`);
  return index.config.columns.map(column => {
    const typed = column as {
      name?: string;
      indexConfig?: { order?: string; nulls?: string };
    };
    const sort = typed.indexConfig?.order ?? 'asc';
    const nulls = typed.indexConfig?.nulls ?? 'last';
    return `${typed.name ?? 'expression'} ${sort} ${nulls}`.toUpperCase();
  });
}

function readMigrationSql(): string {
  return fs.readFileSync(path.join(__dirname, 'migrations', MIGRATION_FILE), 'utf-8');
}

function normalizeSql(sql: string): string {
  return sql.replace(/\s+/g, ' ').trim();
}

class RecordingClient extends EventEmitter {
  static instances: RecordingClient[] = [];
  static deleteRowCount = 0;
  readonly queries: RecordedQuery[] = [];
  readonly PromiseImpl: PromiseConstructorLike;
  ended = false;
  _queryable = true;
  _ending = false;

  constructor(config?: { Promise?: PromiseConstructorLike }) {
    super();
    this.PromiseImpl = config?.Promise ?? Promise;
    RecordingClient.instances.push(this);
  }

  connect(callback: (error?: Error) => void): void {
    callback();
  }

  query(
    config: string | { text: string; values?: unknown },
    values?: unknown,
    callback?: QueryCallback
  ): PromiseLike<unknown> | undefined {
    const text = typeof config === 'string' ? config : config.text;
    const configValues = typeof config === 'object' && config !== null ? config.values : undefined;
    const params = Array.isArray(values) ? values : Array.isArray(configValues) ? configValues : [];
    this.queries.push({ text, values: params });
    const isDelete = /^\s*delete\b/i.test(text);
    const result = {
      command: isDelete ? 'DELETE' : 'SELECT',
      rowCount: isDelete ? RecordingClient.deleteRowCount : 0,
      rows: [],
      fields: [],
    };
    const done = typeof values === 'function' ? (values as QueryCallback) : callback;
    if (!done) {
      return new this.PromiseImpl(resolve => resolve(result));
    }
    queueMicrotask(() => done(null, result));
    return undefined;
  }

  end(callback?: () => void): void {
    this.ended = true;
    this._ending = true;
    this._queryable = false;
    callback?.();
  }
}

function recordingDb() {
  const start = RecordingClient.instances.length;
  const db = getWorkerDb('postgres://worker.example/db', {
    Client: RecordingClient as unknown as new () => pg.ClientBase,
  });
  return {
    db,
    queries: () => RecordingClient.instances.slice(start).flatMap(client => client.queries),
  };
}

beforeEach(() => {
  RecordingClient.instances = [];
  RecordingClient.deleteRowCount = 0;
});

describe('security_agent_commands active owner indexes', () => {
  it('declares concurrent partial active-status indexes for both owner branches', () => {
    const indexes = indexDefinitions(schema.security_agent_commands);

    expect(indexes.get(ORG_INDEX_NAME)).toEqual({
      columns: ['owned_by_organization_id', 'created_at'],
      unique: false,
      concurrently: true,
      where: {
        sql: `"security_agent_commands"."owned_by_organization_id" IS NOT NULL AND "security_agent_commands"."status" IN ('accepted', 'running')`,
        params: [],
      },
    });
    expect(indexes.get(USER_INDEX_NAME)).toEqual({
      columns: ['owned_by_user_id', 'created_at'],
      unique: false,
      concurrently: true,
      where: {
        sql: `"security_agent_commands"."owned_by_user_id" IS NOT NULL AND "security_agent_commands"."status" IN ('accepted', 'running')`,
        params: [],
      },
    });
  });

  it('keeps the existing indexes and check constraints unchanged', () => {
    const config = getTableConfig(schema.security_agent_commands);
    const indexes = indexDefinitions(schema.security_agent_commands);

    expect(indexes.get('idx_security_agent_commands_org_created')).toEqual({
      columns: ['owned_by_organization_id', 'created_at'],
      unique: false,
      concurrently: undefined,
      where: null,
    });
    expect(indexes.get('idx_security_agent_commands_user_created')).toEqual({
      columns: ['owned_by_user_id', 'created_at'],
      unique: false,
      concurrently: undefined,
      where: null,
    });
    expect(indexes.get('idx_security_agent_commands_status_updated')).toEqual({
      columns: ['status', 'updated_at'],
      unique: false,
      concurrently: undefined,
      where: null,
    });
    expect(indexes.get('idx_security_agent_commands_finding_created')).toEqual({
      columns: ['finding_id', 'created_at'],
      unique: false,
      concurrently: undefined,
      where: null,
    });
    expect(indexes.get('UQ_security_agent_commands_org_operation_key')).toEqual({
      columns: ['owned_by_organization_id', 'operation_key'],
      unique: true,
      concurrently: true,
      where: {
        sql: `"security_agent_commands"."owned_by_organization_id" IS NOT NULL AND "security_agent_commands"."operation_key" IS NOT NULL`,
        params: [],
      },
    });
    expect(indexes.get('UQ_security_agent_commands_user_operation_key')).toEqual({
      columns: ['owned_by_user_id', 'operation_key'],
      unique: true,
      concurrently: true,
      where: {
        sql: `"security_agent_commands"."owned_by_user_id" IS NOT NULL AND "security_agent_commands"."operation_key" IS NOT NULL`,
        params: [],
      },
    });

    expect(config.checks.map(check => check.name)).toEqual([
      'security_agent_commands_owner_check',
      'security_agent_commands_type_check',
      'security_agent_commands_origin_check',
      'security_agent_commands_status_check',
    ]);
  });

  it('links the snapshot to the journal and keeps the schema diff empty', async () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; when: number; tag: string }[] };
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(entry.idx).toBe(501);
    expect(entry.when).toBeGreaterThan(previous.when);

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
    const snapshotPath = path.join(migrationsDir, 'meta', '0501_snapshot.json');
    const snapshotJson = fs.readFileSync(snapshotPath, 'utf-8');
    const currentSnapshot = JSON.parse(snapshotJson) as {
      id: string;
      prevId: string;
      tables: Record<string, { indexes: Record<string, unknown> }>;
    };
    expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
    expect(
      Object.keys(currentSnapshot.tables['public.security_agent_commands']?.indexes ?? {})
    ).toEqual(expect.arrayContaining([ORG_INDEX_NAME, USER_INDEX_NAME]));

    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-redundant-type-constituents -- drizzle-kit API types
    const latestSnapshot: Parameters<typeof generateMigration>[0] & { id: string } =
      JSON.parse(snapshotJson);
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

  it('polls active commands with a literal status predicate and bounded owner index scan', async () => {
    const { db, queries } = recordingDb();

    await listActiveSecurityAgentCommandsForOwner(db, { type: 'org', id: 'org-1' });
    await listActiveSecurityAgentCommandsForOwner(db, { type: 'user', id: 'user-1' }, 25);

    const recorded = queries();
    expect(recorded).toHaveLength(2);
    const orgQuery = recorded[0];
    const userQuery = recorded[1];
    if (!orgQuery || !userQuery) throw new Error('missing recorded queries');

    const orgSql = normalizeSql(orgQuery.text);
    expect(orgSql).toContain(`"security_agent_commands"."status" IN ('accepted', 'running')`);
    expect(orgSql).toContain(`"security_agent_commands"."owned_by_organization_id" = $1`);
    expect(orgSql.toLowerCase()).toContain('order by "security_agent_commands"."created_at" desc');
    expect(orgSql.toLowerCase()).toContain('limit $2');
    expect(orgQuery.values).toEqual(['org-1', 100]);

    const userSql = normalizeSql(userQuery.text);
    expect(userSql).toContain(`"security_agent_commands"."status" IN ('accepted', 'running')`);
    expect(userSql).toContain(`"security_agent_commands"."owned_by_user_id" = $1`);
    expect(userSql.toLowerCase()).toContain('order by "security_agent_commands"."created_at" desc');
    expect(userSql.toLowerCase()).toContain('limit $2');
    expect(userQuery.values).toEqual(['user-1', 25]);

    const indexes = indexDefinitions(schema.security_agent_commands);
    const orgIndex = indexes.get(ORG_INDEX_NAME);
    const userIndex = indexes.get(USER_INDEX_NAME);
    expect(orgIndex?.where?.sql).toBe(
      `"security_agent_commands"."owned_by_organization_id" IS NOT NULL AND "security_agent_commands"."status" IN ('accepted', 'running')`
    );
    expect(userIndex?.where?.sql).toBe(
      `"security_agent_commands"."owned_by_user_id" IS NOT NULL AND "security_agent_commands"."status" IN ('accepted', 'running')`
    );
    // PostgreSQL matches ORDER BY created_at DESC (which defaults to NULLS FIRST)
    // against a DESC NULLS FIRST index; DESC NULLS LAST cannot serve the sort.
    expect(orgSql).toContain('order by "security_agent_commands"."created_at" desc');
    expect(orgSql).not.toContain('nulls last');
    expect(userSql).toContain('order by "security_agent_commands"."created_at" desc');
    expect(userSql).not.toContain('nulls last');
    expect(indexColumnOrder(schema.security_agent_commands, ORG_INDEX_NAME)).toEqual([
      'OWNED_BY_ORGANIZATION_ID ASC LAST',
      'CREATED_AT DESC FIRST',
    ]);
    expect(indexColumnOrder(schema.security_agent_commands, USER_INDEX_NAME)).toEqual([
      'OWNED_BY_USER_ID ASC LAST',
      'CREATED_AT DESC FIRST',
    ]);
  });

  it('bounds retained deletion with a lock-safe subquery and no returning stream', async () => {
    const { db, queries } = recordingDb();
    RecordingClient.deleteRowCount = 11;
    const terminalBefore = new Date('2026-01-01T00:00:00.000Z');

    await expect(deleteRetainedSecurityAgentCommands(db, terminalBefore)).resolves.toBe(11);

    const recorded = queries();
    expect(recorded).toHaveLength(1);
    const query = recorded[0];
    if (!query) throw new Error('missing recorded query');
    const text = normalizeSql(query.text);

    expect(text).toMatch(
      /^delete from "security_agent_commands" where "security_agent_commands"\."id" in \(select "id" from "security_agent_commands" where /i
    );
    expect(text).toContain(
      `"security_agent_commands"."status" IN ('succeeded', 'failed', 'no_op')`
    );
    expect(text).toContain(`"security_agent_commands"."updated_at" < $1::timestamptz`);
    expect(text.toLowerCase()).toContain('limit $2');
    expect(text.toLowerCase()).toContain('for update skip locked');
    expect(text.toLowerCase()).not.toContain('order by');
    expect(text.toLowerCase()).not.toMatch(/\breturning\b/);
    expect(query.values).toEqual([
      terminalBefore.toISOString(),
      DEFAULT_RETAINED_SECURITY_AGENT_COMMAND_DELETE_LIMIT,
    ]);
  });

  it('honors an explicit positive limit and skips non-positive or non-finite limits', async () => {
    const { db, queries } = recordingDb();
    const terminalBefore = new Date('2026-01-01T00:00:00.000Z');

    await expect(deleteRetainedSecurityAgentCommands(db, terminalBefore, 25)).resolves.toBe(0);
    const recorded = queries();
    expect(recorded).toHaveLength(1);
    const query = recorded[0];
    if (!query) throw new Error('missing recorded query');
    expect(normalizeSql(query.text).toLowerCase()).toContain('limit $2');
    expect(query.values).toEqual([terminalBefore.toISOString(), 25]);

    for (const limit of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const skipped = recordingDb();
      await expect(
        deleteRetainedSecurityAgentCommands(skipped.db, terminalBefore, limit)
      ).resolves.toBe(0);
      expect(skipped.queries()).toEqual([]);
    }
  });
});
