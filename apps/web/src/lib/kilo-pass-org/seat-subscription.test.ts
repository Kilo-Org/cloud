import { afterEach, beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';
import Stripe from 'stripe';
import type * as SeatSubscriptionModule from './seat-subscription';

let seatSubscription: typeof SeatSubscriptionModule;

const limit = jest.fn<() => Promise<Array<Record<string, unknown>>>>();
const select = jest.fn<(...args: unknown[]) => unknown>();
const retrieve = jest.fn<(id: string) => Promise<Stripe.Subscription>>();
const getStripeClient = jest.fn(async () => ({ subscriptions: { retrieve } }));

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  db: { select: (...args: unknown[]) => select(...args) },
}));
jest.mock('@kilocode/web-shared/lib/stripe-client', () => ({
  getStripeClient: () => getStripeClient(),
}));
jest.mock('@kilocode/web-shared/lib/organizations/stripe-seat-line-items', () => ({
  isSeatLineItem: (item: { id?: string }) =>
    item.id === 'si_seat' || item.id === 'si_paid_seat' || item.id === 'si_free_seat',
  SEAT_PRICE_IDS: new Set(['price_paid_seat']),
}));

const chain = {
  from: (): unknown => chain,
  where: (): unknown => chain,
  orderBy: (): unknown => chain,
  limit: () => limit(),
};

function purchase(organizationId: string, subscriptionId: string) {
  return {
    organizationId,
    subscriptionId,
    cadence: 'monthly',
    renewalAt: '2026-09-01T00:00:00.000Z',
    paidSeatCount: 3,
  };
}

const DEFAULT_PERIOD_END = Math.floor(Date.parse('2026-09-01T00:00:00.000Z') / 1000);

function subscription(id: string, overrides: Partial<Stripe.Subscription> = {}) {
  return {
    id,
    status: 'active',
    ended_at: null,
    items: {
      data: [
        {
          id: 'si_seat',
          quantity: 3,
          price: { id: 'price_seat', recurring: { interval: 'month' } },
          current_period_start: DEFAULT_PERIOD_END - 31 * 24 * 60 * 60,
          current_period_end: DEFAULT_PERIOD_END,
        },
      ],
    },
    ...overrides,
  } as unknown as Stripe.Subscription;
}

const flush = () => new Promise<void>(resolve => setImmediate(resolve));

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('getActiveKiloPassSeatSubscription', () => {
  beforeAll(async () => {
    seatSubscription = await import('./seat-subscription');
  });

  beforeEach(() => {
    seatSubscription.clearActiveKiloPassSeatSubscriptionCache();
    jest.clearAllMocks();
    select.mockReturnValue(chain);
    limit.mockResolvedValue([]);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('evicts the least recently used entry at the bounded cache size', async () => {
    const ids = Array.from(
      { length: seatSubscription.ACTIVE_SEAT_SUBSCRIPTION_CACHE_MAX_ENTRIES },
      (_, index) => `lru-${crypto.randomUUID()}-${index}`
    );
    for (const id of ids) {
      await seatSubscription.getActiveKiloPassSeatSubscription(id);
    }
    expect(select).toHaveBeenCalledTimes(
      seatSubscription.ACTIVE_SEAT_SUBSCRIPTION_CACHE_MAX_ENTRIES
    );

    await seatSubscription.getActiveKiloPassSeatSubscription(ids[0]!);
    expect(select).toHaveBeenCalledTimes(
      seatSubscription.ACTIVE_SEAT_SUBSCRIPTION_CACHE_MAX_ENTRIES
    );

    await seatSubscription.getActiveKiloPassSeatSubscription(`lru-${crypto.randomUUID()}`);
    expect(select).toHaveBeenCalledTimes(
      seatSubscription.ACTIVE_SEAT_SUBSCRIPTION_CACHE_MAX_ENTRIES + 1
    );

    await seatSubscription.getActiveKiloPassSeatSubscription(ids[0]!);
    expect(select).toHaveBeenCalledTimes(
      seatSubscription.ACTIVE_SEAT_SUBSCRIPTION_CACHE_MAX_ENTRIES + 1
    );

    await seatSubscription.getActiveKiloPassSeatSubscription(ids[1]!);
    expect(select).toHaveBeenCalledTimes(
      seatSubscription.ACTIVE_SEAT_SUBSCRIPTION_CACHE_MAX_ENTRIES + 2
    );
  });

  test('returns the cached active lookup without another DB query or Stripe retrieve', async () => {
    const organizationId = `org-${crypto.randomUUID()}`;
    const subscriptionId = `sub-${crypto.randomUUID()}`;
    limit.mockResolvedValue([purchase(organizationId, subscriptionId)]);
    retrieve.mockResolvedValue(subscription(subscriptionId));

    const first = await seatSubscription.getActiveKiloPassSeatSubscription(organizationId);
    const second = await seatSubscription.getActiveKiloPassSeatSubscription(organizationId);

    expect(second).toEqual(first);
    expect(second?.subscription.id).toBe(subscriptionId);
    expect(select).toHaveBeenCalledTimes(1);
    expect(retrieve).toHaveBeenCalledTimes(1);

    seatSubscription.invalidateActiveKiloPassSeatSubscriptionCache(organizationId);
    await seatSubscription.getActiveKiloPassSeatSubscription(organizationId);
    expect(select).toHaveBeenCalledTimes(2);
    expect(retrieve).toHaveBeenCalledTimes(2);
  });

  test('coalesces concurrent lookups for the same organization', async () => {
    const organizationId = `org-${crypto.randomUUID()}`;
    const subscriptionId = `sub-${crypto.randomUUID()}`;
    const pending = deferred<Stripe.Subscription>();
    limit.mockResolvedValue([purchase(organizationId, subscriptionId)]);
    retrieve.mockReturnValue(pending.promise);

    const first = seatSubscription.getActiveKiloPassSeatSubscription(organizationId);
    const second = seatSubscription.getActiveKiloPassSeatSubscription(organizationId);
    expect(second).toBe(first);

    await flush();
    pending.resolve(subscription(subscriptionId));
    const [firstResult, secondResult] = await Promise.all([first, second]);

    expect(firstResult).toEqual(secondResult);
    expect(select).toHaveBeenCalledTimes(1);
    expect(retrieve).toHaveBeenCalledTimes(1);
  });

  test('expires cached entries after the TTL', async () => {
    const organizationId = `org-${crypto.randomUUID()}`;
    const subscriptionId = `sub-${crypto.randomUUID()}`;
    const now = 1_000_000;
    const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(now);
    limit.mockResolvedValue([purchase(organizationId, subscriptionId)]);
    retrieve.mockResolvedValue(subscription(subscriptionId));

    await seatSubscription.getActiveKiloPassSeatSubscription(organizationId);
    nowSpy.mockReturnValue(now + seatSubscription.ACTIVE_SEAT_SUBSCRIPTION_CACHE_TTL_MS - 1);
    await seatSubscription.getActiveKiloPassSeatSubscription(organizationId);
    expect(select).toHaveBeenCalledTimes(1);
    expect(retrieve).toHaveBeenCalledTimes(1);

    nowSpy.mockReturnValue(now + seatSubscription.ACTIVE_SEAT_SUBSCRIPTION_CACHE_TTL_MS);
    await seatSubscription.getActiveKiloPassSeatSubscription(organizationId);
    expect(select).toHaveBeenCalledTimes(2);
    expect(retrieve).toHaveBeenCalledTimes(2);
  });

  test('bypasses the cached value when requested', async () => {
    const organizationId = `org-${crypto.randomUUID()}`;
    const firstSubscriptionId = `sub-${crypto.randomUUID()}`;
    const secondSubscriptionId = `sub-${crypto.randomUUID()}`;
    limit.mockResolvedValue([purchase(organizationId, firstSubscriptionId)]);
    retrieve.mockResolvedValue(subscription(firstSubscriptionId));

    await seatSubscription.getActiveKiloPassSeatSubscription(organizationId);
    retrieve.mockResolvedValue(subscription(secondSubscriptionId));

    const bypassed = await seatSubscription.getActiveKiloPassSeatSubscription(organizationId, {
      bypassCache: true,
    });
    expect(bypassed?.subscription.id).toBe(secondSubscriptionId);
    expect(select).toHaveBeenCalledTimes(2);
    expect(retrieve).toHaveBeenCalledTimes(2);

    const cached = await seatSubscription.getActiveKiloPassSeatSubscription(organizationId);
    expect(cached?.subscription.id).toBe(firstSubscriptionId);
    expect(select).toHaveBeenCalledTimes(2);
    expect(retrieve).toHaveBeenCalledTimes(2);
  });

  test('derives purchase snapshot from the live seat item when webhooks are stale', async () => {
    const organizationId = `org-${crypto.randomUUID()}`;
    const subscriptionId = `sub-${crypto.randomUUID()}`;
    limit.mockResolvedValue([purchase(organizationId, subscriptionId)]);
    retrieve.mockResolvedValue(
      subscription(subscriptionId, {
        items: {
          data: [
            {
              id: 'si_seat',
              quantity: 7,
              price: { id: 'price_seat', recurring: { interval: 'year' } },
              current_period_start: Math.floor(Date.parse('2026-08-01T00:00:00.000Z') / 1000),
              current_period_end: Math.floor(Date.parse('2027-08-01T00:00:00.000Z') / 1000),
            },
          ],
        } as Stripe.ApiList<Stripe.SubscriptionItem>,
      })
    );

    const active = await seatSubscription.getActiveKiloPassSeatSubscription(organizationId);

    expect(active?.purchase).toEqual({
      subscriptionId,
      cadence: 'yearly',
      renewalAt: '2027-08-01T00:00:00.000Z',
      paidSeatCount: 7,
    });
  });

  test.each([
    ['free promotional seat item first', ['si_free_seat', 'si_paid_seat']],
    ['paid seat item first', ['si_paid_seat', 'si_free_seat']],
  ] as const)(
    'aggregates seat quantities and prefers the paid seat item for cadence and period (%s)',
    async (_label, order) => {
      const organizationId = `org-${crypto.randomUUID()}`;
      const subscriptionId = `sub-${crypto.randomUUID()}`;
      limit.mockResolvedValue([purchase(organizationId, subscriptionId)]);
      const freeItem = {
        id: 'si_free_seat',
        quantity: 3,
        price: {
          id: 'price_free_seat',
          unit_amount: 0,
          recurring: { interval: 'month' },
        },
        current_period_start: Math.floor(Date.parse('2026-08-01T00:00:00.000Z') / 1000),
        current_period_end: Math.floor(Date.parse('2026-09-01T00:00:00.000Z') / 1000),
      };
      const paidItem = {
        id: 'si_paid_seat',
        quantity: 5,
        price: {
          id: 'price_paid_seat',
          unit_amount: 2000,
          recurring: { interval: 'year' },
        },
        current_period_start: Math.floor(Date.parse('2026-08-01T00:00:00.000Z') / 1000),
        current_period_end: Math.floor(Date.parse('2027-08-01T00:00:00.000Z') / 1000),
      };
      const items = order.map(id => (id === 'si_free_seat' ? freeItem : paidItem));
      retrieve.mockResolvedValue(
        subscription(subscriptionId, {
          items: { data: items } as Stripe.ApiList<Stripe.SubscriptionItem>,
        })
      );

      const active = await seatSubscription.getActiveKiloPassSeatSubscription(organizationId);

      expect(active?.purchase).toEqual({
        subscriptionId,
        cadence: 'yearly',
        renewalAt: '2027-08-01T00:00:00.000Z',
        paidSeatCount: 8,
      });
    }
  );

  test('does not cache Stripe missing-subscription errors', async () => {
    const organizationId = `org-${crypto.randomUUID()}`;
    const subscriptionId = `sub-${crypto.randomUUID()}`;
    limit.mockResolvedValue([purchase(organizationId, subscriptionId)]);
    retrieve.mockRejectedValue(
      new Stripe.errors.StripeInvalidRequestError({
        type: 'invalid_request_error',
        code: 'resource_missing',
      })
    );

    await expect(
      seatSubscription.getActiveKiloPassSeatSubscription(organizationId)
    ).resolves.toBeNull();
    await expect(
      seatSubscription.getActiveKiloPassSeatSubscription(organizationId)
    ).resolves.toBeNull();

    expect(select).toHaveBeenCalledTimes(2);
    expect(retrieve).toHaveBeenCalledTimes(2);
  });

  test('does not cache transient Stripe errors', async () => {
    const organizationId = `org-${crypto.randomUUID()}`;
    const subscriptionId = `sub-${crypto.randomUUID()}`;
    const unavailable = new Stripe.errors.StripeAPIError({
      type: 'api_error',
      message: 'Stripe is unavailable',
    });
    limit.mockResolvedValue([purchase(organizationId, subscriptionId)]);
    retrieve.mockRejectedValue(unavailable);

    await expect(seatSubscription.getActiveKiloPassSeatSubscription(organizationId)).rejects.toBe(
      unavailable
    );
    await expect(seatSubscription.getActiveKiloPassSeatSubscription(organizationId)).rejects.toBe(
      unavailable
    );

    expect(select).toHaveBeenCalledTimes(2);
    expect(retrieve).toHaveBeenCalledTimes(2);
  });

  test('drops an in-flight result invalidated before it resolves', async () => {
    const organizationId = `org-${crypto.randomUUID()}`;
    const subscriptionId = `sub-${crypto.randomUUID()}`;
    const oldSubscriptionId = `sub-old-${crypto.randomUUID()}`;
    const newSubscriptionId = `sub-new-${crypto.randomUUID()}`;
    const stale = deferred<Stripe.Subscription>();
    limit.mockResolvedValue([purchase(organizationId, subscriptionId)]);
    retrieve.mockReturnValueOnce(stale.promise);
    retrieve.mockResolvedValueOnce(subscription(newSubscriptionId));

    const staleLookup = seatSubscription.getActiveKiloPassSeatSubscription(organizationId);
    await flush();
    seatSubscription.invalidateActiveKiloPassSeatSubscriptionCache(organizationId);
    const freshLookup = seatSubscription.getActiveKiloPassSeatSubscription(organizationId);
    const freshResult = await freshLookup;
    stale.resolve(subscription(oldSubscriptionId));
    const staleResult = await staleLookup;

    expect(staleResult?.subscription.id).toBe(oldSubscriptionId);
    expect(freshResult?.subscription.id).toBe(newSubscriptionId);

    const afterInvalidation =
      await seatSubscription.getActiveKiloPassSeatSubscription(organizationId);
    expect(afterInvalidation?.subscription.id).toBe(newSubscriptionId);
    expect(select).toHaveBeenCalledTimes(2);
    expect(retrieve).toHaveBeenCalledTimes(2);
  });
});
