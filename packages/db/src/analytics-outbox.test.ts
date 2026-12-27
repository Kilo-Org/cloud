import { describe, expect, it } from '@jest/globals';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';

import { OUTBOX_PURGE_LIMIT, purgeExpired } from './analytics-outbox';
import type { LedgerDatabase } from './operation-ledger';
import { operation_ledgers } from './schema';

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
    const recorder = recordingPurgeDb([3, 2, 0, 1, 4]);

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
    const recorder = recordingPurgeDb([null, 5, 0, 0, null]);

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

  it('clamps the purge limit to the bounded batch range', async () => {
    const high = recordingPurgeDb([0, 0, 0, 0, 0]);
    await purgeExpired(high.db, OUTBOX_PURGE_LIMIT * 10);
    expect(high.queries[0]?.params).toContain(OUTBOX_PURGE_LIMIT);
    expect(high.queries[3]?.params).toContain(OUTBOX_PURGE_LIMIT);

    const low = recordingPurgeDb([0, 0, 0, 0, 0]);
    await purgeExpired(low.db, 0);
    expect(low.queries[0]?.params).toContain(1);
    expect(low.queries[1]?.params).toContain(1);
    expect(low.queries[3]?.params).toContain(1);
  });

  it('deletes expired terminal non-sandbox ledger rows before the backstop', async () => {
    const recorder = recordingPurgeDb([0, 0, 0, 0, 0]);

    await purgeExpired(recorder.db);

    const terminalDelete = recorder.queries[3];
    if (!terminalDelete) throw new Error('expected terminal ledger delete query');
    expect(terminalDelete.kind).toBe('delete');
    expect(terminalDelete.table).toBe(operation_ledgers);
    expect(terminalDelete.sql).toContain('<>');
    expect(terminalDelete.sql).toContain("'sandbox_v1'");
    expect(terminalDelete.sql).toMatch(/"status" in \(/i);
    expect(terminalDelete.sql).toContain('"expires_at" < now()');
    expect(terminalDelete.sql).toMatch(/"expires_at" ASC/);
    expect(terminalDelete.sql).toMatch(/LIMIT \$\d+/);
    expect(terminalDelete.params).toContain(OUTBOX_PURGE_LIMIT);
    for (const status of ['completed', 'failed', 'no_op', 'interrupted', 'superseded']) {
      expect(terminalDelete.params).toContain(status);
    }

    const backstop = recorder.queries[4];
    expect(backstop?.kind).toBe('update');
    expect(backstop?.table).toBe(operation_ledgers);
  });
});
