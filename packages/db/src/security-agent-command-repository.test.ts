/**
 * Guards the active-command partial indexes, the retry-safe concurrent
 * migration, and the compiled SQL contracts of the Security Agent command
 * repository. Like `migration-journal.test.ts` this runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';
import {
  deleteRetainedSecurityAgentCommands,
  listActiveSecurityAgentCommandsForOwner,
} from './security-agent-command-repository';

const MIGRATION_TAG = '0495_security_agent_commands_active_indexes';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const ORG_ACTIVE_INDEX = 'idx_security_agent_commands_org_active_created';
const USER_ACTIVE_INDEX = 'idx_security_agent_commands_user_active_created';

type WhereQuery = { sql: string; params: unknown[] };
type RepositoryDb = Parameters<typeof listActiveSecurityAgentCommandsForOwner>[0];
type ColumnIndexConfig = { order?: string; nulls?: string };

function indexOrderAndNulls(table: PgTable, indexName: string, columnPosition: number) {
  const index = getTableConfig(table).indexes.find(
    candidate => candidate.config.name === indexName
  );
  if (!index) throw new Error(`missing index ${indexName}`);
  const column = index.config.columns[columnPosition] as
    | { indexConfig?: ColumnIndexConfig }
    | undefined;
  return {
    order: column?.indexConfig?.order ?? 'asc',
    nulls: column?.indexConfig?.nulls ?? 'last',
  };
}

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

function readMigrationSql(): string {
  return fs.readFileSync(path.join(__dirname, 'migrations', MIGRATION_FILE), 'utf-8');
}

function compileSql(predicate: SQL | undefined): WhereQuery {
  if (!predicate) throw new Error('missing SQL predicate');
  return new PgDialect().sqlToQuery(predicate);
}

function createRecordingDb(options: { rows?: unknown[]; deleteRowCount?: number | null } = {}) {
  const rows = options.rows ?? [];
  const deleteRowCount = options.deleteRowCount ?? 0;
  const captured: {
    selectCalls: number;
    deleteCalls: number;
    selectWhere?: SQL;
    selectOrderBy: unknown[];
    selectLimit?: number;
    deleteWhere?: SQL;
  } = {
    selectCalls: 0,
    deleteCalls: 0,
    selectOrderBy: [],
  };

  const db = {
    select: () => {
      captured.selectCalls++;
      const chain = {
        from: () => chain,
        where: (predicate: SQL | undefined) => {
          captured.selectWhere = predicate;
          return chain;
        },
        orderBy: (...columns: unknown[]) => {
          captured.selectOrderBy = columns;
          return chain;
        },
        limit: (limit: number) => {
          captured.selectLimit = limit;
          return chain;
        },
        then: (onFulfilled: (value: unknown[]) => unknown) =>
          Promise.resolve(rows).then(onFulfilled),
      };
      return chain;
    },
    delete: () => {
      captured.deleteCalls++;
      return {
        where: (predicate: SQL | undefined) => {
          captured.deleteWhere = predicate;
          return Promise.resolve({ rowCount: deleteRowCount });
        },
        returning: () => {
          throw new Error('deleteRetainedSecurityAgentCommands must not stream RETURNING rows');
        },
      };
    },
    insert: () => {
      throw new Error('unexpected insert');
    },
    update: () => {
      throw new Error('unexpected update');
    },
  };

  return { db: db as unknown as RepositoryDb, captured };
}

function normalizeSql(sql: string): string {
  return sql.replace(/\s+/g, ' ').trim();
}

describe('security_agent_commands active indexes', () => {
  it('declares both concurrent partial active indexes in the schema', () => {
    const indexes = indexDefinitions(schema.security_agent_commands);

    const orgActive = indexes.get(ORG_ACTIVE_INDEX);
    expect(orgActive?.columns).toEqual(['owned_by_organization_id', 'created_at']);
    expect(indexOrderAndNulls(schema.security_agent_commands, ORG_ACTIVE_INDEX, 1)).toEqual({
      order: 'desc',
      nulls: 'first',
    });
    expect(orgActive?.unique).toBe(false);
    expect(orgActive?.concurrently).toBe(true);
    expect(orgActive?.where).toEqual({
      sql: `"security_agent_commands"."owned_by_organization_id" IS NOT NULL AND "security_agent_commands"."status" IN ('accepted', 'running')`,
      params: [],
    });

    const userActive = indexes.get(USER_ACTIVE_INDEX);
    expect(userActive?.columns).toEqual(['owned_by_user_id', 'created_at']);
    expect(indexOrderAndNulls(schema.security_agent_commands, USER_ACTIVE_INDEX, 1)).toEqual({
      order: 'desc',
      nulls: 'first',
    });
    expect(userActive?.unique).toBe(false);
    expect(userActive?.concurrently).toBe(true);
    expect(userActive?.where).toEqual({
      sql: `"security_agent_commands"."owned_by_user_id" IS NOT NULL AND "security_agent_commands"."status" IN ('accepted', 'running')`,
      params: [],
    });
  });

  it('keeps the existing indexes and check constraints unchanged', () => {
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

    const checks = getTableConfig(schema.security_agent_commands).checks.map(check => check.name);
    expect(checks).toEqual([
      'security_agent_commands_owner_check',
      'security_agent_commands_type_check',
      'security_agent_commands_origin_check',
      'security_agent_commands_status_check',
    ]);
  });

  it('links the generated snapshot to the previous migration and records both indexes', () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; when: number; tag: string }[] };
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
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
    const indexes = Object.keys(
      currentSnapshot.tables['public.security_agent_commands']?.indexes ?? {}
    );
    expect(indexes).toContain(ORG_ACTIVE_INDEX);
    expect(indexes).toContain(USER_ACTIVE_INDEX);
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
      `DROP INDEX CONCURRENTLY IF EXISTS "${ORG_ACTIVE_INDEX}";`,
      `CREATE INDEX CONCURRENTLY "${ORG_ACTIVE_INDEX}" ON "security_agent_commands" USING btree ("owned_by_organization_id","created_at" DESC NULLS FIRST) WHERE "security_agent_commands"."owned_by_organization_id" IS NOT NULL AND "security_agent_commands"."status" IN ('accepted', 'running');`,
      `DROP INDEX CONCURRENTLY IF EXISTS "${USER_ACTIVE_INDEX}";`,
      `CREATE INDEX CONCURRENTLY "${USER_ACTIVE_INDEX}" ON "security_agent_commands" USING btree ("owned_by_user_id","created_at" DESC NULLS FIRST) WHERE "security_agent_commands"."owned_by_user_id" IS NOT NULL AND "security_agent_commands"."status" IN ('accepted', 'running');`,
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
    expect(sql).not.toMatch(
      /IF NOT EXISTS\s+"(?:idx_security_agent_commands_org_active_created|idx_security_agent_commands_user_active_created)"/
    );
    expect(sql).not.toMatch(/CREATE (?:UNIQUE )?INDEX CONCURRENTLY IF NOT EXISTS/);
  });
});

describe('security agent command repository query contracts', () => {
  it('scopes active polling by owner with a literal active-status predicate and bounded order', async () => {
    const { db, captured } = createRecordingDb({ rows: [] });

    await listActiveSecurityAgentCommandsForOwner(db, { type: 'org', id: 'org-1' }, 25);

    expect(captured.selectCalls).toBe(1);
    expect(captured.selectLimit).toBe(25);
    const query = compileSql(captured.selectWhere);
    const sql = normalizeSql(query.sql);
    expect(sql).toContain(`"security_agent_commands"."owned_by_organization_id" = $1`);
    expect(sql).toContain(`status IN ('accepted', 'running')`);
    expect(query.params).toEqual(['org-1']);

    expect(captured.selectOrderBy).toHaveLength(1);
    const orderBy = normalizeSql(compileSql(captured.selectOrderBy[0] as SQL).sql).toLowerCase();
    expect(orderBy).toMatch(/created_at.*desc.*nulls first/);

    const userCall = createRecordingDb({ rows: [] });
    await listActiveSecurityAgentCommandsForOwner(userCall.db, { type: 'user', id: 'user-1' });
    const userQuery = compileSql(userCall.captured.selectWhere);
    expect(normalizeSql(userQuery.sql)).toContain(
      `"security_agent_commands"."owned_by_user_id" = $1`
    );
    expect(normalizeSql(userQuery.sql)).toContain(`status IN ('accepted', 'running')`);
    expect(userQuery.params).toEqual(['user-1']);
    expect(userCall.captured.selectLimit).toBe(100);
  });

  it('bounds retention deletes with LIMIT and FOR UPDATE SKIP LOCKED without RETURNING', async () => {
    const { db, captured } = createRecordingDb({ deleteRowCount: 4 });
    const terminalBefore = new Date('2026-01-02T03:04:05.000Z');

    await expect(deleteRetainedSecurityAgentCommands(db, terminalBefore)).resolves.toBe(4);

    expect(captured.deleteCalls).toBe(1);
    const query = compileSql(captured.deleteWhere);
    const sql = normalizeSql(query.sql);
    expect(sql).toMatch(/^id IN \( SELECT id FROM security_agent_commands/);
    expect(sql).toContain(`status IN ('succeeded', 'failed', 'no_op')`);
    expect(sql).toContain('updated_at < $1::timestamptz');
    expect(sql).toContain('LIMIT $2');
    expect(sql).toContain('FOR UPDATE SKIP LOCKED');
    expect(sql).not.toMatch(/RETURNING/i);
    expect(query.params).toEqual([terminalBefore.toISOString(), 1000]);
  });

  it('honors explicit limits, truncating fractional values and skipping non-positive work', async () => {
    const terminalBefore = new Date('2026-01-02T03:04:05.000Z');

    const custom = createRecordingDb({ deleteRowCount: 2 });
    await expect(deleteRetainedSecurityAgentCommands(custom.db, terminalBefore, 7.9)).resolves.toBe(
      2
    );
    expect(compileSql(custom.captured.deleteWhere).params).toEqual([
      terminalBefore.toISOString(),
      7,
    ]);

    for (const limit of [0, -1, -100, 0.9]) {
      const skipped = createRecordingDb({ deleteRowCount: 99 });
      await expect(
        deleteRetainedSecurityAgentCommands(skipped.db, terminalBefore, limit)
      ).resolves.toBe(0);
      expect(skipped.captured.deleteCalls).toBe(0);
    }

    for (const limit of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const invalid = createRecordingDb({ deleteRowCount: 99 });
      await expect(
        deleteRetainedSecurityAgentCommands(invalid.db, terminalBefore, limit)
      ).rejects.toBeInstanceOf(RangeError);
      expect(invalid.captured.deleteCalls).toBe(0);
    }
  });

  it('returns zero when the driver reports a null row count', async () => {
    const { db } = createRecordingDb({ deleteRowCount: null });
    await expect(
      deleteRetainedSecurityAgentCommands(db, new Date('2026-01-02T03:04:05.000Z'), 1)
    ).resolves.toBe(0);
  });
});
