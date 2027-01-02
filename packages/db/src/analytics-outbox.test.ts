import { describe, expect, it } from '@jest/globals';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';

import {
  OUTBOX_INITIAL_RETRY_BACKOFF_MS,
  OUTBOX_MAX_ATTEMPTS,
  OUTBOX_MAX_RETRY_BACKOFF_MS,
  OUTBOX_PURGE_LIMIT,
  OUTBOX_RECLAIM_LIMIT,
  OUTBOX_STALE_SENDING_WINDOW_MS,
  markOutboxRetryBatch,
  purgeExpired,
  reclaimStaleSendingEvents,
} from './analytics-outbox';
import {
  MANAGED_PERSONAL_SESSION_DELETE_INTENT,
  OPERATION_TERMINAL_STATUSES,
  WORKSPACE_SESSION_DELETE_INTENT,
  type LedgerDatabase,
} from './operation-ledger';
import type { AnalyticsEventOutboxRow } from './schema';

type RecordedQuery = {
  kind: 'delete' | 'update';
  table: unknown;
  sql: string;
  params: unknown[];
  values?: unknown;
};

function recordingPurgeDb(rowCounts: (number | null)[]) {
  const dialect = new PgDialect();
  const queries: RecordedQuery[] = [];
  let rowCountIndex = 0;
  let returningCalls = 0;
  let deleteCalls = 0;
  let updateCalls = 0;

  const record = (
    kind: RecordedQuery['kind'],
    table: unknown,
    condition: SQL,
    values?: unknown
  ) => {
    const { sql, params } = dialect.sqlToQuery(condition);
    queries.push({ kind, table, sql, params, values });
    const rowCount = rowCounts[rowCountIndex++] ?? null;
    const result = Promise.resolve({ rowCount }) as Promise<{ rowCount: number | null }> & {
      returning: () => Promise<unknown[]>;
    };
    result.returning = () => {
      returningCalls++;
      return Promise.resolve([]);
    };
    return result;
  };

  const db = {
    delete: (table: unknown) => {
      deleteCalls++;
      return {
        where: (condition: SQL) => record('delete', table, condition),
      };
    },
    update: (table: unknown) => {
      updateCalls++;
      return {
        set: (values: unknown) => ({
          where: (condition: SQL) => record('update', table, condition, values),
        }),
      };
    },
  } as unknown as LedgerDatabase;

  return {
    db,
    queries,
    get returningCalls() {
      return returningCalls;
    },
    get deleteCalls() {
      return deleteCalls;
    },
    get updateCalls() {
      return updateCalls;
    },
  };
}

describe('purgeExpired', () => {
  it('reports rowCount results without requesting returned UUID rows', async () => {
    const recorder = recordingPurgeDb([3, 2, 1, 1, 1, 1, 1, 1, 4]);

    await expect(purgeExpired(recorder.db)).resolves.toEqual({
      outboxDeliveredPurged: 3,
      outboxFailedPurged: 2,
      expiredUnsettledLedgerSettled: 4,
    });

    expect(recorder.returningCalls).toBe(0);
    expect(recorder.deleteCalls).toBe(8);
    expect(recorder.updateCalls).toBe(1);
    expect(recorder.queries).toHaveLength(9);
    expect(recorder.queries.every(query => !('returning' in query))).toBe(true);
  });

  it('returns zero for a count when node-postgres reports a null rowCount', async () => {
    const recorder = recordingPurgeDb([null, 5, 0, 0, 0, 0, 0, 0, null]);

    await expect(purgeExpired(recorder.db)).resolves.toEqual({
      outboxDeliveredPurged: 0,
      outboxFailedPurged: 5,
      expiredUnsettledLedgerSettled: 0,
    });
    expect(recorder.returningCalls).toBe(0);
  });

  it('keeps bounded literal-predicate purges in timestamp index order', async () => {
    const recorder = recordingPurgeDb([1, 1, 0, 0, 0, 0, 0, 0, 0]);

    await purgeExpired(recorder.db);

    const delivered = recorder.queries[0];
    const failed = recorder.queries[1];
    if (!delivered || !failed) throw new Error('expected delivered and failed delete queries');

    expect(delivered.sql).toContain(`"status" = 'delivered'`);
    expect(delivered.sql).toContain('ORDER BY');
    expect(delivered.sql).toMatch(/"delivered_at" ASC/);
    expect(delivered.sql).toMatch(/LIMIT \$\d+/);
    expect(delivered.params).toContain(OUTBOX_PURGE_LIMIT);

    expect(failed.sql).toContain(`"status" = 'failed'`);
    expect(failed.sql).toMatch(/"created_at" ASC/);
    expect(failed.sql).toMatch(/LIMIT \$\d+/);
    expect(failed.params).toContain(OUTBOX_PURGE_LIMIT);
  });

  it('purges expired terminal ledger rows per literal status across all domains in bounded oldest-first batches', async () => {
    const recorder = recordingPurgeDb([0, 0, 0, 0, 0, 0, 0, 0, 0]);

    await purgeExpired(recorder.db);

    const terminals = recorder.queries.slice(3, 3 + OPERATION_TERMINAL_STATUSES.length);
    expect(terminals).toHaveLength(OPERATION_TERMINAL_STATUSES.length);
    for (const [index, status] of OPERATION_TERMINAL_STATUSES.entries()) {
      const terminal = terminals[index];
      if (!terminal) throw new Error(`expected terminal ledger delete query for ${status}`);
      expect(terminal.kind).toBe('delete');
      expect(terminal.sql).toContain(`"operation_ledgers"."status" = '${status}'`);
      expect(terminal.sql).not.toMatch(/"operation_ledgers"\."status" in \(/i);
      expect(terminal.sql).toContain('"operation_ledgers"."expires_at" < now()');
      expect(terminal.sql).toMatch(/"operation_ledgers"."expires_at" ASC/);
      expect(terminal.sql).toMatch(/LIMIT \$\d+/);
      expect(terminal.params).toContain(OUTBOX_PURGE_LIMIT);
      expect(terminal.sql).toContain('NOT (');
      expect(terminal.sql).toContain('coalesce(');
      expect(terminal.sql).toContain(`'generation'`);
      expect(terminal.params).toContain(WORKSPACE_SESSION_DELETE_INTENT);
      expect(terminal.params).toContain(MANAGED_PERSONAL_SESSION_DELETE_INTENT);
    }
  });

  it('keeps the literal sandbox domain predicate and live-lease guard', async () => {
    const recorder = recordingPurgeDb([0, 0, 0, 0, 0, 0, 0, 0, 0]);

    await purgeExpired(recorder.db);

    const sandbox = recorder.queries[2];
    if (!sandbox) throw new Error('expected sandbox ledger delete query');
    expect(sandbox.kind).toBe('delete');
    expect(sandbox.sql).toContain('"operation_ledgers"."id" IN (');
    expect(sandbox.sql).toContain('SELECT "operation_ledgers"."id"');
    expect(sandbox.sql).toContain('FROM "operation_ledgers"');
    expect(sandbox.sql).toContain(`"operation_ledgers"."domain" = 'sandbox_v1'`);
    expect(sandbox.sql).toContain('"operation_ledgers"."expires_at" < now()');
    expect(sandbox.sql).toContain('(not "operation_ledgers"."status" in (');
    expect(sandbox.sql).toContain('"operation_ledgers"."lease_expires_at" < now()');
    expect(sandbox.sql).toMatch(/"operation_ledgers"."expires_at" ASC/);
    expect(sandbox.sql).toMatch(/LIMIT \$\d+/);
    expect(sandbox.params).toContain(OUTBOX_PURGE_LIMIT);
  });

  it('excludes every generation-pinned teardown intent from the generic backstop', async () => {
    const recorder = recordingPurgeDb([0, 0, 0, 0, 0, 0, 0, 0, 0]);

    await purgeExpired(recorder.db);

    const backstop = recorder.queries[8];
    if (!backstop) throw new Error('expected ledger backstop update query');
    expect(backstop.sql).toContain('NOT (');
    expect(backstop.sql).toContain('coalesce(');
    expect(backstop.sql).toContain(`'generation'`);
    expect(backstop.params).toContain(WORKSPACE_SESSION_DELETE_INTENT);
    expect(backstop.params).toContain(MANAGED_PERSONAL_SESSION_DELETE_INTENT);
  });

  it('clamps the purge limit to the bounded batch range', async () => {
    const high = recordingPurgeDb([0, 0, 0, 0, 0, 0, 0, 0, 0]);
    await purgeExpired(high.db, OUTBOX_PURGE_LIMIT * 10);
    expect(high.queries[0]?.params).toContain(OUTBOX_PURGE_LIMIT);
    expect(high.queries[2]?.params).toContain(OUTBOX_PURGE_LIMIT);
    for (const query of high.queries.slice(3, 3 + OPERATION_TERMINAL_STATUSES.length)) {
      expect(query.params).toContain(OUTBOX_PURGE_LIMIT);
    }

    const low = recordingPurgeDb([0, 0, 0, 0, 0, 0, 0, 0, 0]);
    await purgeExpired(low.db, 0);
    expect(low.queries[0]?.params).toContain(1);
    expect(low.queries[1]?.params).toContain(1);
    expect(low.queries[2]?.params).toContain(1);
    for (const query of low.queries.slice(3, 3 + OPERATION_TERMINAL_STATUSES.length)) {
      expect(query.params).toContain(1);
    }
  });
});

describe('outbox shared retry policy and stale reclaim', () => {
  it('reclaims stale sending rows on the database clock window', async () => {
    const recorder = recordingPurgeDb([0]);

    await reclaimStaleSendingEvents(recorder.db);

    const query = recorder.queries[0];
    if (!query) throw new Error('expected reclaim update query');
    expect(query.sql).toMatch(
      /"analytics_event_outbox"\."claimed_at" <= now\(\) - \(\$\d+ \* interval '1 millisecond'\)/
    );
    expect(query.sql).toContain('"analytics_event_outbox"."status" = \'sending\'');
    expect(query.sql).toContain(
      'ORDER BY "analytics_event_outbox"."claimed_at" ASC, "analytics_event_outbox"."id" ASC'
    );
    expect(query.sql).toMatch(/LIMIT \$\d+/);
    expect(query.sql).toContain('FOR UPDATE SKIP LOCKED');
    expect(query.params).toContain(OUTBOX_STALE_SENDING_WINDOW_MS);
    expect(query.params).toContain(OUTBOX_RECLAIM_LIMIT);
    expect(query.params).not.toEqual(
      expect.arrayContaining([expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/)])
    );
  });

  it('clamps the reclaim limit to at least one row', async () => {
    const recorder = recordingPurgeDb([0]);

    await reclaimStaleSendingEvents(recorder.db, 0);
    expect(recorder.queries[0]?.params).toContain(1);

    await reclaimStaleSendingEvents(recorder.db, 7.9);
    expect(recorder.queries[1]?.params).toContain(7);
  });

  it('derives the retry outcome from the persisted status and shared backoff policy', async () => {
    const dialect = new PgDialect();
    const claimedAt = '2026-01-01T00:00:00.000Z';
    const row: AnalyticsEventOutboxRow = {
      id: '00000000-0000-4000-8000-000000000001',
      event_uuid: '00000000-0000-4000-8000-000000000002',
      event_name: 'test_event',
      distinct_id: 'test-user',
      properties: {},
      status: 'failed',
      attempts: 1,
      next_attempt_at: null,
      claimed_at: claimedAt,
      created_at: claimedAt,
      delivered_at: null,
      last_error: null,
    };
    const recorded: { setValues?: Record<string, unknown>; fenceSql: string } = { fenceSql: '' };
    const db = {
      update: () => ({
        set: (values: Record<string, unknown>) => {
          recorded.setValues = values;
          return {
            where: (condition: SQL) => {
              recorded.fenceSql = dialect.sqlToQuery(condition).sql;
              return { returning: () => Promise.resolve([row]) };
            },
          };
        },
      }),
    } as unknown as LedgerDatabase;

    const results = await markOutboxRetryBatch(db, [{ eventId: row.id, claimedAt }]);

    expect(results).toEqual([{ outcome: 'failed', row }]);
    expect(recorded.fenceSql).toContain(`"analytics_event_outbox"."status" = 'sending'`);
    const setValues = recorded.setValues;
    if (!setValues) throw new Error('expected retry update values');
    expect(dialect.sqlToQuery(setValues.status as SQL).params).toContain(OUTBOX_MAX_ATTEMPTS);
    expect(dialect.sqlToQuery(setValues.next_attempt_at as SQL).params).toEqual([
      OUTBOX_MAX_ATTEMPTS,
      OUTBOX_INITIAL_RETRY_BACKOFF_MS,
      OUTBOX_MAX_RETRY_BACKOFF_MS,
    ]);
  });
});
