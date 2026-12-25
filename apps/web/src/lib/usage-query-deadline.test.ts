import { afterEach, describe, expect, jest, test } from '@jest/globals';
import { TRPCError } from '@trpc/server';
import { PgDialect } from 'drizzle-orm/pg-core';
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

  test('re-clamps the timeout when acquiring the transaction consumes the budget', async () => {
    let now = 1000;
    let seenTimeoutMs: number | undefined;
    const execute = jest.fn(async (_statement: unknown) => ({ rows: [] }));
    const transaction = jest.fn(
      async (callback: (tx: { execute: typeof execute }) => Promise<unknown>) => {
        now = 1400;
        return callback({ execute });
      }
    );
    const fake = { transaction } as unknown as FakeDb;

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
      { now: () => now, deadlineAt: 1800 }
    );

    expect(execute).toHaveBeenCalledTimes(1);
    expect(seenTimeoutMs).toBe(400);
  });

  test('aborts inside the transaction before SET LOCAL when the deadline elapsed while connecting', async () => {
    let now = 1000;
    const execute = jest.fn(async (_statement: unknown) => ({ rows: [] }));
    const transaction = jest.fn(
      async (callback: (tx: { execute: typeof execute }) => Promise<unknown>) => {
        now = 1800;
        return callback({ execute });
      }
    );
    const fake = { transaction } as unknown as FakeDb;

    await expect(
      withUsageReadScope(
        async () => {
          await timedUsageQuery({ ...params, db: fake, timeoutMs: 5000 }, async () => []);
        },
        { now: () => now, deadlineAt: 1800 }
      )
    ).rejects.toMatchObject({ code: 'TIMEOUT' });

    expect(execute).not.toHaveBeenCalled();
  });

  test('clamps the unlimited zero timeout sentinel to the remaining deadline budget', async () => {
    const { db: fake, execute } = fakeDb();
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    let seenTimeoutMs: number | undefined;

    await withUsageReadScope(
      async () => {
        await timedUsageQuery({ ...params, db: fake, timeoutMs: 0 }, async (_tx, { timeoutMs }) => {
          seenTimeoutMs = timeoutMs;
          return [];
        });
      },
      { now: () => 1000, deadlineAt: 1800 }
    );

    expect(new PgDialect().sqlToQuery(execute.mock.calls[0]?.[0] as never).sql).toBe(
      "SET LOCAL statement_timeout = '800'"
    );
    expect(seenTimeoutMs).toBe(800);
    expect(JSON.parse(String(logSpy.mock.calls[0]?.[0]))).toMatchObject({
      type: 'usage_query',
      timeoutMs: 800,
    });
  });

  test('re-clamps the zero timeout sentinel when acquiring the transaction consumes the budget', async () => {
    let now = 1000;
    let seenTimeoutMs: number | undefined;
    const execute = jest.fn(async (_statement: unknown) => ({ rows: [] }));
    const transaction = jest.fn(
      async (callback: (tx: { execute: typeof execute }) => Promise<unknown>) => {
        now = 1400;
        return callback({ execute });
      }
    );
    const fake = { transaction } as unknown as FakeDb;
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);

    await withUsageReadScope(
      async () => {
        await timedUsageQuery({ ...params, db: fake, timeoutMs: 0 }, async (_tx, { timeoutMs }) => {
          seenTimeoutMs = timeoutMs;
          return [];
        });
      },
      { now: () => now, deadlineAt: 1800 }
    );

    expect(new PgDialect().sqlToQuery(execute.mock.calls[0]?.[0] as never).sql).toBe(
      "SET LOCAL statement_timeout = '400'"
    );
    expect(seenTimeoutMs).toBe(400);
    expect(JSON.parse(String(logSpy.mock.calls[0]?.[0]))).toMatchObject({
      type: 'usage_query',
      timeoutMs: 400,
    });
  });

  test('preserves the zero timeout sentinel without a read scope deadline', async () => {
    const { db: fake, execute } = fakeDb();
    let seenTimeoutMs: number | undefined;

    await withUsageReadScope(
      async () => {
        await timedUsageQuery({ ...params, db: fake, timeoutMs: 0 }, async (_tx, { timeoutMs }) => {
          seenTimeoutMs = timeoutMs;
          return [];
        });
      },
      { now: () => 1000 }
    );

    expect(new PgDialect().sqlToQuery(execute.mock.calls[0]?.[0] as never).sql).toBe(
      "SET LOCAL statement_timeout = '0'"
    );
    expect(seenTimeoutMs).toBe(0);
  });

  test('preserves the zero timeout sentinel when ignoring a bounded read scope deadline', async () => {
    const { db: fake, execute } = fakeDb();
    let seenTimeoutMs: number | undefined;

    await withUsageReadScope(
      async () => {
        await timedUsageQuery(
          { ...params, db: fake, timeoutMs: 0, ignoreReadScopeDeadline: true },
          async (_tx, { timeoutMs }) => {
            seenTimeoutMs = timeoutMs;
            return [];
          }
        );
      },
      { now: () => 2000, deadlineAt: 1800 }
    );

    expect(new PgDialect().sqlToQuery(execute.mock.calls[0]?.[0] as never).sql).toBe(
      "SET LOCAL statement_timeout = '0'"
    );
    expect(seenTimeoutMs).toBe(0);
  });

  test('ignores the read scope deadline when asked for a shared cached lookup', async () => {
    const { db: fake, transaction } = fakeDb();
    let seenTimeoutMs: number | undefined;

    await withUsageReadScope(
      async () => {
        await timedUsageQuery(
          { ...params, db: fake, timeoutMs: 5000, ignoreReadScopeDeadline: true },
          async (_tx, { timeoutMs }) => {
            seenTimeoutMs = timeoutMs;
            return [];
          }
        );
      },
      { now: () => 2000, deadlineAt: 1800 }
    );

    expect(transaction).toHaveBeenCalledTimes(1);
    expect(seenTimeoutMs).toBe(5000);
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

  test('logs a deadline abort as a timeout and emits the usage_query log', async () => {
    const { db: fake, transaction } = fakeDb();
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);

    await expect(
      withUsageReadScope(
        async () => {
          await timedUsageQuery({ ...params, db: fake, timeoutMs: 5000 }, async () => []);
        },
        { now: () => 2000, deadlineAt: 1800 }
      )
    ).rejects.toMatchObject({ code: 'TIMEOUT' });

    expect(transaction).not.toHaveBeenCalled();
    expect(JSON.parse(String(errorSpy.mock.calls[0]?.[0]))).toMatchObject({
      type: 'usage_query_error',
      reason: 'timeout',
    });
    expect(JSON.parse(String(logSpy.mock.calls[0]?.[0]))).toMatchObject({
      type: 'usage_query',
      timeoutMs: 5000,
    });
  });

  test('keeps the clamped budget in the log when the deadline elapses inside the transaction', async () => {
    let now = 1000;
    const execute = jest.fn(async (_statement: unknown) => ({ rows: [] }));
    const transaction = jest.fn(
      async (callback: (tx: { execute: typeof execute }) => Promise<unknown>) => {
        now = 1800;
        return callback({ execute });
      }
    );
    const fake = { transaction } as unknown as FakeDb;
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);

    await expect(
      withUsageReadScope(
        async () => {
          await timedUsageQuery({ ...params, db: fake, timeoutMs: 5000 }, async () => []);
        },
        { now: () => now, deadlineAt: 1800 }
      )
    ).rejects.toMatchObject({ code: 'TIMEOUT' });

    expect(execute).not.toHaveBeenCalled();
    expect(JSON.parse(String(errorSpy.mock.calls[0]?.[0]))).toMatchObject({
      type: 'usage_query_error',
      reason: 'timeout',
    });
    expect(JSON.parse(String(logSpy.mock.calls[0]?.[0]))).toMatchObject({
      type: 'usage_query',
      timeoutMs: 800,
    });
  });

  test('logs a deadline timeout thrown between statements as a timeout', async () => {
    const { db: fake } = fakeDb();
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    jest.spyOn(console, 'log').mockImplementation(() => undefined);

    await expect(
      withUsageReadScope(
        async () => {
          await timedUsageQuery({ ...params, db: fake }, async () => {
            throw new TRPCError({
              code: 'TIMEOUT',
              message: 'Usage data temporarily unavailable',
            });
          });
        },
        { now: () => 1000, deadlineAt: 1800 }
      )
    ).rejects.toMatchObject({ code: 'TIMEOUT' });

    expect(JSON.parse(String(errorSpy.mock.calls[0]?.[0]))).toMatchObject({
      type: 'usage_query_error',
      reason: 'timeout',
    });
  });
});

describe('timedUsageQuery with unbounded statement timeouts', () => {
  test('maps a statement timeout outside any read scope to an internal error', async () => {
    const { db: fake } = fakeDb();
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    const statementTimeout = Object.assign(new Error('canceling statement'), { code: '57014' });

    await expect(
      timedUsageQuery({ ...params, db: fake }, async () => {
        throw statementTimeout;
      })
    ).rejects.toMatchObject({ code: 'INTERNAL_SERVER_ERROR' });

    expect(JSON.parse(String(errorSpy.mock.calls[0]?.[0]))).toMatchObject({
      type: 'usage_query_error',
      reason: 'timeout',
    });
  });

  test('maps a wrapped statement timeout inside a read scope without a deadline to an internal error', async () => {
    const { db: fake } = fakeDb();
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    const statementTimeout = Object.assign(new Error('canceling statement'), { code: '57014' });
    const wrapped = new Error('query failed', { cause: statementTimeout });

    await expect(
      withUsageReadScope(
        async () => {
          await timedUsageQuery({ ...params, db: fake }, async () => {
            throw wrapped;
          });
        },
        { now: () => 1000 }
      )
    ).rejects.toMatchObject({ code: 'INTERNAL_SERVER_ERROR' });

    expect(JSON.parse(String(errorSpy.mock.calls[0]?.[0]))).toMatchObject({
      type: 'usage_query_error',
      reason: 'timeout',
    });
  });

  test('maps a statement timeout to an internal error when ignoring a bounded scope deadline', async () => {
    const { db: fake } = fakeDb();
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    const statementTimeout = Object.assign(new Error('canceling statement'), { code: '57014' });

    await expect(
      withUsageReadScope(
        async () => {
          await timedUsageQuery(
            { ...params, db: fake, ignoreReadScopeDeadline: true },
            async () => {
              throw statementTimeout;
            }
          );
        },
        { now: () => 1000, deadlineAt: 1800 }
      )
    ).rejects.toMatchObject({ code: 'INTERNAL_SERVER_ERROR' });

    expect(JSON.parse(String(errorSpy.mock.calls[0]?.[0]))).toMatchObject({
      type: 'usage_query_error',
      reason: 'timeout',
    });
  });
});
