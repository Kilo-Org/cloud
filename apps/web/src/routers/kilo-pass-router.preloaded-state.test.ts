import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import type { TRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import type { resolveKiloPassStateForQuery as ResolveKiloPassStateForQueryFn } from '@/routers/kilo-pass-router';
import type { KiloPassSubscriptionState } from '@kilocode/web-shared/lib/kilo-pass/state';
import {
  KiloPassCadence,
  KiloPassPaymentProvider,
  KiloPassTier,
} from '@kilocode/web-shared/lib/kilo-pass/enums';

const PRELOADED_STATE = {
  subscriptionId: '00000000-0000-4000-8000-000000000001',
  stripeSubscriptionId: 'sub_preloaded_state',
  paymentProvider: KiloPassPaymentProvider.Stripe,
  providerSubscriptionId: null,
  tier: KiloPassTier.Tier19,
  cadence: KiloPassCadence.Monthly,
  status: 'active',
  cancelAtPeriodEnd: false,
  currentStreakMonths: 1,
  nextYearlyIssueAt: null,
  startedAt: '2026-01-01T00:00:00.000Z',
  endedAt: null,
  resumesAt: null,
} satisfies KiloPassSubscriptionState;

const mockGetKiloPassStateForUser =
  jest.fn<(...args: unknown[]) => Promise<KiloPassSubscriptionState | null>>();

jest.mock('@kilocode/web-shared/lib/kilo-pass/state', () => ({
  ...(jest.requireActual('@kilocode/web-shared/lib/kilo-pass/state') as Record<string, unknown>),
  getKiloPassStateForUser: mockGetKiloPassStateForUser,
}));

const USER = { id: 'user-1' } as unknown as TRPCContext['user'];

describe('resolveKiloPassStateForQuery', () => {
  let resolveKiloPassStateForQuery: typeof ResolveKiloPassStateForQueryFn;

  beforeEach(async () => {
    jest.clearAllMocks();
    ({ resolveKiloPassStateForQuery } = await import('@/routers/kilo-pass-router'));
    mockGetKiloPassStateForUser.mockResolvedValue(PRELOADED_STATE);
  });

  it('reuses the preloaded state when it belongs to the current user', async () => {
    const result = await resolveKiloPassStateForQuery({
      user: USER,
      preloadedKiloPassState: { userId: USER.id, state: PRELOADED_STATE },
    });

    expect(result).toBe(PRELOADED_STATE);
    expect(mockGetKiloPassStateForUser).not.toHaveBeenCalled();
  });

  it('reuses a preloaded null state for the current user', async () => {
    const result = await resolveKiloPassStateForQuery({
      user: USER,
      preloadedKiloPassState: { userId: USER.id, state: null },
    });

    expect(result).toBeNull();
    expect(mockGetKiloPassStateForUser).not.toHaveBeenCalled();
  });

  it('reads from Postgres when the preloaded state belongs to another user', async () => {
    const result = await resolveKiloPassStateForQuery({
      user: USER,
      preloadedKiloPassState: { userId: 'user-2', state: PRELOADED_STATE },
    });

    expect(result).toBe(PRELOADED_STATE);
    expect(mockGetKiloPassStateForUser).toHaveBeenCalledTimes(1);
    expect(mockGetKiloPassStateForUser.mock.calls[0]?.[1]).toBe(USER.id);
  });

  it('reads from Postgres when no state was preloaded', async () => {
    const result = await resolveKiloPassStateForQuery({ user: USER });

    expect(result).toBe(PRELOADED_STATE);
    expect(mockGetKiloPassStateForUser).toHaveBeenCalledTimes(1);
    expect(mockGetKiloPassStateForUser.mock.calls[0]?.[1]).toBe(USER.id);
  });
});
