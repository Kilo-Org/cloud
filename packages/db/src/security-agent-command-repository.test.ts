import { describe, expect, it } from '@jest/globals';
import { sql, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import * as fs from 'fs';
import * as path from 'path';
import {
  deleteRetainedSecurityAgentCommands,
  listActiveSecurityAgentCommandsForOwner,
} from './security-agent-command-repository';

type RecordedQuery = {
  selectFrom: string[];
  selectWhere: unknown;
  selectOrderBy: unknown[];
  selectLimit: number | undefined;
  selectFor: { mode: string; options: unknown }[];
  deleteWhere: unknown;
  returningCalls: number;
};

class FakeSelect implements PromiseLike<unknown> {
  constructor(
    private readonly state: RecordedQuery,
    private readonly rows: unknown[]
  ) {}

  from(table: { name?: string }): this {
    this.state.selectFrom.push(String(table.name));
    return this;
  }

  where(condition: unknown): this {
    this.state.selectWhere = condition;
    return this;
  }

  orderBy(...columns: unknown[]): this {
    this.state.selectOrderBy = columns;
    return this;
  }

  limit(limit: number): this {
    this.state.selectLimit = limit;
    return this;
  }

  for(mode: string, options?: unknown): SQL {
    this.state.selectFor.push({ mode, options });
    return sql.raw(
      '(SELECT "id" FROM "security_agent_commands" WHERE ... LIMIT ... FOR UPDATE SKIP LOCKED)'
    );
  }

  then<TResult1 = unknown, TResult2 = never>(
    onfulfilled?: ((value: unknown) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null
  ): Promise<TResult1 | TResult2> {
    return Promise.resolve(this.rows).then(onfulfilled, onrejected);
  }
}

class FakeDelete implements PromiseLike<unknown> {
  constructor(
    private readonly state: RecordedQuery,
    private readonly rowCount: number
  ) {}

  where(condition: unknown): this {
    this.state.deleteWhere = condition;
    return this;
  }

  returning(): this {
    this.state.returningCalls += 1;
    return this;
  }

  then<TResult1 = unknown, TResult2 = never>(
    onfulfilled?: ((value: unknown) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null
  ): Promise<TResult1 | TResult2> {
    const result =
      this.state.returningCalls > 0
        ? [{ id: 'deleted-id' }]
        : { rowCount: this.rowCount, rows: [] };
    return Promise.resolve(result).then(onfulfilled, onrejected);
  }
}

function createFakeDb(rowCount = 7, selectRows: unknown[] = []) {
  const state: RecordedQuery = {
    selectFrom: [],
    selectWhere: undefined,
    selectOrderBy: [],
    selectLimit: undefined,
    selectFor: [],
    deleteWhere: undefined,
    returningCalls: 0,
  };
  const db = {
    select: () => new FakeSelect(state, selectRows),
    delete: () => new FakeDelete(state, rowCount),
  };
  return { db, state };
}

const dialect = new PgDialect();

describe('listActiveSecurityAgentCommandsForOwner', () => {
  it('uses a literal active status predicate so the partial active indexes apply', async () => {
    const { db, state } = createFakeDb();

    await listActiveSecurityAgentCommandsForOwner(
      db as unknown as Parameters<typeof listActiveSecurityAgentCommandsForOwner>[0],
      { type: 'org', id: 'org-id' }
    );

    const compiled = dialect.sqlToQuery(state.selectWhere as SQL);
    expect(compiled.sql).toContain(`"security_agent_commands"."status" IN ('accepted', 'running')`);
    expect(compiled.params).toEqual(['org-id']);
    expect(state.selectLimit).toBe(100);
  });
});

describe('deleteRetainedSecurityAgentCommands', () => {
  it('bounds deletion with a locking subquery and returns rowCount without RETURNING', async () => {
    const { db, state } = createFakeDb(7);
    const terminalBefore = new Date('2026-01-01T00:00:00.000Z');

    const deleted = await deleteRetainedSecurityAgentCommands(
      db as unknown as Parameters<typeof deleteRetainedSecurityAgentCommands>[0],
      terminalBefore
    );

    expect(deleted).toBe(7);
    expect(state.returningCalls).toBe(0);
    expect(state.selectLimit).toBe(1_000);
    expect(state.selectFor).toEqual([{ mode: 'update', options: { skipLocked: true } }]);
    const selectCondition = dialect.sqlToQuery(state.selectWhere as SQL);
    expect(selectCondition.params).toEqual([
      'succeeded',
      'failed',
      'no_op',
      terminalBefore.toISOString(),
    ]);
    const deleteCondition = dialect.sqlToQuery(state.deleteWhere as SQL);
    expect(deleteCondition.sql).toContain('FOR UPDATE SKIP LOCKED');
  });

  it('honors a custom batch limit and skips querying for non-positive limits', async () => {
    const { db, state } = createFakeDb(3);
    await deleteRetainedSecurityAgentCommands(
      db as unknown as Parameters<typeof deleteRetainedSecurityAgentCommands>[0],
      new Date('2026-01-01T00:00:00.000Z'),
      250
    );
    expect(state.selectLimit).toBe(250);

    const skipped = createFakeDb();
    await expect(
      deleteRetainedSecurityAgentCommands(
        skipped.db as unknown as Parameters<typeof deleteRetainedSecurityAgentCommands>[0],
        new Date('2026-01-01T00:00:00.000Z'),
        0
      )
    ).resolves.toBe(0);
    expect(skipped.state.selectFrom).toEqual([]);
    expect(skipped.state.deleteWhere).toBeUndefined();
  });
});

describe('security_agent_commands active partial indexes migration', () => {
  const migrationSql = fs.readFileSync(
    path.join(
      __dirname,
      'migrations',
      '0500_security_agent_commands_active_partial_indexes.sql'
    ),
    'utf-8'
  );

  it('declares and builds both active partial indexes concurrently', () => {
    expect(migrationSql.split('--> statement-breakpoint').map(token => token.trim())).toEqual([
      'COMMIT;',
      'SET statement_timeout = 0;',
      'SET lock_timeout = 0;',
      'DROP INDEX CONCURRENTLY IF EXISTS "idx_security_agent_commands_org_active_created";',
      `CREATE INDEX CONCURRENTLY "idx_security_agent_commands_org_active_created" ON "security_agent_commands" USING btree ("owned_by_organization_id","created_at" DESC NULLS FIRST) WHERE "security_agent_commands"."owned_by_organization_id" IS NOT NULL AND "security_agent_commands"."status" IN ('accepted', 'running');`,
      'DROP INDEX CONCURRENTLY IF EXISTS "idx_security_agent_commands_user_active_created";',
      `CREATE INDEX CONCURRENTLY "idx_security_agent_commands_user_active_created" ON "security_agent_commands" USING btree ("owned_by_user_id","created_at" DESC NULLS FIRST) WHERE "security_agent_commands"."owned_by_user_id" IS NOT NULL AND "security_agent_commands"."status" IN ('accepted', 'running');`,
      'RESET lock_timeout;',
      'RESET statement_timeout;',
      'BEGIN;',
    ]);
  });
});
