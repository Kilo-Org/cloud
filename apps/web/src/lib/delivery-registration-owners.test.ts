/**
 * @jest-environment node
 */
import type { DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';

const mockTransaction = jest.fn();
const mockGrantLiveness = jest.fn();

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  db: { transaction: (...args: unknown[]) => mockTransaction(...args) },
}));

jest.mock('@kilocode/web-shared/lib/uts-bff/grant-liveness', () => ({
  grantPairKey: (pair: { user_id: string; sid: string }) => `${pair.user_id}\u0000${pair.sid}`,
  utsGrantLiveness: (...args: unknown[]) => mockGrantLiveness(...args),
}));

jest.mock('@kilocode/event-service', () => ({
  RequestDeadlineError: class RequestDeadlineError extends Error {},
  withDeadline: (_ms: number, fn: (signal: AbortSignal) => Promise<unknown>) =>
    fn(new AbortController().signal),
}));

import { beforeEach, describe, expect, test } from '@jest/globals';
import { TRPCError } from '@trpc/server';
import {
  assertVerifiedForeignRegistrations,
  withVerifiedForeignTakeover,
  type ForeignRegistration,
} from './delivery-registration-owners';

const SID_A = '00000000-0000-4000-8000-000000000005';
const SID_B = '00000000-0000-4000-8000-000000000006';
const FIRST_USER = '00000000-0000-4000-8000-000000000001';
const SECOND_USER = '00000000-0000-4000-8000-000000000002';

const foreignRow: ForeignRegistration = {
  id: '00000000-0000-4000-8000-000000000003',
  userId: FIRST_USER,
  utsSid: SID_A,
  updatedAt: '2026-01-01T00:00:00.000Z',
};

const fakeTx = {} as DrizzleTransaction;
let openTransactions = 0;
let tokenLockHeld = false;

beforeEach(() => {
  mockTransaction.mockReset();
  mockGrantLiveness.mockReset();
  openTransactions = 0;
  tokenLockHeld = false;
  mockTransaction.mockImplementation(
    async (callback: (tx: DrizzleTransaction) => Promise<unknown>) => {
      openTransactions += 1;
      try {
        return await callback(fakeTx);
      } finally {
        openTransactions -= 1;
        tokenLockHeld = false;
      }
    }
  );
});

describe('withVerifiedForeignTakeover', () => {
  test('checks grant liveness after releasing the token lock and transaction', async () => {
    const events: string[] = [];
    mockGrantLiveness.mockImplementation(async () => {
      events.push(`liveness:tx=${openTransactions}:locked=${tokenLockHeld}`);
      return new Set();
    });

    const result = await withVerifiedForeignTakeover(
      {
        utsSid: SID_B,
        what: 'Push token',
        lock: async () => {
          expect(openTransactions).toBe(1);
          tokenLockHeld = true;
          events.push('lock');
        },
        readForeign: async () => {
          events.push('read');
          return [foreignRow];
        },
      },
      async (_tx, ended) => {
        events.push(`write:${ended.length}`);
        return ended;
      }
    );

    expect(result).toEqual([foreignRow]);
    expect(events).toEqual([
      'lock',
      'read',
      'liveness:tx=0:locked=false',
      'lock',
      'read',
      'write:1',
    ]);
  });

  test('refuses when a foreign row changes while liveness is checked', async () => {
    let reads = 0;
    const write = jest.fn(async () => 'written');
    mockGrantLiveness.mockResolvedValue(new Set());

    await expect(
      withVerifiedForeignTakeover(
        {
          utsSid: SID_B,
          what: 'Push token',
          lock: async () => {},
          readForeign: async () => {
            reads += 1;
            return reads === 1
              ? [foreignRow]
              : [{ ...foreignRow, updatedAt: '2026-01-01T00:00:01.000Z' }];
          },
        },
        write
      )
    ).rejects.toMatchObject({ code: 'CONFLICT' });

    expect(mockGrantLiveness).toHaveBeenCalledTimes(1);
    expect(write).not.toHaveBeenCalled();
  });

  test('completes the common path in one transaction without asking UTS', async () => {
    const write = jest.fn(async () => 'written');

    await expect(
      withVerifiedForeignTakeover(
        {
          utsSid: SID_B,
          what: 'Activity token',
          lock: async () => {},
          readForeign: async () => [],
        },
        write
      )
    ).resolves.toBe('written');

    expect(mockTransaction).toHaveBeenCalledTimes(1);
    expect(mockGrantLiveness).not.toHaveBeenCalled();
    expect(write).toHaveBeenCalledTimes(1);
  });

  test('completes a legacy bearer in one transaction without reading foreign rows', async () => {
    const readForeign = jest.fn(async () => [foreignRow]);

    await expect(
      withVerifiedForeignTakeover(
        {
          utsSid: null,
          what: 'Push token',
          lock: async () => {},
          readForeign,
        },
        async () => 'written'
      )
    ).resolves.toBe('written');

    expect(mockTransaction).toHaveBeenCalledTimes(1);
    expect(readForeign).not.toHaveBeenCalled();
    expect(mockGrantLiveness).not.toHaveBeenCalled();
  });

  test('refuses a legacy foreign row without asking UTS', async () => {
    const write = jest.fn(async () => 'written');

    await expect(
      withVerifiedForeignTakeover(
        {
          utsSid: SID_B,
          what: 'Push token',
          lock: async () => {},
          readForeign: async () => [{ ...foreignRow, utsSid: null }],
        },
        write
      )
    ).rejects.toBeInstanceOf(TRPCError);

    expect(mockGrantLiveness).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
  });

  test('coalesces concurrent liveness checks, then asks again', async () => {
    const started = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<ReadonlySet<string>>();
    let reads = 0;
    mockGrantLiveness.mockImplementation(() => {
      started.resolve();
      return answer.promise;
    });
    const write = jest.fn(async () => 'written');
    const run = () =>
      withVerifiedForeignTakeover(
        {
          utsSid: SID_B,
          what: 'Push token',
          lock: async () => {},
          readForeign: async () => {
            reads += 1;
            return [foreignRow];
          },
        },
        write
      );

    const first = run();
    const second = run();
    await started.promise;
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(reads).toBe(2);
    expect(mockGrantLiveness).toHaveBeenCalledTimes(1);

    answer.resolve(new Set());
    await expect(Promise.all([first, second])).resolves.toEqual(['written', 'written']);
    expect(mockGrantLiveness).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledTimes(2);

    mockGrantLiveness.mockResolvedValue(new Set());
    await expect(run()).resolves.toBe('written');
    expect(mockGrantLiveness).toHaveBeenCalledTimes(2);
  });
});

describe('assertVerifiedForeignRegistrations', () => {
  test('accepts matching rows when another verified row was removed', () => {
    const other = { ...foreignRow, id: '00000000-0000-4000-8000-000000000004' };
    expect(() =>
      assertVerifiedForeignRegistrations([foreignRow], [foreignRow, other], 'Push token')
    ).not.toThrow();
  });

  test('refuses an added foreign row', () => {
    const added = { ...foreignRow, id: '00000000-0000-4000-8000-000000000004' };
    expect(() =>
      assertVerifiedForeignRegistrations([foreignRow, added], [foreignRow], 'Activity token')
    ).toThrow(TRPCError);
  });

  test('refuses when the verified row now belongs to another user', () => {
    expect(() =>
      assertVerifiedForeignRegistrations(
        [{ ...foreignRow, userId: SECOND_USER }],
        [foreignRow],
        'Push token'
      )
    ).toThrow(TRPCError);
  });
});
