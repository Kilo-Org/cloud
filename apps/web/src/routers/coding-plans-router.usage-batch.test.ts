import { captureException } from '@sentry/nextjs';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { coding_plan_terms, type User } from '@kilocode/db/schema';
import { CodingPlanUsageError } from '@/lib/coding-plans/usage-contract';
import {
  CodingPlanUsageEligibilityError,
  getCodingPlanUsageResponse,
} from '@/lib/coding-plans/usage';
import { codingPlansRouter } from './coding-plans-router';

type SubscriptionQueryRow = {
  id: string;
  userId: string;
  planId: string;
  providerId: string;
  keyInventoryId: string | null;
  installedByokKeyId: string | null;
  status: 'active' | 'past_due' | 'canceled';
  costMicrodollars: number;
  billingPeriodDays: number;
  currentPeriodStart: Date;
  currentPeriodEnd: Date;
  creditRenewalAt: Date;
  cancelAtPeriodEnd: boolean;
  paymentGraceExpiresAt: Date | null;
  canceledAt: Date | null;
  cancellationReason: string | null;
  createdAt: Date;
  hasAssignedInventory: boolean;
  hasUpstreamUsageId: boolean;
};

const USER_ID = '00000000-0000-4000-8000-000000000001';
const OWNED_ID_1 = '00000000-0000-4000-8000-00000000000a';
const OWNED_ID_2 = '00000000-0000-4000-8000-000000000003';
const OWNED_ID_3 = '00000000-0000-4000-8000-000000000004';
const FOREIGN_ID = '00000000-0000-4000-8000-000000000005';

function makeSubscriptionRow(
  id: string,
  overrides: Partial<SubscriptionQueryRow> = {}
): SubscriptionQueryRow {
  return {
    id,
    userId: USER_ID,
    planId: 'minimax-token-plan-plus',
    providerId: 'minimax',
    keyInventoryId: '00000000-0000-4000-8000-000000000099',
    installedByokKeyId: null,
    status: 'active',
    costMicrodollars: 20_000_000,
    billingPeriodDays: 30,
    currentPeriodStart: new Date('2026-01-01T00:00:00.000Z'),
    currentPeriodEnd: new Date('2026-01-31T00:00:00.000Z'),
    creditRenewalAt: new Date('2026-01-31T00:00:00.000Z'),
    cancelAtPeriodEnd: false,
    paymentGraceExpiresAt: null,
    canceledAt: null,
    cancellationReason: null,
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    hasAssignedInventory: true,
    hasUpstreamUsageId: true,
    ...overrides,
  };
}

function makeUsageResponse(id: string) {
  return {
    schemaVersion: 1 as const,
    fetchedAt: '2026-01-01T00:00:00.000Z',
    subscription: {
      id,
      planId: 'minimax-token-plan-plus' as const,
      planName: 'MiniMax Plus',
      providerId: 'minimax' as const,
      providerName: 'MiniMax',
      windows: [
        {
          id: 'five_hour',
          remainingPercent: 42,
          resetsAt: '2026-01-01T01:00:00.000Z',
          period: { unit: 'hour' as const, value: 5 },
        },
      ],
    },
  };
}

let ownershipRows: SubscriptionQueryRow[] = [];
let ownershipSelectCount = 0;

const mockSelect = jest.fn((_fields: Record<string, unknown>) => {
  let table: unknown;
  let wherePredicate: SQL | undefined;
  let executed: Promise<unknown> | undefined;
  const execute = () => {
    if (!executed) {
      if (table === coding_plan_terms) {
        return Promise.resolve([]);
      }
      ownershipSelectCount++;
      const dialect = new PgDialect();
      const { sql: queryText, params } = dialect.sqlToQuery(wherePredicate!);
      const userIdMatch = queryText.match(/"coding_plan_subscriptions"\."user_id"\s*=\s*\$(\d+)/);
      const idsMatch = queryText.match(/"coding_plan_subscriptions"\."id"\s+in\s*\(([^)]+)\)/i);
      const userId = userIdMatch ? (params[Number(userIdMatch[1]) - 1] as string) : undefined;
      const requestedIds: string[] = idsMatch
        ? idsMatch[1].split(',').map(token => params[Number(token.trim().slice(1)) - 1] as string)
        : [];
      executed = Promise.resolve(
        ownershipRows.filter(row => row.userId === userId && requestedIds.includes(row.id))
      );
    }
    return executed;
  };
  const builder = {
    from(nextTable: unknown) {
      table = nextTable;
      return builder;
    },
    leftJoin() {
      return builder;
    },
    innerJoin() {
      return builder;
    },
    where(predicate: SQL) {
      wherePredicate = predicate;
      return builder;
    },
    orderBy() {
      return builder;
    },
    limit() {
      return builder;
    },
    offset() {
      return builder;
    },
    then<TResult1 = unknown, TResult2 = never>(
      onFulfilled?: ((value: unknown) => TResult1 | PromiseLike<TResult1>) | null,
      onRejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null
    ) {
      return execute().then(onFulfilled, onRejected);
    },
  };
  return builder;
});

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  db: { select: (fields: Record<string, unknown>) => mockSelect(fields) },
}));

// Partial: trpc init composes `trpcMiddleware()`, so keep the real module and
// only replace the capture function.
jest.mock('@sentry/nextjs', () => ({
  ...(jest.requireActual('@sentry/nextjs') as Record<string, unknown>),
  captureException: jest.fn(),
}));

const mockAssertSignedOrganizationScope = jest.fn();

jest.mock('@kilocode/web-shared/routers/organizations/utils', () => ({
  assertSignedOrganizationScope: (...args: unknown[]) => mockAssertSignedOrganizationScope(...args),
}));

jest.mock('@/lib/coding-plans', () => ({
  adminCancelCodingPlanSubscription: jest.fn(),
  cancelCodingPlanSubscription: jest.fn(),
  CodingPlanCredentialReassignmentError: class extends Error {},
  CodingPlanInventoryReductionError: class extends Error {},
  CodingPlanInventoryReplacementError: class extends Error {},
  CodingPlanInventoryUploadError: class extends Error {},
  extendCodingPlanSubscriptionPeriod: jest.fn(),
  getAvailableCodingPlanIds: jest.fn(),
  getCodingPlanAvailabilityIntentCounts: jest.fn(),
  getCodingPlanAvailabilityIntentPlanIds: jest.fn(),
  getKeyInventoryCounts: jest.fn(),
  reassignSubscriptionCredential: jest.fn(),
  queueAvailableInventoryForRevocation: jest.fn(),
  replaceInventoryCredential: jest.fn(),
  requestCodingPlanAvailabilityNotification: jest.fn(),
  subscribeToCodingPlan: jest.fn(),
  terminateCodingPlanImmediately: jest.fn(),
  uploadKeysToInventory: jest.fn(),
}));

jest.mock('@/lib/coding-plans/usage', () => ({
  canQueryCodingPlanUsage: jest.fn(() => true),
  CodingPlanUsageEligibilityError: class CodingPlanUsageEligibilityError extends Error {},
  getCodingPlanUsageResponse: jest.fn(),
}));

jest.mock('@/lib/coding-plans/revocation', () => ({
  listManualCredentialRevocations: jest.fn(),
  ManualCredentialReplacementError: class extends Error {},
  markCredentialManuallyRevoked: jest.fn(),
  markCredentialManualRevocationFailed: jest.fn(),
  requeueManualCredentialRevocation: jest.fn(),
  replaceManualCredentialRevocation: jest.fn(),
}));

const mockedGetUsage = jest.mocked(getCodingPlanUsageResponse);
const mockedCaptureException = jest.mocked(captureException);
const testUser = { id: USER_ID } as User;

describe('codingPlans.getUsageBatch', () => {
  let caller: ReturnType<typeof codingPlansRouter.createCaller>;

  beforeEach(() => {
    ownershipRows = [];
    ownershipSelectCount = 0;
    mockSelect.mockClear();
    mockAssertSignedOrganizationScope.mockClear();
    mockedGetUsage.mockReset();
    mockedCaptureException.mockClear();
    mockedGetUsage.mockImplementation(async (_userId, subscription) =>
      makeUsageResponse(subscription.id)
    );
    caller = codingPlansRouter.createCaller({ user: testUser });
  });

  test('returns an empty map without querying the database for an empty batch', async () => {
    await expect(caller.getUsageBatch({ subscriptionIds: [] })).resolves.toEqual({});
    expect(ownershipSelectCount).toBe(0);
    expect(mockedGetUsage).not.toHaveBeenCalled();
    expect(mockAssertSignedOrganizationScope).toHaveBeenCalledTimes(1);
  });

  test('deduplicates ids and queries ownership once with one provider call per owned id', async () => {
    ownershipRows = [makeSubscriptionRow(OWNED_ID_1), makeSubscriptionRow(OWNED_ID_2)];

    const result = await caller.getUsageBatch({
      subscriptionIds: [OWNED_ID_1, OWNED_ID_2, OWNED_ID_1],
    });

    expect(ownershipSelectCount).toBe(1);
    expect(mockedGetUsage).toHaveBeenCalledTimes(2);
    expect(mockedGetUsage.mock.calls.map(([, subscription]) => subscription.id).sort()).toEqual(
      [OWNED_ID_1, OWNED_ID_2].sort()
    );
    expect(result).toEqual({
      [OWNED_ID_1]: { ok: true, data: makeUsageResponse(OWNED_ID_1) },
      [OWNED_ID_2]: { ok: true, data: makeUsageResponse(OWNED_ID_2) },
    });
  });

  test('returns NOT_FOUND for missing or foreign ids without failing owned siblings', async () => {
    ownershipRows = [makeSubscriptionRow(OWNED_ID_1)];

    const result = await caller.getUsageBatch({
      subscriptionIds: [OWNED_ID_1, FOREIGN_ID],
    });

    expect(ownershipSelectCount).toBe(1);
    expect(mockedGetUsage).toHaveBeenCalledTimes(1);
    expect(mockedGetUsage).toHaveBeenCalledWith(
      USER_ID,
      expect.objectContaining({ id: OWNED_ID_1 })
    );
    expect(result[OWNED_ID_1]).toEqual({ ok: true, data: makeUsageResponse(OWNED_ID_1) });
    expect(result[FOREIGN_ID]).toEqual({ ok: false, error: 'NOT_FOUND' });
  });

  test('normalizes uppercase UUIDs so owned subscriptions match and dedupe', async () => {
    ownershipRows = [makeSubscriptionRow(OWNED_ID_1)];

    const result = await caller.getUsageBatch({
      subscriptionIds: [OWNED_ID_1.toUpperCase(), OWNED_ID_1],
    });

    expect(ownershipSelectCount).toBe(1);
    expect(mockedGetUsage).toHaveBeenCalledTimes(1);
    expect(mockedGetUsage).toHaveBeenCalledWith(
      USER_ID,
      expect.objectContaining({ id: OWNED_ID_1 })
    );
    expect(result).toEqual({
      [OWNED_ID_1]: { ok: true, data: makeUsageResponse(OWNED_ID_1) },
    });
  });

  test('isolates eligibility, provider, and unexpected failures per subscription', async () => {
    ownershipRows = [
      makeSubscriptionRow(OWNED_ID_1),
      makeSubscriptionRow(OWNED_ID_2),
      makeSubscriptionRow(OWNED_ID_3),
    ];
    mockedGetUsage.mockImplementation(async (_userId, subscription) => {
      if (subscription.id === OWNED_ID_1) {
        throw new CodingPlanUsageEligibilityError();
      }
      if (subscription.id === OWNED_ID_2) {
        throw new CodingPlanUsageError('network');
      }
      throw new Error('unexpected');
    });

    const result = await caller.getUsageBatch({
      subscriptionIds: [OWNED_ID_1, OWNED_ID_2, OWNED_ID_3],
    });

    expect(result).toEqual({
      [OWNED_ID_1]: { ok: false, error: 'PRECONDITION_FAILED' },
      [OWNED_ID_2]: { ok: false, error: 'BAD_GATEWAY' },
      [OWNED_ID_3]: { ok: false, error: 'INTERNAL_SERVER_ERROR' },
    });
    expect(mockedCaptureException).toHaveBeenCalledTimes(1);
    expect(mockedCaptureException).toHaveBeenCalledWith(expect.any(Error), {
      tags: { area: 'coding-plans', operation: 'getUsageBatch' },
    });
  });

  test('runs provider calls with bounded concurrency', async () => {
    const ids = Array.from(
      { length: 12 },
      (_, index) => `00000000-0000-4000-8000-${String(index + 10).padStart(12, '0')}`
    );
    ownershipRows = ids.map(id => makeSubscriptionRow(id));
    const resolvers: Array<() => void> = [];
    let started = 0;
    let active = 0;
    let maxActive = 0;
    mockedGetUsage.mockImplementation(
      async (_userId, subscription) =>
        new Promise<ReturnType<typeof makeUsageResponse>>(resolve => {
          started++;
          active++;
          maxActive = Math.max(maxActive, active);
          resolvers.push(() => {
            active--;
            resolve(makeUsageResponse(subscription.id));
          });
        })
    );

    const promise = caller.getUsageBatch({ subscriptionIds: ids });
    await new Promise(resolve => setImmediate(resolve));

    expect(started).toBe(5);
    expect(maxActive).toBe(5);

    while (started < ids.length) {
      const current = resolvers.splice(0, resolvers.length);
      for (const resolve of current) resolve();
      await new Promise(resolve => setImmediate(resolve));
    }
    for (const resolve of resolvers.splice(0, resolvers.length)) resolve();

    const result = await promise;
    expect(maxActive).toBe(5);
    expect(Object.keys(result)).toHaveLength(ids.length);
    for (const id of ids) {
      expect(result[id]).toEqual({ ok: true, data: makeUsageResponse(id) });
    }
  });

  test('rejects batches larger than 50 subscription ids', async () => {
    const ids = Array.from(
      { length: 51 },
      (_, index) => `00000000-0000-4000-8000-${String(index + 100).padStart(12, '0')}`
    );
    await expect(caller.getUsageBatch({ subscriptionIds: ids })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
    expect(ownershipSelectCount).toBe(0);
  });
});
