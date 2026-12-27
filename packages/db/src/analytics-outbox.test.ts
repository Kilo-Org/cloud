import { describe, expect, it } from '@jest/globals';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';

import { OUTBOX_PURGE_LIMIT, purgeExpired } from './analytics-outbox';
import {
  MANAGED_PERSONAL_SESSION_DELETE_INTENT,
  OPERATION_NON_TERMINAL_STATUSES,
  WORKSPACE_SESSION_DELETE_INTENT,
  type LedgerDatabase,
} from './operation-ledger';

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
    const recorder = recordingPurgeDb([3, 2, 1, 0, 4]);

    await expect(purgeExpired(recorder.db)).resolves.toEqual({
      outboxDeliveredPurged: 3,
      outboxFailedPurged: 2,
      expiredUnsettledLedgerSettled: 4,
    });

    expect(recorder.returningCalls).toBe(0);
    expect(recorder.deleteCalls).toBe(4);
    expect(recorder.updateCalls).toBe(1);
    expect(recorder.queries).toHaveLength(5);
    expect(recorder.queries.every(query => !('returning' in query))).toBe(true);
  });

  it('returns zero for a count when node-postgres reports a null rowCount', async () => {
    const recorder = recordingPurgeDb([null, 5, 0, null, null]);

    await expect(purgeExpired(recorder.db)).resolves.toEqual({
      outboxDeliveredPurged: 0,
      outboxFailedPurged: 5,
      expiredUnsettledLedgerSettled: 0,
    });
    expect(recorder.returningCalls).toBe(0);
  });

  it('keeps bounded literal-predicate purges in timestamp index order', async () => {
    const recorder = recordingPurgeDb([1, 1, 0, 0, 0]);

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

  it('deletes expired terminal non-sandbox rows before the backstop and excludes pinned teardowns', async () => {
    const recorder = recordingPurgeDb([0, 0, 0, 0, 0]);

    await purgeExpired(recorder.db);

    const sandboxPurge = recorder.queries[2];
    const terminalPurge = recorder.queries[3];
    const backstop = recorder.queries[4];
    if (!sandboxPurge || !terminalPurge || !backstop) {
      throw new Error('expected ledger purge and backstop queries');
    }
    expect(terminalPurge.kind).toBe('delete');
    expect(terminalPurge.table).toBe(sandboxPurge.table);
    expect(terminalPurge.sql).toContain(`<> 'sandbox_v1'`);
    expect(terminalPurge.sql.toLowerCase()).toContain('not');
    expect(terminalPurge.sql).toContain('expires_at');
    expect(terminalPurge.sql).toContain('now()');
    expect(terminalPurge.sql).toContain('NOT (');
    expect(terminalPurge.sql).toContain('coalesce(');
    expect(terminalPurge.sql).toContain(`'generation'`);
    expect(terminalPurge.params).toContain(WORKSPACE_SESSION_DELETE_INTENT);
    expect(terminalPurge.params).toContain(MANAGED_PERSONAL_SESSION_DELETE_INTENT);
    for (const status of OPERATION_NON_TERMINAL_STATUSES) {
      expect(terminalPurge.params).toContain(status);
    }
  });

  it('excludes every generation-pinned teardown intent from the generic backstop', async () => {
    const recorder = recordingPurgeDb([0, 0, 0, 0, 0]);

    await purgeExpired(recorder.db);

    const backstop = recorder.queries[4];
    if (!backstop) throw new Error('expected ledger backstop update query');
    expect(backstop.sql).toContain('NOT (');
    expect(backstop.sql).toContain('coalesce(');
    expect(backstop.sql).toContain(`'generation'`);
    expect(backstop.params).toContain(WORKSPACE_SESSION_DELETE_INTENT);
    expect(backstop.params).toContain(MANAGED_PERSONAL_SESSION_DELETE_INTENT);
  });

  it('clamps the purge limit to the bounded batch range', async () => {
    const high = recordingPurgeDb([0, 0, 0, 0, 0]);
    await purgeExpired(high.db, OUTBOX_PURGE_LIMIT * 10);
    expect(high.queries[0]?.params).toContain(OUTBOX_PURGE_LIMIT);

    const low = recordingPurgeDb([0, 0, 0, 0, 0]);
    await purgeExpired(low.db, 0);
    expect(low.queries[0]?.params).toContain(1);
    expect(low.queries[1]?.params).toContain(1);
  });
});
