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
const OTHER_USER = { id: 'user-2' } as unknown as TRPCContext['user'];

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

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

  it('coalesces concurrent reads for the same user within one request cache', async () => {
    const pending = deferred<KiloPassSubscriptionState | null>();
    mockGetKiloPassStateForUser.mockReturnValue(pending.promise);
    const requestCache = {};

    const first = resolveKiloPassStateForQuery({ user: USER, requestCache });
    const second = resolveKiloPassStateForQuery({ user: USER, requestCache });

    expect(mockGetKiloPassStateForUser).toHaveBeenCalledTimes(1);
    pending.resolve(PRELOADED_STATE);

    const [firstResult, secondResult] = await Promise.all([first, second]);
    expect(firstResult).toBe(PRELOADED_STATE);
    expect(secondResult).toBe(PRELOADED_STATE);
    expect(mockGetKiloPassStateForUser).toHaveBeenCalledTimes(1);
  });

  it('coalesces a null result for concurrent reads sharing a request cache', async () => {
    const pending = deferred<KiloPassSubscriptionState | null>();
    mockGetKiloPassStateForUser.mockReturnValue(pending.promise);
    const requestCache = {};

    const first = resolveKiloPassStateForQuery({ user: USER, requestCache });
    const second = resolveKiloPassStateForQuery({ user: USER, requestCache });

    expect(mockGetKiloPassStateForUser).toHaveBeenCalledTimes(1);
    pending.resolve(null);

    await expect(Promise.all([first, second])).resolves.toEqual([null, null]);
    expect(mockGetKiloPassStateForUser).toHaveBeenCalledTimes(1);
  });

  it('returns matching preloaded state without starting a read', async () => {
    const requestCache = {};
    const result = await resolveKiloPassStateForQuery({
      user: USER,
      requestCache,
      preloadedKiloPassState: { userId: USER.id, state: PRELOADED_STATE },
    });

    expect(result).toBe(PRELOADED_STATE);
    expect(mockGetKiloPassStateForUser).not.toHaveBeenCalled();
  });

  it('ignores preloaded state for another user and falls through to a coalesced read', async () => {
    const pending = deferred<KiloPassSubscriptionState | null>();
    mockGetKiloPassStateForUser.mockReturnValue(pending.promise);
    const requestCache = {};

    const first = resolveKiloPassStateForQuery({
      user: USER,
      requestCache,
      preloadedKiloPassState: { userId: 'user-3', state: PRELOADED_STATE },
    });
    const second = resolveKiloPassStateForQuery({ user: USER, requestCache });

    expect(mockGetKiloPassStateForUser).toHaveBeenCalledTimes(1);
    pending.resolve(PRELOADED_STATE);
    await expect(Promise.all([first, second])).resolves.toEqual([PRELOADED_STATE, PRELOADED_STATE]);
    expect(mockGetKiloPassStateForUser).toHaveBeenCalledTimes(1);
  });

  it('does not share in-flight reads across different users sharing a request cache', async () => {
    const firstPending = deferred<KiloPassSubscriptionState | null>();
    const secondPending = deferred<KiloPassSubscriptionState | null>();
    mockGetKiloPassStateForUser
      .mockReturnValueOnce(firstPending.promise)
      .mockReturnValueOnce(secondPending.promise);
    const requestCache = {};

    const first = resolveKiloPassStateForQuery({ user: USER, requestCache });
    const second = resolveKiloPassStateForQuery({ user: OTHER_USER, requestCache });

    expect(mockGetKiloPassStateForUser).toHaveBeenCalledTimes(2);
    firstPending.resolve(PRELOADED_STATE);
    secondPending.resolve(null);

    await expect(Promise.all([first, second])).resolves.toEqual([PRELOADED_STATE, null]);
  });

  it('does not share in-flight reads across separate request caches', async () => {
    const firstPending = deferred<KiloPassSubscriptionState | null>();
    const secondPending = deferred<KiloPassSubscriptionState | null>();
    mockGetKiloPassStateForUser
      .mockReturnValueOnce(firstPending.promise)
      .mockReturnValueOnce(secondPending.promise);

    const first = resolveKiloPassStateForQuery({ user: USER, requestCache: {} });
    const second = resolveKiloPassStateForQuery({ user: USER, requestCache: {} });

    expect(mockGetKiloPassStateForUser).toHaveBeenCalledTimes(2);
    firstPending.resolve(PRELOADED_STATE);
    secondPending.resolve(PRELOADED_STATE);

    await expect(Promise.all([first, second])).resolves.toEqual([PRELOADED_STATE, PRELOADED_STATE]);
  });

  it('removes settled entries so sequential calls observe fresh state', async () => {
    const requestCache = {};
    mockGetKiloPassStateForUser.mockResolvedValueOnce(PRELOADED_STATE).mockResolvedValueOnce(null);

    await expect(resolveKiloPassStateForQuery({ user: USER, requestCache })).resolves.toBe(
      PRELOADED_STATE
    );
    await expect(resolveKiloPassStateForQuery({ user: USER, requestCache })).resolves.toBeNull();
    expect(mockGetKiloPassStateForUser).toHaveBeenCalledTimes(2);
  });

  it('does not cache transient errors and allows a subsequent retry', async () => {
    const requestCache = {};
    mockGetKiloPassStateForUser
      .mockRejectedValueOnce(new Error('transient'))
      .mockResolvedValueOnce(PRELOADED_STATE);

    await expect(resolveKiloPassStateForQuery({ user: USER, requestCache })).rejects.toThrow(
      'transient'
    );
    await expect(resolveKiloPassStateForQuery({ user: USER, requestCache })).resolves.toBe(
      PRELOADED_STATE
    );
    expect(mockGetKiloPassStateForUser).toHaveBeenCalledTimes(2);
  });
});
