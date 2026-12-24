import { coding_plan_terms, type User } from '@kilocode/db/schema';
import type * as TRPC from '@trpc/server';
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

type BillingQueryRow = {
  id: string;
  date: Date;
  amountMicrodollars: number;
  description: string | null;
};

const USER_ID = '00000000-0000-4000-8000-000000000001';
const SUBSCRIPTION_ID = '00000000-0000-4000-8000-000000000002';

function makeSubscriptionRow(overrides: Partial<SubscriptionQueryRow> = {}): SubscriptionQueryRow {
  return {
    id: SUBSCRIPTION_ID,
    userId: USER_ID,
    planId: 'minimax-token-plan-plus',
    providerId: 'minimax',
    keyInventoryId: null,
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
    hasAssignedInventory: false,
    hasUpstreamUsageId: false,
    ...overrides,
  };
}

let ownershipRows: SubscriptionQueryRow[] = [];
let billingRows: BillingQueryRow[] = [];
let ownershipError: unknown;
let billingError: unknown;
let ownershipGate: Promise<void> | undefined;
let ownershipSelectCount = 0;
let ownershipRunCount = 0;
let billingSelectCount = 0;
let billingRunCount = 0;

const mockSelect = jest.fn((_fields: Record<string, unknown>) => {
  let kind: 'ownership' | 'billing' = 'ownership';
  let executed: Promise<unknown> | undefined;

  const execute = () => {
    if (!executed) {
      executed = (async () => {
        if (kind === 'ownership') {
          ownershipRunCount++;
          if (ownershipGate) await ownershipGate;
          if (ownershipError !== undefined) throw ownershipError;
          return ownershipRows;
        }
        billingRunCount++;
        if (billingError !== undefined) throw billingError;
        return billingRows;
      })();
    }
    return executed;
  };

  const builder = {
    from(table: unknown) {
      if (table === coding_plan_terms) {
        kind = 'billing';
        billingSelectCount++;
      } else {
        kind = 'ownership';
        ownershipSelectCount++;
      }
      return builder;
    },
    leftJoin() {
      return builder;
    },
    innerJoin() {
      return builder;
    },
    where() {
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

jest.mock('@kilocode/web-shared/lib/trpc/init', () => {
  const { initTRPC } = jest.requireActual<typeof TRPC>('@trpc/server');
  const t = initTRPC.context<{ user: { id: string } }>().create();
  return {
    baseProcedure: t.procedure,
    adminProcedure: t.procedure,
    createTRPCRouter: t.router,
  };
});

jest.mock('@kilocode/web-shared/routers/organizations/utils', () => ({
  assertSignedOrganizationScope: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/trpc/cloud-agent-self-target', () => ({
  cloudAgentSelfTargetMiddleware: () => {},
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
  CodingPlanUsageEligibilityError: class extends Error {},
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

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(res => {
    resolve = res;
  });
  return { promise, resolve };
}

function flushEventLoop() {
  return new Promise<void>(resolve => setImmediate(resolve));
}

describe('coding plans ownership lookup deduplication', () => {
  let caller: ReturnType<typeof codingPlansRouter.createCaller>;

  beforeEach(() => {
    ownershipRows = [makeSubscriptionRow()];
    billingRows = [];
    ownershipError = undefined;
    billingError = undefined;
    ownershipGate = undefined;
    ownershipSelectCount = 0;
    ownershipRunCount = 0;
    billingSelectCount = 0;
    billingRunCount = 0;
    mockSelect.mockClear();
    caller = codingPlansRouter.createCaller({
      user: { id: USER_ID } as User,
    });
  });

  test('shares one ownership query across concurrent batch calls and starts billing concurrently', async () => {
    const gate = deferred();
    ownershipGate = gate.promise;

    const detailPromise = caller.getSubscriptionDetail({ subscriptionId: SUBSCRIPTION_ID });
    const billingPromise = caller.getBillingHistory({ subscriptionId: SUBSCRIPTION_ID });
    await flushEventLoop();

    // Billing history must not wait for ownership verification before querying its own rows.
    expect(billingSelectCount).toBe(1);
    // Both procedures share a single ownership lookup for the request context.
    expect(ownershipSelectCount).toBe(1);

    gate.resolve();
    const [detail, billing] = await Promise.all([detailPromise, billingPromise]);

    expect(detail.id).toBe(SUBSCRIPTION_ID);
    expect(billing).toEqual({ entries: [], hasMore: false, cursor: null });
    expect(ownershipRunCount).toBe(1);
    expect(billingRunCount).toBe(1);
  });

  test('queries fresh ownership state for sequential calls after a lookup settles', async () => {
    const first = await caller.getSubscriptionDetail({ subscriptionId: SUBSCRIPTION_ID });
    expect(first.status).toBe('active');

    ownershipRows = [
      makeSubscriptionRow({
        status: 'canceled',
        cancelAtPeriodEnd: true,
        canceledAt: new Date('2026-01-15T00:00:00.000Z'),
      }),
    ];

    const second = await caller.getSubscriptionDetail({ subscriptionId: SUBSCRIPTION_ID });
    expect(second.status).toBe('canceled');
    expect(second.cancelAtPeriodEnd).toBe(true);
    expect(ownershipSelectCount).toBe(2);
  });

  test('rejects missing subscriptions with NOT_FOUND even when the billing query fails', async () => {
    ownershipRows = [];
    billingError = new Error('billing query failed');

    await expect(
      caller.getBillingHistory({ subscriptionId: SUBSCRIPTION_ID })
    ).rejects.toMatchObject({
      code: 'NOT_FOUND',
      message: 'Coding Plan subscription not found.',
    });

    ownershipRows = [];
    billingError = undefined;
    await expect(
      caller.getSubscriptionDetail({ subscriptionId: SUBSCRIPTION_ID })
    ).rejects.toMatchObject({
      code: 'NOT_FOUND',
      message: 'Coding Plan subscription not found.',
    });
  });

  test('returns user-scoped billing entries only for owned subscriptions', async () => {
    billingRows = [
      {
        id: '00000000-0000-4000-8000-000000000003',
        date: new Date('2026-01-02T00:00:00.000Z'),
        amountMicrodollars: -15_000_000,
        description: 'Coding plan renewal',
      },
    ];

    const result = await caller.getBillingHistory({ subscriptionId: SUBSCRIPTION_ID });

    expect(result).toEqual({
      entries: [
        {
          kind: 'credits',
          id: '00000000-0000-4000-8000-000000000003',
          date: '2026-01-02T00:00:00.000Z',
          amountMicrodollars: 15_000_000,
          description: 'Coding plan renewal',
        },
      ],
      hasMore: false,
      cursor: null,
    });
  });
});
