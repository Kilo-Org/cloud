import Stripe from 'stripe';

jest.mock('@kilocode/web-shared/lib/stripe-client', () => {
  const client = {
    paymentMethods: {
      retrieve: jest.fn(),
    },
  };
  return { client, getStripeClient: async () => client };
});

import {
  invalidatePaymentMethodInfoCache,
  retrievePaymentMethodInfo,
} from './stripePaymentMethodInfo';

const { client } = jest.requireMock<{ client: Stripe }>('@kilocode/web-shared/lib/stripe-client');

const mockRetrieve = client.paymentMethods.retrieve as jest.Mock;

describe('retrievePaymentMethodInfo', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.useRealTimers();
    invalidatePaymentMethodInfoCache();
  });

  afterEach(() => {
    invalidatePaymentMethodInfoCache();
    jest.useRealTimers();
  });

  it('returns null for a null id without calling Stripe', async () => {
    await expect(retrievePaymentMethodInfo(null)).resolves.toBeNull();
    expect(mockRetrieve).not.toHaveBeenCalled();
  });

  it('returns null for an undefined id without calling Stripe', async () => {
    await expect(retrievePaymentMethodInfo(undefined)).resolves.toBeNull();
    expect(mockRetrieve).not.toHaveBeenCalled();
  });

  it('returns null when Stripe reports the resource is missing', async () => {
    mockRetrieve.mockRejectedValue(
      new Stripe.errors.StripeInvalidRequestError({
        type: 'invalid_request_error',
        code: 'resource_missing',
        message: 'No such payment method',
      })
    );

    await expect(retrievePaymentMethodInfo('pm_missing')).resolves.toBeNull();
  });

  it('rethrows a Stripe authentication failure', async () => {
    const error = new Stripe.errors.StripeAuthenticationError({
      type: 'authentication_error',
      message: 'Invalid API Key',
    });
    mockRetrieve.mockRejectedValue(error);

    await expect(retrievePaymentMethodInfo('pm_123')).rejects.toBe(error);
  });

  it('rethrows a plain error', async () => {
    mockRetrieve.mockRejectedValue(new Error('boom'));

    await expect(retrievePaymentMethodInfo('pm_123')).rejects.toThrow('boom');
  });

  it('maps a payment method to its info fields', async () => {
    mockRetrieve.mockResolvedValue({
      id: 'pm_123',
      type: 'card',
      card: { last4: '4242', brand: 'visa' },
      link: { email: 'test@example.test' },
    });

    await expect(retrievePaymentMethodInfo('pm_123')).resolves.toEqual({
      type: 'card',
      last4: '4242',
      brand: 'visa',
      linkEmail: 'test@example.test',
      stripePaymentMethodId: 'pm_123',
    });
  });

  it('serves repeated reads from cache and returns a fresh clone each time', async () => {
    mockRetrieve.mockResolvedValue({
      id: 'pm_cached',
      type: 'card',
      card: { last4: '4242', brand: 'visa' },
      link: null,
    });

    const first = await retrievePaymentMethodInfo('pm_cached');
    if (!first) throw new Error('expected cached payment method info');
    first.last4 = '0000';

    const second = await retrievePaymentMethodInfo('pm_cached');

    expect(mockRetrieve).toHaveBeenCalledTimes(1);
    expect(second).toEqual({
      type: 'card',
      last4: '4242',
      brand: 'visa',
      linkEmail: null,
      stripePaymentMethodId: 'pm_cached',
    });
    expect(second).not.toBe(first);
  });

  it('caches resource_missing null answers', async () => {
    mockRetrieve.mockRejectedValue(
      new Stripe.errors.StripeInvalidRequestError({
        type: 'invalid_request_error',
        code: 'resource_missing',
        message: 'No such payment method',
      })
    );

    await expect(retrievePaymentMethodInfo('pm_missing_cached')).resolves.toBeNull();
    await expect(retrievePaymentMethodInfo('pm_missing_cached')).resolves.toBeNull();

    expect(mockRetrieve).toHaveBeenCalledTimes(1);
  });

  it('does not cache non-resource_missing errors', async () => {
    const error = new Stripe.errors.StripeAuthenticationError({
      type: 'authentication_error',
      message: 'Invalid API Key',
    });
    mockRetrieve.mockRejectedValue(error);

    await expect(retrievePaymentMethodInfo('pm_error')).rejects.toBe(error);
    await expect(retrievePaymentMethodInfo('pm_error')).rejects.toBe(error);

    expect(mockRetrieve).toHaveBeenCalledTimes(2);
  });

  it('expires cached entries after the TTL', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
    mockRetrieve.mockResolvedValue({
      id: 'pm_ttl',
      type: 'card',
      card: { last4: '4242', brand: 'visa' },
      link: null,
    });

    await retrievePaymentMethodInfo('pm_ttl');
    jest.advanceTimersByTime(60_001);
    await retrievePaymentMethodInfo('pm_ttl');

    expect(mockRetrieve).toHaveBeenCalledTimes(2);
  });

  it('evicts the least recently used entry once the cache is full', async () => {
    mockRetrieve.mockImplementation(async (id: string) => ({
      id,
      type: 'card',
      card: { last4: '4242', brand: 'visa' },
      link: null,
    }));

    for (let i = 0; i < 2000; i++) {
      await retrievePaymentMethodInfo(`pm_lru_${i}`);
    }
    mockRetrieve.mockClear();

    // Refreshing pm_lru_0 keeps it beyond the next insertion; adding a 2001st entry evicts
    // pm_lru_1 instead.
    await retrievePaymentMethodInfo('pm_lru_0');
    await retrievePaymentMethodInfo('pm_lru_new');
    await retrievePaymentMethodInfo('pm_lru_0');
    await retrievePaymentMethodInfo('pm_lru_1');

    expect(mockRetrieve).toHaveBeenCalledTimes(2);
    expect(mockRetrieve).toHaveBeenNthCalledWith(1, 'pm_lru_new');
    expect(mockRetrieve).toHaveBeenNthCalledWith(2, 'pm_lru_1');
  });

  it('coalesces concurrent lookups for the same payment method', async () => {
    let resolveRetrieve: (value: Stripe.Response<Stripe.PaymentMethod>) => void = () => {};
    mockRetrieve.mockReturnValueOnce(
      new Promise<Stripe.Response<Stripe.PaymentMethod>>(resolve => {
        resolveRetrieve = resolve;
      })
    );

    const firstPromise = retrievePaymentMethodInfo('pm_inflight');
    const secondPromise = retrievePaymentMethodInfo('pm_inflight');

    resolveRetrieve({
      id: 'pm_inflight',
      type: 'card',
      card: { last4: '4242', brand: 'visa' },
      link: null,
    } as unknown as Stripe.Response<Stripe.PaymentMethod>);

    const [first, second] = await Promise.all([firstPromise, secondPromise]);
    expect(first).toEqual(second);
    expect(first).not.toBe(second);
    expect(mockRetrieve).toHaveBeenCalledTimes(1);
  });

  it('evicts only the invalidated payment method', async () => {
    mockRetrieve.mockImplementation(async (id: string) => ({
      id,
      type: 'card',
      card: { last4: id === 'pm_invalidate' ? '1111' : '2222', brand: 'visa' },
      link: null,
    }));

    await retrievePaymentMethodInfo('pm_invalidate');
    await retrievePaymentMethodInfo('pm_keep');
    mockRetrieve.mockClear();

    invalidatePaymentMethodInfoCache('pm_invalidate');

    const kept = await retrievePaymentMethodInfo('pm_keep');
    expect(kept?.last4).toBe('2222');
    expect(mockRetrieve).not.toHaveBeenCalled();

    mockRetrieve.mockResolvedValueOnce({
      id: 'pm_invalidate',
      type: 'card',
      card: { last4: '3333', brand: 'visa' },
      link: null,
    });
    const refreshed = await retrievePaymentMethodInfo('pm_invalidate');

    expect(refreshed?.last4).toBe('3333');
    expect(mockRetrieve).toHaveBeenCalledTimes(1);
    expect(mockRetrieve).toHaveBeenCalledWith('pm_invalidate');
  });

  it('clears the whole cache when invalidated without an id', async () => {
    mockRetrieve.mockImplementation(async (id: string) => ({
      id,
      type: 'card',
      card: { last4: '4242', brand: 'visa' },
      link: null,
    }));

    await retrievePaymentMethodInfo('pm_one');
    await retrievePaymentMethodInfo('pm_two');
    invalidatePaymentMethodInfoCache();
    await retrievePaymentMethodInfo('pm_one');

    expect(mockRetrieve).toHaveBeenCalledTimes(3);
  });

  it('prevents an in-flight lookup started before invalidation from repopulating the cache', async () => {
    let resolveRetrieve: (value: Stripe.Response<Stripe.PaymentMethod>) => void = () => {};
    mockRetrieve.mockReturnValueOnce(
      new Promise<Stripe.Response<Stripe.PaymentMethod>>(resolve => {
        resolveRetrieve = resolve;
      })
    );

    const stalePromise = retrievePaymentMethodInfo('pm_stale');
    invalidatePaymentMethodInfoCache('pm_stale');
    resolveRetrieve({
      id: 'pm_stale',
      type: 'card',
      card: { last4: '1111', brand: 'visa' },
      link: null,
    } as unknown as Stripe.Response<Stripe.PaymentMethod>);
    await stalePromise;

    mockRetrieve.mockResolvedValue({
      id: 'pm_stale',
      type: 'card',
      card: { last4: '2222', brand: 'visa' },
      link: null,
    });
    const fresh = await retrievePaymentMethodInfo('pm_stale');

    expect(mockRetrieve).toHaveBeenCalledTimes(2);
    expect(fresh?.last4).toBe('2222');
  });

  it('prevents an in-flight lookup started before a full cache clear from repopulating the cache', async () => {
    let resolveRetrieve: (value: Stripe.Response<Stripe.PaymentMethod>) => void = () => {};
    mockRetrieve.mockReturnValueOnce(
      new Promise<Stripe.Response<Stripe.PaymentMethod>>(resolve => {
        resolveRetrieve = resolve;
      })
    );

    const stalePromise = retrievePaymentMethodInfo('pm_stale_clear');
    invalidatePaymentMethodInfoCache();
    resolveRetrieve({
      id: 'pm_stale_clear',
      type: 'card',
      card: { last4: '1111', brand: 'visa' },
      link: null,
    } as unknown as Stripe.Response<Stripe.PaymentMethod>);
    await stalePromise;

    mockRetrieve.mockResolvedValue({
      id: 'pm_stale_clear',
      type: 'card',
      card: { last4: '2222', brand: 'visa' },
      link: null,
    });
    const fresh = await retrievePaymentMethodInfo('pm_stale_clear');

    expect(mockRetrieve).toHaveBeenCalledTimes(2);
    expect(fresh?.last4).toBe('2222');
  });
});
