import { afterEach, describe, expect, it, jest } from '@jest/globals';
import {
  COMPUTE_CHARGE_MAX_PAGE,
  COMPUTE_CHARGE_PAGE_SIZE,
  readComputeCharges,
} from './compute-billing';

type Database = Parameters<typeof readComputeCharges>[0];
type Input = Parameters<typeof readComputeCharges>[1];

const baseInput = {
  startDate: '2026-01-01T00:00:00.000Z',
  endDate: '2026-02-01T00:00:00.000Z',
  page: 0,
} satisfies Pick<Input, 'startDate' | 'endDate' | 'page'>;

function databaseReturning(rows: object[], error?: Error) {
  const query = {
    from: jest.fn().mockReturnThis(),
    innerJoin: jest.fn().mockReturnThis(),
    leftJoin: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(),
    groupBy: jest.fn().mockReturnThis(),
    orderBy: jest.fn().mockReturnThis(),
    limit: jest.fn().mockReturnThis(),
    offset: jest.fn(async (_offset: number) => {
      if (error) throw error;
      return rows;
    }),
  };
  return {
    database: { select: jest.fn(() => query) } as unknown as Database,
    query,
  };
}

afterEach(() => {
  jest.restoreAllMocks();
});

describe('compute charges read telemetry', () => {
  it.each([
    { groupBy: 'day', scope: { type: 'personal', userId: 'private-user' } },
    { groupBy: 'session', scope: { type: 'personal', userId: 'private-user' } },
    {
      groupBy: 'day',
      scope: { type: 'organization', organizationId: 'private-org', memberId: 'private-member' },
    },
    {
      groupBy: 'session',
      scope: { type: 'organization', organizationId: 'private-org', memberId: 'private-member' },
    },
  ] satisfies Pick<Input, 'groupBy' | 'scope'>[])(
    'records bounded dimensions and returned row count for $groupBy / $scope.type',
    async ({ groupBy, scope }) => {
      const log = jest.spyOn(console, 'log').mockImplementation(() => {});
      const rows = Array.from({ length: COMPUTE_CHARGE_PAGE_SIZE + 1 }, (_, index) => ({
        memberName: `private-name-${index}`,
        amountMicrodollars: 12345,
      }));
      const { database, query } = databaseReturning(rows);
      const result = await readComputeCharges(database, { ...baseInput, groupBy, scope });

      expect(result).toEqual({
        rows: rows.slice(0, COMPUTE_CHARGE_PAGE_SIZE),
        hasMore: true,
        truncated: false,
        payer:
          scope.type === 'personal'
            ? { type: 'user', id: scope.userId }
            : { type: 'org', id: scope.organizationId },
      });
      expect(query.limit).toHaveBeenCalledWith(COMPUTE_CHARGE_PAGE_SIZE + 1);
      expect(query.offset).toHaveBeenCalledWith(0);
      expect(log).toHaveBeenCalledTimes(1);
      const event = JSON.parse(String(log.mock.calls[0][0]));
      expect(event).toEqual({
        type: 'compute_charges_read',
        groupBy,
        scope: scope.type,
        outcome: 'success',
        durationMs: expect.any(Number),
        rowCount: COMPUTE_CHARGE_PAGE_SIZE,
      });
      expect(event.durationMs).toBeGreaterThanOrEqual(0);
    }
  );

  it('preserves final-page truncation and the empty result', async () => {
    const log = jest.spyOn(console, 'log').mockImplementation(() => {});
    const rows = Array.from({ length: COMPUTE_CHARGE_PAGE_SIZE + 1 }, () => ({}));
    const { database, query } = databaseReturning(rows);
    const input: Input = {
      ...baseInput,
      groupBy: 'day',
      scope: { type: 'personal', userId: 'private-user' },
      page: COMPUTE_CHARGE_MAX_PAGE,
    };
    expect(await readComputeCharges(database, input)).toEqual({
      rows: rows.slice(0, COMPUTE_CHARGE_PAGE_SIZE),
      hasMore: false,
      truncated: true,
      payer: { type: 'user', id: 'private-user' },
    });
    expect(query.offset).toHaveBeenCalledWith(COMPUTE_CHARGE_MAX_PAGE * COMPUTE_CHARGE_PAGE_SIZE);

    expect(await readComputeCharges(databaseReturning([]).database, input)).toEqual({
      rows: [],
      hasMore: false,
      truncated: false,
      payer: { type: 'user', id: 'private-user' },
    });
    expect(JSON.parse(String(log.mock.calls[1][0]))).toMatchObject({
      outcome: 'success',
      rowCount: 0,
    });
  });

  it('logs no error details and rethrows the same query error', async () => {
    const log = jest.spyOn(console, 'log').mockImplementation(() => {});
    const error = new Error('private SQL, dates, payer IDs and parameters');
    const input: Input = {
      ...baseInput,
      groupBy: 'session',
      scope: { type: 'organization', organizationId: 'private-org', memberId: 'private-member' },
    };
    await expect(readComputeCharges(databaseReturning([], error).database, input)).rejects.toBe(
      error
    );
    expect(log).toHaveBeenCalledTimes(1);
    const event = JSON.parse(String(log.mock.calls[0][0]));
    expect(event).toEqual({
      type: 'compute_charges_read',
      groupBy: 'session',
      scope: 'organization',
      outcome: 'error',
      durationMs: expect.any(Number),
      rowCount: null,
    });
    expect(event.durationMs).toBeGreaterThanOrEqual(0);
  });

  it('does not let a telemetry failure change the result or mask a query failure', async () => {
    jest.spyOn(console, 'log').mockImplementation(() => {
      throw new Error('telemetry failure');
    });
    const input: Input = {
      ...baseInput,
      groupBy: 'day',
      scope: { type: 'personal', userId: 'private-user' },
    };
    const error = new Error('query failure');
    await expect(readComputeCharges(databaseReturning([]).database, input)).resolves.toEqual({
      rows: [],
      hasMore: false,
      truncated: false,
      payer: { type: 'user', id: 'private-user' },
    });
    await expect(readComputeCharges(databaseReturning([], error).database, input)).rejects.toBe(
      error
    );
  });
});
