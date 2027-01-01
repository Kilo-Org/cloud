/**
 * Guards the partial active-status indexes on `security_agent_commands` and the
 * bounded retention delete. Like `migration-journal.test.ts` this reads the
 * generated files and schema definitions only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import {
  SECURITY_COMMAND_ACTIVE_STATUSES,
  SECURITY_COMMAND_ACTIVE_STATUS_SQL,
  SECURITY_COMMAND_FAILURE_RESULT_CODE,
  SECURITY_COMMAND_STATUS_SQL,
  SECURITY_COMMAND_TERMINAL_STATUSES,
  SECURITY_COMMAND_TERMINAL_STATUS_SQL,
} from '@kilocode/app-shared/security-agent';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig } from 'drizzle-orm/pg-core';
import type { WorkerDb } from './client';
import * as schema from './schema';
import {
  detailedIndexDefinitions,
  readMigrationJournal,
  readMigrationSql,
  type WhereQuery,
} from './__tests__/migration-test-helpers';
import {
  DEFAULT_RETAINED_SECURITY_AGENT_COMMAND_DELETE_LIMIT,
  deleteRetainedSecurityAgentCommands,
  isTerminalSecurityAgentCommandTransitionOutcome,
  listActiveSecurityAgentCommandsForOwner,
  markSecurityAgentCommandQueueAdmissionFailed,
  markSecurityAgentCommandRetriesExhausted,
  reconcileStaleSecurityAgentCommands,
} from './security-agent-command-repository';

const MIGRATION_TAG = '0503_security_agent_commands_active_indexes';
const ORG_INDEX_NAME = 'idx_security_agent_commands_org_active_created';
const USER_INDEX_NAME = 'idx_security_agent_commands_user_active_created';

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
    const indexes = detailedIndexDefinitions(schema.security_agent_commands);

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

  it('derives the status check constraint from the shared status list', () => {
    const config = getTableConfig(schema.security_agent_commands);
    const statusCheck = config.checks.find(
      check => check.name === 'security_agent_commands_status_check'
    );
    expect(statusCheck).toBeDefined();
    const dialect = new PgDialect();
    expect(dialect.sqlToQuery(statusCheck?.value as SQL).sql).toBe(
      `"security_agent_commands"."status" IN (${SECURITY_COMMAND_STATUS_SQL})`
    );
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

  it('records the migration in the migration journal', () => {
    const journal = readMigrationJournal();
    expect(journal.entries.some(entry => entry.tag === MIGRATION_TAG)).toBe(true);
  });

  it('uses retry-safe concurrent index statements with no blocking DDL', () => {
    const sql = readMigrationSql(MIGRATION_TAG);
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
    expect(query.sql).toContain(
      `"security_agent_commands"."status" IN (${SECURITY_COMMAND_ACTIVE_STATUS_SQL})`
    );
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
    expect(query.sql).toContain(`WHERE status IN (${SECURITY_COMMAND_TERMINAL_STATUS_SQL})`);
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

function recordingUpdateDb(returnedRows: unknown[]) {
  const dialect = new PgDialect();
  const updates: Array<{ values: Record<string, unknown>; where: WhereQuery }> = [];
  let selectedRows: unknown[] = [];

  const db = {
    update: () => ({
      set: (values: Record<string, unknown>) => ({
        where: (condition: SQL) => ({
          returning: () => {
            updates.push({
              values,
              where: dialect.sqlToQuery(condition) as WhereQuery,
            });
            return Promise.resolve(returnedRows);
          },
        }),
      }),
    }),
    select: () => ({
      from: () => ({
        where: () => ({
          limit: () => Promise.resolve(selectedRows),
        }),
      }),
    }),
  } as unknown as Pick<WorkerDb, 'delete' | 'insert' | 'select' | 'update'>;

  return {
    db,
    updates,
    setSelectedRows(rows: unknown[]) {
      selectedRows = rows;
    },
  };
}

describe('security agent command transition predicates and result codes', () => {
  it('uses the shared active status list when recording retry exhaustion', async () => {
    const recorder = recordingUpdateDb([]);
    await markSecurityAgentCommandRetriesExhausted(recorder.db, 'command-1');

    expect(recorder.updates).toHaveLength(1);
    const update = recorder.updates[0];
    if (!update) throw new Error('expected an update query');
    expect(update.values.status).toBe('failed');
    expect(update.values.result_code).toBe(
      SECURITY_COMMAND_FAILURE_RESULT_CODE.QUEUE_RETRIES_EXHAUSTED
    );
    expect(update.where.params).toEqual(['command-1', ...SECURITY_COMMAND_ACTIVE_STATUSES]);
  });

  it('records the shared queue admission failure result code', async () => {
    const recorder = recordingUpdateDb([]);
    await markSecurityAgentCommandQueueAdmissionFailed(
      recorder.db,
      'command-1',
      'admission failed'
    );

    expect(recorder.updates).toHaveLength(1);
    expect(recorder.updates[0]?.values.result_code).toBe(
      SECURITY_COMMAND_FAILURE_RESULT_CODE.QUEUE_ADMISSION_FAILED
    );
  });

  it('records the shared stalled result code for both reconciled statuses', async () => {
    const recorder = recordingUpdateDb([]);
    await reconcileStaleSecurityAgentCommands(recorder.db, {
      acceptedBefore: new Date('2026-04-01T12:00:00.000Z'),
      runningBefore: new Date('2026-04-01T12:00:00.000Z'),
    });

    expect(recorder.updates).toHaveLength(2);
    for (const update of recorder.updates) {
      expect(update.values.result_code).toBe(SECURITY_COMMAND_FAILURE_RESULT_CODE.COMMAND_STALLED);
    }
  });

  it.each(SECURITY_COMMAND_TERMINAL_STATUSES)(
    'recognizes %s as a terminal command status after a rejected transition',
    async status => {
      const recorder = recordingUpdateDb([]);
      recorder.setSelectedRows([{ id: 'command-1', status }]);
      const outcome = await markSecurityAgentCommandRetriesExhausted(recorder.db, 'command-1');

      expect(isTerminalSecurityAgentCommandTransitionOutcome(outcome)).toBe(true);
    }
  );

  it.each(SECURITY_COMMAND_ACTIVE_STATUSES)(
    'does not treat %s as a terminal command status after a rejected transition',
    async status => {
      const recorder = recordingUpdateDb([]);
      recorder.setSelectedRows([{ id: 'command-1', status }]);
      const outcome = await markSecurityAgentCommandRetriesExhausted(recorder.db, 'command-1');

      expect(isTerminalSecurityAgentCommandTransitionOutcome(outcome)).toBe(false);
    }
  );
});
