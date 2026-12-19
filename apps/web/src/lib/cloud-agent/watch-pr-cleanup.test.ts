import { PgDialect as mockPgDialect } from 'drizzle-orm/pg-core';
import { cloud_agent_pr_watch_activity, cloud_agent_pr_watches } from '@kilocode/db/schema';

type ActivityRow = { id: string; watch_id: string; created_at: string };
type WatchRow = { id: string; updated_at: string };

const mockState = {
  activity: [] as ActivityRow[],
  watches: [] as WatchRow[],
  executed: [] as string[],
  deletes: [] as { table: unknown; sql: string; params: unknown[] }[],
  selects: [] as {
    table: unknown;
    sql: string;
    params: unknown[];
    limit: number | undefined;
    lock: string | null;
  }[],
  transactions: [] as {
    executed: string[];
    deletedActivity: number;
    deletedWatches: number;
    rolledBack: boolean;
  }[],
  failOnTransaction: 0,
  failure: null as unknown,
  beforeWatchDelete: null as (() => void) | null,
};

const mockDialect = new mockPgDialect();

function mockSnapshot() {
  return {
    activity: mockState.activity.map(row => ({ ...row })),
    watches: mockState.watches.map(row => ({ ...row })),
  };
}

function mockExecuteSelect(
  table: unknown,
  sqlText: string,
  params: unknown[],
  orderText: string,
  limit: number | undefined,
  lockText: string | null
): { id: string }[] {
  mockState.selects.push({ table, sql: sqlText, params, limit, lock: lockText });

  let rows: { id: string; created_at?: string; updated_at?: string }[];
  if (table === cloud_agent_pr_watch_activity) {
    rows = mockState.activity.map(row => ({ ...row }));
    if (sqlText.includes('"watch_id" in')) {
      const watchIds = new Set(params);
      rows = rows.filter(row => watchIds.has(row.watch_id));
    }
    if (sqlText.includes('"created_at" <')) {
      const cutoff = String(params[0]);
      rows = rows.filter(row => row.created_at < cutoff);
    }
    rows.sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
    if (orderText.includes('desc')) rows.reverse();
  } else if (table === cloud_agent_pr_watches) {
    rows = mockState.watches.map(row => ({ ...row }));
    if (sqlText.includes('"updated_at" <')) {
      const cutoff = String(params[0]);
      rows = rows.filter(row => row.updated_at < cutoff);
    }
    rows.sort((a, b) => String(a.updated_at).localeCompare(String(b.updated_at)));
    if (orderText.includes('desc')) rows.reverse();
  } else {
    throw new Error('unexpected table');
  }

  if (limit !== undefined) rows = rows.slice(0, limit);
  return rows.map(row => ({ id: row.id }));
}

function mockExecuteDelete(
  table: unknown,
  sqlText: string,
  params: unknown[]
): { rowCount: number } {
  mockState.deletes.push({ table, sql: sqlText, params });
  if (table === cloud_agent_pr_watch_activity) {
    if (sqlText.includes('"id" in')) {
      const ids = new Set(params);
      const before = mockState.activity.length;
      mockState.activity = mockState.activity.filter(row => !ids.has(row.id));
      return { rowCount: before - mockState.activity.length };
    }
    if (sqlText.includes('"created_at" <')) {
      const cutoff = String(params[0]);
      const before = mockState.activity.length;
      mockState.activity = mockState.activity.filter(row => row.created_at >= cutoff);
      return { rowCount: before - mockState.activity.length };
    }
  } else if (table === cloud_agent_pr_watches) {
    if (sqlText.includes('"id" in')) {
      mockState.beforeWatchDelete?.();
      const ids = new Set(params);
      let deleted = mockState.watches;
      if (sqlText.includes('"updated_at" <')) {
        // `inArray(id, watchIds)` placeholders precede the cutoff parameter.
        const cutoff = String(params[params.length - 1]);
        deleted = deleted.filter(row => ids.has(row.id) && row.updated_at < cutoff);
      } else {
        deleted = deleted.filter(row => ids.has(row.id));
      }
      const deletedIds = new Set(deleted.map(row => row.id));
      const before = mockState.watches.length;
      mockState.watches = mockState.watches.filter(row => !deletedIds.has(row.id));
      mockState.activity = mockState.activity.filter(row => !deletedIds.has(row.watch_id));
      return { rowCount: before - mockState.watches.length };
    }
    if (sqlText.includes('"updated_at" <')) {
      const cutoff = String(params[0]);
      const before = mockState.watches.length;
      const removed = new Set(
        mockState.watches.filter(row => row.updated_at < cutoff).map(row => row.id)
      );
      mockState.watches = mockState.watches.filter(row => !removed.has(row.id));
      mockState.activity = mockState.activity.filter(row => !removed.has(row.watch_id));
      return { rowCount: before - mockState.watches.length };
    }
  }
  throw new Error(`unexpected delete: ${sqlText}`);
}

function mockCreateSelectBuilder(selectCall: {
  table: unknown;
  sql: string;
  params: unknown[];
  order: string;
  limit: number | undefined;
  lock: string | null;
}) {
  const builder = {
    from(table: unknown) {
      selectCall.table = table;
      return builder;
    },
    where(condition: unknown) {
      const query = mockDialect.sqlToQuery(condition as never);
      selectCall.sql = query.sql.toLowerCase();
      selectCall.params = query.params;
      return builder;
    },
    orderBy(order: unknown) {
      selectCall.order = mockDialect.sqlToQuery(order as never).sql.toLowerCase();
      return builder;
    },
    limit(limit: number) {
      selectCall.limit = limit;
      return builder;
    },
    for(strength: string, config?: { skipLocked?: boolean }) {
      selectCall.lock = `for ${strength}${config?.skipLocked ? ' skip locked' : ''}`;
      return builder;
    },
    then(resolve: (rows: { id: string }[]) => unknown, reject?: (error: unknown) => unknown) {
      try {
        return Promise.resolve(
          mockExecuteSelect(
            selectCall.table,
            selectCall.sql,
            selectCall.params,
            selectCall.order,
            selectCall.limit,
            selectCall.lock
          )
        ).then(resolve, reject);
      } catch (error) {
        return Promise.reject(error).then(resolve, reject);
      }
    },
  };
  return builder;
}

let mockTransactionIndex = 0;

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  db: {
    transaction: async (callback: (tx: unknown) => Promise<unknown>) => {
      mockTransactionIndex++;
      if (mockTransactionIndex === mockState.failOnTransaction) {
        throw mockState.failure;
      }
      const before = mockSnapshot();
      const executedStart = mockState.executed.length;
      const tx = {
        execute: async (statement: unknown) => {
          const query = new mockPgDialect().sqlToQuery(statement as never);
          mockState.executed.push(query.sql);
        },
        select: () =>
          mockCreateSelectBuilder({
            table: undefined,
            sql: '',
            params: [],
            order: '',
            limit: undefined,
            lock: null,
          }),
        delete: (table: unknown) => ({
          where: async (condition: unknown) => {
            const query = new mockPgDialect().sqlToQuery(condition as never);
            return mockExecuteDelete(table, query.sql.toLowerCase(), query.params);
          },
        }),
      };
      try {
        const result = await callback(tx);
        mockState.transactions.push({
          executed: mockState.executed.slice(executedStart),
          deletedActivity: before.activity.length - mockState.activity.length,
          deletedWatches: before.watches.length - mockState.watches.length,
          rolledBack: false,
        });
        return result;
      } catch (error) {
        mockState.activity = before.activity;
        mockState.watches = before.watches;
        mockState.transactions.push({
          executed: mockState.executed.slice(executedStart),
          deletedActivity: 0,
          deletedWatches: 0,
          rolledBack: true,
        });
        throw error;
      }
    },
  },
}));

import { cleanupWatchPrData } from './watch-pr-cleanup';

const now = new Date('2026-10-20T00:00:00.000Z');
const old = '2026-09-01T00:00:00.000Z';
const recent = '2026-10-19T00:00:00.000Z';

function addActivity(id: string, watchId: string, createdAt: string) {
  mockState.activity.push({ id, watch_id: watchId, created_at: createdAt });
}

function addWatch(id: string, updatedAt: string) {
  mockState.watches.push({ id, updated_at: updatedAt });
}

beforeEach(() => {
  mockTransactionIndex = 0;
  mockState.activity = [];
  mockState.watches = [];
  mockState.executed = [];
  mockState.deletes = [];
  mockState.selects = [];
  mockState.transactions = [];
  mockState.failOnTransaction = 0;
  mockState.failure = null;
  mockState.beforeWatchDelete = null;
});

describe('cleanupWatchPrData', () => {
  it('drains expired rows in bounded oldest-first batches and preserves recent rows', async () => {
    addWatch('w-old-1', '2026-08-01T00:00:00.000Z');
    addWatch('w-old-2', '2026-08-02T00:00:00.000Z');
    addWatch('w-recent', recent);
    addActivity('a-old-1', 'w-old-1', '2026-08-01T00:00:00.000Z');
    addActivity('a-old-2', 'w-old-1', '2026-08-02T00:00:00.000Z');
    addActivity('a-old-3', 'w-old-2', '2026-08-03T00:00:00.000Z');
    addActivity('a-recent', 'w-recent', recent);

    const result = await cleanupWatchPrData(now, {
      activityBatchSize: 2,
      watchBatchSize: 1,
    });

    expect(result).toMatchObject({
      cutoff: '2026-09-20T00:00:00.000Z',
      deletedActivityCount: 3,
      deletedWatchCount: 2,
      activityBatchesRun: 2,
      watchBatchesRun: 2,
      hasMore: false,
      timedOut: false,
    });
    expect(mockState.activity.map(row => row.id)).toEqual(['a-recent']);
    expect(mockState.watches.map(row => row.id)).toEqual(['w-recent']);

    // Every batch transaction deletes at most its table's batch cap.
    const committed = mockState.transactions.filter(tx => !tx.rolledBack);
    expect(committed).toHaveLength(4);
    expect(committed[0]).toMatchObject({ deletedActivity: 2, deletedWatches: 0 });
    expect(committed[1]).toMatchObject({ deletedActivity: 1, deletedWatches: 0 });
    expect(committed[2]).toMatchObject({ deletedActivity: 0, deletedWatches: 1 });
    expect(committed[3]).toMatchObject({ deletedActivity: 0, deletedWatches: 1 });
    for (const tx of committed) {
      expect(tx.deletedActivity).toBeLessThanOrEqual(2);
      expect(tx.deletedWatches).toBeLessThanOrEqual(1);
      expect(tx.executed).toEqual([
        "SET LOCAL statement_timeout = '15000'",
        "SET LOCAL lock_timeout = '2000'",
      ]);
    }

    // Selection queries stay bounded to batchSize + 1 and oldest-first.
    const activityLimits = mockState.selects
      .filter(select => select.table === cloud_agent_pr_watch_activity)
      .map(select => select.limit);
    expect(activityLimits).toContain(3);
    const watchLimits = mockState.selects
      .filter(select => select.table === cloud_agent_pr_watches)
      .map(select => select.limit);
    expect(watchLimits).toEqual([2, 2]);
  });

  it('stops at maxBatches with hasMore and defers watch cleanup until activity is drained', async () => {
    addWatch('w-old', old);
    for (let index = 0; index < 5; index++) {
      addActivity(`a-${index}`, 'w-old', `2026-08-0${index + 1}T00:00:00.000Z`);
    }

    const result = await cleanupWatchPrData(now, {
      activityBatchSize: 2,
      watchBatchSize: 1,
      maxBatches: 2,
    });

    expect(result).toMatchObject({
      deletedActivityCount: 4,
      deletedWatchCount: 0,
      activityBatchesRun: 2,
      watchBatchesRun: 0,
      hasMore: true,
      timedOut: false,
    });
    expect(mockState.activity).toHaveLength(1);
    expect(mockState.watches.map(row => row.id)).toEqual(['w-old']);
  });

  it('pre-drains child activity in bounded chunks before deleting expired watches', async () => {
    addWatch('w-old', old);
    addActivity('a-child-1', 'w-old', recent);
    addActivity('a-child-2', 'w-old', recent);
    addActivity('a-child-3', 'w-old', recent);

    const result = await cleanupWatchPrData(now, {
      activityBatchSize: 2,
      watchBatchSize: 1,
    });

    expect(result).toMatchObject({
      deletedActivityCount: 3,
      deletedWatchCount: 1,
      activityBatchesRun: 1,
      watchBatchesRun: 2,
      hasMore: false,
      timedOut: false,
    });
    expect(mockState.activity).toHaveLength(0);
    expect(mockState.watches).toHaveLength(0);

    const committed = mockState.transactions.filter(tx => !tx.rolledBack);
    expect(committed).toHaveLength(3);
    expect(committed[0]).toMatchObject({ deletedActivity: 0, deletedWatches: 0 });
    expect(committed[1]).toMatchObject({ deletedActivity: 2, deletedWatches: 0 });
    expect(committed[2]).toMatchObject({ deletedActivity: 1, deletedWatches: 1 });
  });

  it('returns gracefully with timedOut and hasMore on lock_timeout (55P03), keeping committed batches', async () => {
    addWatch('w-old', old);
    for (let index = 0; index < 3; index++) {
      addActivity(`a-${index}`, 'w-old', `2026-08-0${index + 1}T00:00:00.000Z`);
    }
    mockState.failOnTransaction = 2;
    mockState.failure = new Error('failed query', {
      cause: Object.assign(new Error('canceling statement due to lock timeout'), {
        code: '55P03',
      }),
    });

    const result = await cleanupWatchPrData(now, {
      activityBatchSize: 2,
      watchBatchSize: 1,
    });

    expect(result).toMatchObject({
      deletedActivityCount: 2,
      deletedWatchCount: 0,
      activityBatchesRun: 2,
      watchBatchesRun: 0,
      hasMore: true,
      timedOut: true,
    });
    // The batch that timed out rolled back; the first committed batch stuck.
    expect(mockState.activity.map(row => row.id)).toEqual(['a-2']);
    expect(mockState.watches.map(row => row.id)).toEqual(['w-old']);
  });

  it('locks candidate watches and preserves ones revived before deletion', async () => {
    addWatch('w-old', old);
    addActivity('a-old', 'w-old', old);

    // Simulate a concurrent webhook reviving the watch and inserting fresh
    // activity right before the parent delete runs.
    mockState.beforeWatchDelete = () => {
      const watch = mockState.watches.find(row => row.id === 'w-old');
      if (watch) watch.updated_at = recent;
      addActivity('a-fresh', 'w-old', recent);
    };

    const result = await cleanupWatchPrData(now, {
      activityBatchSize: 2,
      watchBatchSize: 1,
    });

    expect(result).toMatchObject({
      deletedActivityCount: 1,
      deletedWatchCount: 0,
      hasMore: false,
      timedOut: false,
    });
    expect(mockState.watches).toEqual([{ id: 'w-old', updated_at: recent }]);
    expect(mockState.activity.map(row => row.id)).toEqual(['a-fresh']);

    const watchSelect = mockState.selects.find(select => select.table === cloud_agent_pr_watches);
    expect(watchSelect?.sql).toContain('"updated_at" <');
    expect(watchSelect?.lock).toBe('for update skip locked');

    const watchDelete = mockState.deletes.find(
      deletion => deletion.table === cloud_agent_pr_watches
    );
    expect(watchDelete?.sql).toContain('"updated_at" <');
    expect(watchDelete?.sql).toContain('"id" in');
  });

  it('stops at the time budget with hasMore before starting a batch', async () => {
    addWatch('w-old', old);
    addActivity('a-old', 'w-old', old);

    const start = 1_000;
    let calls = 0;
    const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => {
      calls++;
      return calls === 1 ? start : start + 101;
    });

    try {
      const result = await cleanupWatchPrData(now, { timeBudgetMs: 100 });

      expect(result).toMatchObject({
        deletedActivityCount: 0,
        deletedWatchCount: 0,
        activityBatchesRun: 0,
        watchBatchesRun: 0,
        hasMore: true,
        timedOut: false,
      });
      expect(mockState.activity).toHaveLength(1);
      expect(mockState.watches).toHaveLength(1);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('returns gracefully with timedOut on statement_timeout (57014) during watch cleanup', async () => {
    addWatch('w-old', old);
    addActivity('a-old', 'w-old', old);
    mockState.failOnTransaction = 2;
    mockState.failure = new Error('failed query', {
      cause: Object.assign(new Error('canceling statement due to statement timeout'), {
        code: '57014',
      }),
    });

    const result = await cleanupWatchPrData(now, {
      activityBatchSize: 2,
      watchBatchSize: 1,
    });

    expect(result).toMatchObject({
      deletedActivityCount: 1,
      deletedWatchCount: 0,
      activityBatchesRun: 1,
      watchBatchesRun: 1,
      hasMore: true,
      timedOut: true,
    });
    expect(mockState.activity).toHaveLength(0);
    expect(mockState.watches).toHaveLength(1);
  });

  it('propagates non-timeout database errors', async () => {
    addWatch('w-old', old);
    addActivity('a-0', 'w-old', old);
    mockState.failOnTransaction = 1;
    mockState.failure = new Error('connection lost');

    await expect(cleanupWatchPrData(now)).rejects.toThrow('connection lost');
  });
});
