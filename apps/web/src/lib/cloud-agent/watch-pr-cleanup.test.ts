import { PgDialect } from 'drizzle-orm/pg-core';

const mockTransaction = jest.fn();

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  db: { transaction: (...args: unknown[]) => mockTransaction(...args) },
}));

import { cloud_agent_pr_watch_activity, cloud_agent_pr_watches } from '@kilocode/db/schema';
import {
  MAX_LOCK_TIMEOUT_MS,
  MAX_STATEMENT_TIMEOUT_MS,
  RETENTION_TIME_BUDGET_MS,
} from '@/lib/retention-batch';
import { cleanupWatchPrData } from './watch-pr-cleanup';

const ACTIVITY_BATCH_SIZE = 2_500;
const WATCH_BATCH_SIZE = 500;
const MAX_BATCHES_PER_RUN = 40;
const TIME_BUDGET_MS = RETENTION_TIME_BUDGET_MS;
const EXPECTED_CLAMPED_TIMEOUTS =
  `SET LOCAL statement_timeout = '${MAX_STATEMENT_TIMEOUT_MS}'; ` +
  `SET LOCAL lock_timeout = '${MAX_LOCK_TIMEOUT_MS}'`;
const dialect = new PgDialect();

type FakeBatch = {
  table: unknown;
  statements: string[];
  selectedLimit: number | undefined;
  selectLimit: jest.Mock;
  deleteWhere: jest.Mock;
  deleteQuery: { sql: string; params: unknown[] } | undefined;
};

function tableBatchSize(table: unknown) {
  return table === cloud_agent_pr_watches ? WATCH_BATCH_SIZE : ACTIVITY_BATCH_SIZE;
}

function nextRows(table: unknown): { id: string }[] {
  return Array.from({ length: tableBatchSize(table) + 1 }, () => ({ id: crypto.randomUUID() }));
}

type FakeTransactionOptions = {
  rejectAtBatch?: { index: number; error: unknown };
  deletedRowsFor?: (table: unknown, batchIndex: number, selected: number) => number;
};

function installFakeTransactions(
  rowsFor: (table: unknown, batchIndex: number) => { id: string }[],
  options: FakeTransactionOptions = {}
) {
  const batches: FakeBatch[] = [];

  mockTransaction.mockImplementation(async (callback: (tx: unknown) => Promise<unknown>) => {
    const batchIndex = batches.length;
    if (options.rejectAtBatch?.index === batchIndex) {
      throw options.rejectAtBatch.error;
    }

    let selected: { id: string }[] = [];
    const batch: FakeBatch = {
      table: null,
      statements: [],
      selectedLimit: undefined,
      selectLimit: jest.fn(),
      deleteWhere: jest.fn(),
      deleteQuery: undefined,
    };

    batch.selectLimit = jest.fn(async (limit: number) => {
      batch.selectedLimit = limit;
      selected = rowsFor(batch.table, batchIndex);
      return selected;
    });
    batch.deleteWhere = jest.fn(async (where: unknown) => {
      batch.deleteQuery = dialect.sqlToQuery(where as never);
      if (selected.length === 0) return { rowCount: 0 };
      if (options.deletedRowsFor) {
        return { rowCount: options.deletedRowsFor(batch.table, batchIndex, selected.length) };
      }
      return { rowCount: Math.min(selected.length, tableBatchSize(batch.table)) };
    });
    batches.push(batch);

    const tx = {
      execute: jest.fn(async (query: unknown) => {
        batch.statements.push(dialect.sqlToQuery(query as never).sql);
        return { rows: [] };
      }),
      select: jest.fn(() => ({
        from: (table: unknown) => {
          batch.table = table;
          return {
            where: () => ({
              orderBy: () => ({
                limit: batch.selectLimit,
              }),
            }),
          };
        },
      })),
      delete: jest.fn(() => ({ where: batch.deleteWhere })),
    };

    return callback(tx);
  });

  return batches;
}

describe('cleanupWatchPrData', () => {
  beforeEach(() => jest.clearAllMocks());

  it('deletes expired rows in bounded transactions with clamped statement and lock timeouts', async () => {
    const batches = installFakeTransactions(table =>
      table === cloud_agent_pr_watches
        ? [{ id: crypto.randomUUID() }]
        : [{ id: crypto.randomUUID() }, { id: crypto.randomUUID() }]
    );
    const now = new Date('2026-12-24T12:00:00.000Z');

    const result = await cleanupWatchPrData(now);

    expect(result).toEqual({
      cutoff: '2026-11-24T12:00:00.000Z',
      deletedActivityCount: 2,
      deletedWatchCount: 1,
      batchesRun: 2,
      hasMore: false,
      timedOut: false,
    });
    expect(batches).toHaveLength(2);

    const [activityBatch, watchBatch] = batches;
    expect(activityBatch.table).toBe(cloud_agent_pr_watch_activity);
    expect(watchBatch.table).toBe(cloud_agent_pr_watches);
    expect(activityBatch.statements).toEqual([EXPECTED_CLAMPED_TIMEOUTS]);
    expect(watchBatch.statements).toEqual([EXPECTED_CLAMPED_TIMEOUTS]);
    expect(activityBatch.selectedLimit).toBe(ACTIVITY_BATCH_SIZE + 1);
    expect(watchBatch.selectedLimit).toBe(WATCH_BATCH_SIZE + 1);
    expect(activityBatch.deleteWhere).toHaveBeenCalledTimes(1);
    expect(watchBatch.deleteWhere).toHaveBeenCalledTimes(1);
    expect(activityBatch.deleteQuery?.sql).toContain(
      '"cloud_agent_pr_watch_activity"."created_at" <'
    );
    expect(activityBatch.deleteQuery?.params).toContain('2026-11-24T12:00:00.000Z');
    expect(watchBatch.deleteQuery?.sql).toContain('"cloud_agent_pr_watches"."updated_at" <');
    expect(watchBatch.deleteQuery?.params).toContain('2026-11-24T12:00:00.000Z');
  });

  it('skips the delete statement when a batch selects no expired rows', async () => {
    const batches = installFakeTransactions(() => []);

    const result = await cleanupWatchPrData();

    expect(result).toMatchObject({
      deletedActivityCount: 0,
      deletedWatchCount: 0,
      batchesRun: 2,
      hasMore: false,
      timedOut: false,
    });
    expect(batches[0].deleteWhere).not.toHaveBeenCalled();
    expect(batches[1].deleteWhere).not.toHaveBeenCalled();
  });

  it('drains a second activity batch until no expired rows remain', async () => {
    let activityCall = 0;
    const batches = installFakeTransactions(table => {
      if (table === cloud_agent_pr_watches) return [];
      return activityCall++ === 0 ? nextRows(table) : [];
    });

    const result = await cleanupWatchPrData();

    expect(result).toMatchObject({
      deletedActivityCount: ACTIVITY_BATCH_SIZE,
      deletedWatchCount: 0,
      batchesRun: 3,
      hasMore: false,
      timedOut: false,
    });
    expect(batches.map(batch => batch.table)).toEqual([
      cloud_agent_pr_watch_activity,
      cloud_agent_pr_watches,
      cloud_agent_pr_watch_activity,
    ]);
  });

  it('alternates sources so a persistent activity backlog cannot starve watches', async () => {
    const batches = installFakeTransactions(table => nextRows(table));

    const result = await cleanupWatchPrData();

    expect(result).toMatchObject({
      deletedActivityCount: ACTIVITY_BATCH_SIZE * (MAX_BATCHES_PER_RUN / 2),
      deletedWatchCount: WATCH_BATCH_SIZE * (MAX_BATCHES_PER_RUN / 2),
      batchesRun: MAX_BATCHES_PER_RUN,
      hasMore: true,
      timedOut: false,
    });
    expect(batches).toHaveLength(MAX_BATCHES_PER_RUN);
    expect(
      batches.every((batch, index) =>
        index % 2 === 0
          ? batch.table === cloud_agent_pr_watch_activity
          : batch.table === cloud_agent_pr_watches
      )
    ).toBe(true);
  });

  it('reports remaining rows when a selected batch is deleted concurrently', async () => {
    const batches = installFakeTransactions(
      table =>
        table === cloud_agent_pr_watch_activity ? nextRows(table) : [{ id: crypto.randomUUID() }],
      {
        deletedRowsFor: table => (table === cloud_agent_pr_watch_activity ? 0 : 1),
      }
    );

    const result = await cleanupWatchPrData();

    expect(result).toMatchObject({
      deletedActivityCount: 0,
      deletedWatchCount: 1,
      batchesRun: 2,
      hasMore: true,
      timedOut: false,
    });
    expect(batches.map(batch => batch.table)).toEqual([
      cloud_agent_pr_watch_activity,
      cloud_agent_pr_watches,
    ]);
  });

  it('stops once the time budget is spent and reports remaining rows', async () => {
    installFakeTransactions(table => nextRows(table));
    const startedAt = Date.now();
    const now = jest
      .spyOn(Date, 'now')
      .mockReturnValueOnce(startedAt)
      .mockReturnValue(startedAt + TIME_BUDGET_MS);

    try {
      const result = await cleanupWatchPrData();

      expect(result).toMatchObject({
        deletedActivityCount: ACTIVITY_BATCH_SIZE,
        deletedWatchCount: 0,
        batchesRun: 1,
        hasMore: true,
        timedOut: false,
      });
    } finally {
      now.mockRestore();
    }
  });

  it.each(['55P03', '57014'])(
    'handles PostgreSQL %s timeouts by keeping committed progress and stopping cleanly',
    async code => {
      const batches = installFakeTransactions(table => nextRows(table), {
        rejectAtBatch: { index: 1, error: Object.assign(new Error('query canceled'), { code }) },
      });

      const result = await cleanupWatchPrData();

      expect(result).toMatchObject({
        deletedActivityCount: ACTIVITY_BATCH_SIZE,
        deletedWatchCount: 0,
        batchesRun: 2,
        hasMore: true,
        timedOut: true,
      });
      expect(batches).toHaveLength(1);
      expect(mockTransaction).toHaveBeenCalledTimes(2);
    }
  );

  it('rethrows non-timeout database errors', async () => {
    installFakeTransactions(table => nextRows(table), {
      rejectAtBatch: {
        index: 1,
        error: Object.assign(new Error('serialization failure'), { code: '40001' }),
      },
    });

    await expect(cleanupWatchPrData()).rejects.toThrow('serialization failure');
    expect(mockTransaction).toHaveBeenCalledTimes(2);
  });
});
