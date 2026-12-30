import { beforeEach, describe, expect, jest, test } from '@jest/globals';
import type { TRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import { ORGANIZATION_BILLING_ROLES } from '@kilocode/app-shared/organizations';
import { TASK_TYPE_CODES } from '@kilocode/usage-contracts';
import { TRPCError } from '@trpc/server';
import type * as ReadTurnComparisonModule from './read-turn-comparison';
import type { TurnRowsInput, TurnRowsRead } from './turn-row-source';
import type * as TurnRowSourceModule from './turn-row-source';

const mockAuthorize = jest.fn<(...args: unknown[]) => Promise<'owner'>>();
const mockRead = jest.fn<(input: TurnRowsInput, route: string) => Promise<TurnRowsRead>>();

jest.mock('server-only', () => ({}));
jest.mock('@kilocode/web-shared/routers/organizations/utils', () => ({
  ensureOrganizationAccess: (...args: unknown[]) => mockAuthorize(...args),
}));
jest.mock('./turn-row-source', () => {
  const actual = jest.requireActual<typeof TurnRowSourceModule>('./turn-row-source');
  return { ...actual, readTurnRows: (...args: Parameters<typeof mockRead>) => mockRead(...args) };
});

// SWC loads static imports before registering mocks declared through @jest/globals.
const { readTurnComparison } =
  jest.requireActual<typeof ReadTurnComparisonModule>('./read-turn-comparison');

const org = '00000000-0000-4000-8000-000000000001';
const period = { start: '2026-12-07T00:00:00.000Z', end: '2026-12-08T00:00:00.000Z' };
const ctx = { user: { id: 'billing-reader' } } as TRPCContext;
const authorize = mockAuthorize;
const read = mockRead;

function fixture(manual: number): TurnRowsRead {
  const rows: {
    [K in keyof TurnRowsRead]: TurnRowsRead[K] extends readonly (infer Item)[]
      ? Item[]
      : TurnRowsRead[K];
  } = {
    closedTurns: [],
    usage: [],
    labelAttempts: [],
    requestLabels: [],
    closedTurnsAvailableSince: null,
    cutOffCountAvailable: true,
  };
  for (const [side, count] of [
    ['auto', 10],
    ['manual', manual],
  ] as const) {
    for (let i = 0; i < count; i++) {
      const id = `${side}-${i}`,
        auto = side === 'auto';
      rows.closedTurns.push({
        kiloUserId: id,
        sessionId: id,
        turnMessageId: id,
        organizationId: org,
        closedAt: '2026-12-07T12:00:00.000Z',
        reason: 'completed',
        auto,
        continuationMessageIds: [],
      });
      rows.usage.push({
        id,
        kiloUserId: id,
        organizationId: org,
        createdAt: '2026-12-07T11:00:00.000Z',
        costMicrodollars: auto ? 300 : 200,
        hasError: false,
        model: 'model',
        autoModel: auto ? 'kilo-auto/efficient' : null,
        sessionId: id,
        clientRequestId: id,
        taskTypeCode: auto ? TASK_TYPE_CODES.implementation : null,
      });
      if (!auto) {
        rows.labelAttempts.push({ usageId: id, kiloUserId: id, requestClaim: id });
        rows.requestLabels.push({
          kiloUserId: id,
          requestClaim: id,
          status: 'labelled',
          taskTypeCode: TASK_TYPE_CODES.implementation,
        });
      }
    }
  }
  return rows;
}

beforeEach(() => {
  jest.clearAllMocks();
  authorize.mockResolvedValue('owner');
});
describe('read turn comparison', () => {
  test('denial occurs before the reader', async () => {
    const denial = new TRPCError({ code: 'UNAUTHORIZED' });
    authorize.mockRejectedValueOnce(denial);
    await expect(readTurnComparison(ctx, { organizationId: org, period })).rejects.toBe(denial);
    expect(authorize).toHaveBeenCalledWith(ctx, org, ORGANIZATION_BILLING_ROLES);
    expect(read).not.toHaveBeenCalled();
  });
  test('rejects a period over seven days before reading', async () => {
    await expect(
      readTurnComparison(ctx, {
        organizationId: org,
        period: { start: period.start, end: '2026-12-15T00:00:00.000Z' },
      })
    ).rejects.toThrow('period must not be longer than 7 days');
    expect(read).not.toHaveBeenCalled();
  });
  test('suppresses 10/9 and projects only display fields', async () => {
    read.mockResolvedValue(fixture(9));
    expect(await readTurnComparison(ctx, { organizationId: org, period })).toEqual({
      groups: [],
    });
  });
  test('shows 10/10 counts and billed costs without internal totals', async () => {
    read.mockResolvedValue(fixture(10));
    const result = await readTurnComparison(ctx, { organizationId: org, period });
    expect(authorize).toHaveBeenCalledWith(ctx, org, ORGANIZATION_BILLING_ROLES);
    expect(authorize.mock.invocationCallOrder[0]).toBeLessThan(read.mock.invocationCallOrder[0]);
    expect(Object.keys(result)).toEqual(['groups']);
    expect(result.groups).toHaveLength(2);
    expect(result.groups).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          selection: 'autoEfficient',
          taskType: 'implementation',
          closedTurns: 10,
          answerRequests: 10,
          costMicrodollars: 3000,
        }),
        expect.objectContaining({
          selection: 'manual',
          taskType: 'implementation',
          closedTurns: 10,
          answerRequests: 10,
          costMicrodollars: 2000,
        }),
      ])
    );
    for (const group of result.groups)
      expect(Object.keys(group).sort()).toEqual(
        [
          'answerRequests',
          'closedTurns',
          'completedTurns',
          'costMicrodollars',
          'costPerClosedTurnMicrodollars',
          'errorCostMicrodollars',
          'errorRequests',
          'selection',
          'taskType',
        ].sort()
      );
  });
  test.each(['wrong-user', 'conflict'] as const)(
    'suppresses a comparison with a %s attempt',
    async kind => {
      const source = fixture(10);
      const rows = { ...source, labelAttempts: [...source.labelAttempts] };
      if (kind === 'wrong-user')
        rows.labelAttempts[9] = { ...rows.labelAttempts[9], kiloUserId: 'other' };
      else rows.labelAttempts.push({ ...rows.labelAttempts[9], requestClaim: 'conflict' });
      read.mockResolvedValue(rows);
      expect(await readTurnComparison(ctx, { organizationId: org, period })).toEqual({
        groups: [],
      });
    }
  );
});
