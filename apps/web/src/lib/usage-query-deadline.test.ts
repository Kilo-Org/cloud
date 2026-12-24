import { afterEach, describe, expect, jest, test } from '@jest/globals';
import type { db } from '@kilocode/web-shared/lib/drizzle';
import { timedUsageQuery } from '@/lib/usage-query';
import { withUsageReadScope } from '@/lib/usage-analytics/read-scope';

type FakeDb = typeof db;

function fakeDb() {
  const execute = jest.fn(async (_statement: unknown) => ({ rows: [] }));
  const transaction = jest.fn(
    async (callback: (tx: { execute: typeof execute }) => Promise<unknown>) => callback({ execute })
  );
  return {
    db: { transaction } as unknown as FakeDb,
    transaction,
    execute,
  };
}

const params = { route: 'test', queryLabel: 'test', scope: 'user', period: null } as const;

afterEach(() => {
  jest.restoreAllMocks();
});

describe('timedUsageQuery under a deadline-bounded read scope', () => {
  test('clamps the statement timeout to the remaining deadline budget', async () => {
    const { db: fake, transaction } = fakeDb();
    let seenTimeoutMs: number | undefined;

    await withUsageReadScope(
      async () => {
        await timedUsageQuery(
          { ...params, db: fake, timeoutMs: 5000 },
          async (_tx, { timeoutMs }) => {
            seenTimeoutMs = timeoutMs;
            return [];
          }
        );
      },
      { now: () => 1000, deadlineAt: 1800 }
    );

    expect(transaction).toHaveBeenCalledTimes(1);
    expect(seenTimeoutMs).toBe(800);
  });

  test('does not clamp the timeout or open a transaction without a deadline', async () => {
    const { db: fake, transaction } = fakeDb();
    let seenTimeoutMs: number | undefined;

    await withUsageReadScope(
      async () => {
        await timedUsageQuery(
          { ...params, db: fake, timeoutMs: 1234 },
          async (_tx, { timeoutMs }) => {
            seenTimeoutMs = timeoutMs;
            return [];
          }
        );
      },
      { now: () => 1000 }
    );

    expect(transaction).toHaveBeenCalledTimes(1);
    expect(seenTimeoutMs).toBe(1234);
  });

  test('aborts without opening a transaction once the deadline has elapsed', async () => {
    const { db: fake, transaction } = fakeDb();

    await expect(
      withUsageReadScope(
        async () => {
          await timedUsageQuery({ ...params, db: fake, timeoutMs: 5000 }, async () => []);
        },
        { now: () => 2000, deadlineAt: 1800 }
      )
    ).rejects.toMatchObject({ code: 'TIMEOUT' });

    expect(transaction).not.toHaveBeenCalled();
  });

  test('reports a statement timeout inside a bounded scope as a timeout', async () => {
    const { db: fake } = fakeDb();
    const statementTimeout = Object.assign(new Error('canceling statement'), { code: '57014' });

    await expect(
      withUsageReadScope(
        async () => {
          await timedUsageQuery({ ...params, db: fake }, async () => {
            throw statementTimeout;
          });
        },
        { now: () => 1000, deadlineAt: 1800 }
      )
    ).rejects.toMatchObject({ code: 'TIMEOUT' });
  });
});
