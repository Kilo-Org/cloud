import { afterEach, beforeEach, describe, expect, test, jest } from '@jest/globals';

import {
  invalidateServiceFeePriceTaxBehaviorCache,
  readServiceFeeTaxBehaviorFromPrice,
  resolveServiceFeeTaxInput,
  type StripePriceTaxReader,
} from '@kilocode/web-shared/lib/service-fees/tax';

function priceReader(retrieve: StripePriceTaxReader['prices']['retrieve']): StripePriceTaxReader {
  return { prices: { retrieve } };
}

beforeEach(() => {
  invalidateServiceFeePriceTaxBehaviorCache();
});

afterEach(() => {
  jest.restoreAllMocks();
  invalidateServiceFeePriceTaxBehaviorCache();
});

describe('service fee tax input', () => {
  test('public resolver inherits inline treatment and mirrors Price tax_behavior', async () => {
    const retrieve = jest.fn<StripePriceTaxReader['prices']['retrieve']>(async id => ({
      id,
      tax_behavior: 'exclusive',
    }));

    await expect(
      resolveServiceFeeTaxInput({
        principal: { kind: 'price', priceId: 'price_1' },
        stripe: priceReader(retrieve),
      })
    ).resolves.toEqual({ source: 'price', taxBehavior: 'exclusive' });
    await expect(resolveServiceFeeTaxInput({ principal: { kind: 'inline' } })).resolves.toEqual({
      source: 'inline_inherit',
    });
    expect(retrieve).toHaveBeenCalledWith('price_1');
  });

  test('Price-based resolution requires a Stripe reader', async () => {
    await expect(
      resolveServiceFeeTaxInput({ principal: { kind: 'price', priceId: 'price_1' } })
    ).rejects.toThrow('service_fee_tax_behavior_unresolved');
  });

  test('price helper mirrors exclusive and inclusive tax_behavior', async () => {
    await expect(
      readServiceFeeTaxBehaviorFromPrice({
        stripe: priceReader(async () => ({ id: 'price_1', tax_behavior: 'exclusive' })),
        priceId: 'price_1',
      })
    ).resolves.toEqual({ source: 'price', taxBehavior: 'exclusive' });

    await expect(
      readServiceFeeTaxBehaviorFromPrice({
        stripe: priceReader(async () => ({ id: 'price_2', tax_behavior: 'inclusive' })),
        priceId: 'price_2',
      })
    ).resolves.toEqual({ source: 'price', taxBehavior: 'inclusive' });
  });

  test('price helper rejects unspecified behavior and propagates retrieval failure', async () => {
    await expect(
      readServiceFeeTaxBehaviorFromPrice({
        stripe: priceReader(async () => ({ id: 'price_2', tax_behavior: 'unspecified' })),
        priceId: 'price_2',
      })
    ).rejects.toThrow('service_fee_tax_behavior_unresolved');

    await expect(
      readServiceFeeTaxBehaviorFromPrice({
        stripe: priceReader(async () => {
          throw new Error('stripe retrieval failed');
        }),
        priceId: 'price_3',
      })
    ).rejects.toThrow('stripe retrieval failed');
  });

  test('caches explicit tax_behavior across repeated resolutions', async () => {
    const retrieve = jest.fn<StripePriceTaxReader['prices']['retrieve']>(async id => ({
      id,
      tax_behavior: 'exclusive',
    }));
    const stripe = priceReader(retrieve);

    await expect(
      resolveServiceFeeTaxInput({ principal: { kind: 'price', priceId: 'price_cached' }, stripe })
    ).resolves.toEqual({ source: 'price', taxBehavior: 'exclusive' });
    await expect(
      readServiceFeeTaxBehaviorFromPrice({ stripe, priceId: 'price_cached' })
    ).resolves.toEqual({ source: 'price', taxBehavior: 'exclusive' });

    expect(retrieve).toHaveBeenCalledTimes(1);
  });

  test('deduplicates concurrent in-flight retrievals per priceId', async () => {
    let resolveRetrieve!: (price: { id: string; tax_behavior: 'inclusive' }) => void;
    const retrieve = jest.fn<StripePriceTaxReader['prices']['retrieve']>(
      id =>
        new Promise(resolve => {
          resolveRetrieve = price => resolve({ ...price, id });
        })
    );
    const stripe = priceReader(retrieve);

    const first = resolveServiceFeeTaxInput({
      principal: { kind: 'price', priceId: 'price_inflight' },
      stripe,
    });
    const second = resolveServiceFeeTaxInput({
      principal: { kind: 'price', priceId: 'price_inflight' },
      stripe,
    });

    expect(retrieve).toHaveBeenCalledTimes(1);
    resolveRetrieve({ id: 'price_inflight', tax_behavior: 'inclusive' });
    await expect(Promise.all([first, second])).resolves.toEqual([
      { source: 'price', taxBehavior: 'inclusive' },
      { source: 'price', taxBehavior: 'inclusive' },
    ]);
  });

  test('expires cached tax_behavior after its 5 minute TTL', async () => {
    const ttlMs = 5 * 60 * 1000;
    let now = 1_000_000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    const retrieve = jest.fn<StripePriceTaxReader['prices']['retrieve']>(async id => ({
      id,
      tax_behavior: 'exclusive',
    }));
    const stripe = priceReader(retrieve);

    await resolveServiceFeeTaxInput({
      principal: { kind: 'price', priceId: 'price_ttl' },
      stripe,
    });
    await resolveServiceFeeTaxInput({
      principal: { kind: 'price', priceId: 'price_ttl' },
      stripe,
    });
    expect(retrieve).toHaveBeenCalledTimes(1);

    now += ttlMs - 1;
    await resolveServiceFeeTaxInput({
      principal: { kind: 'price', priceId: 'price_ttl' },
      stripe,
    });
    expect(retrieve).toHaveBeenCalledTimes(1);

    now += 2;
    await resolveServiceFeeTaxInput({
      principal: { kind: 'price', priceId: 'price_ttl' },
      stripe,
    });
    expect(retrieve).toHaveBeenCalledTimes(2);
  });

  test('evicts oldest entries once the cache reaches its maximum size', async () => {
    const retrieve = jest.fn<StripePriceTaxReader['prices']['retrieve']>(async id => ({
      id,
      tax_behavior: 'exclusive',
    }));
    const stripe = priceReader(retrieve);

    for (let index = 0; index < 101; index += 1) {
      await resolveServiceFeeTaxInput({
        principal: { kind: 'price', priceId: `price_max_${index}` },
        stripe,
      });
    }
    expect(retrieve).toHaveBeenCalledTimes(101);

    await resolveServiceFeeTaxInput({
      principal: { kind: 'price', priceId: 'price_max_0' },
      stripe,
    });
    expect(retrieve).toHaveBeenCalledTimes(102);

    await resolveServiceFeeTaxInput({
      principal: { kind: 'price', priceId: 'price_max_100' },
      stripe,
    });
    expect(retrieve).toHaveBeenCalledTimes(102);
  });

  test('invalidates a single key and the full cache', async () => {
    const retrieve = jest.fn<StripePriceTaxReader['prices']['retrieve']>(async id => ({
      id,
      tax_behavior: 'inclusive',
    }));
    const stripe = priceReader(retrieve);

    await resolveServiceFeeTaxInput({ principal: { kind: 'price', priceId: 'price_a' }, stripe });
    await resolveServiceFeeTaxInput({ principal: { kind: 'price', priceId: 'price_b' }, stripe });
    expect(retrieve).toHaveBeenCalledTimes(2);

    invalidateServiceFeePriceTaxBehaviorCache('price_a');
    await resolveServiceFeeTaxInput({ principal: { kind: 'price', priceId: 'price_a' }, stripe });
    await resolveServiceFeeTaxInput({ principal: { kind: 'price', priceId: 'price_b' }, stripe });
    expect(retrieve).toHaveBeenCalledTimes(3);

    invalidateServiceFeePriceTaxBehaviorCache();
    await resolveServiceFeeTaxInput({ principal: { kind: 'price', priceId: 'price_a' }, stripe });
    await resolveServiceFeeTaxInput({ principal: { kind: 'price', priceId: 'price_b' }, stripe });
    expect(retrieve).toHaveBeenCalledTimes(5);
  });

  test('invalidated in-flight retrievals do not repopulate the cache', async () => {
    let resolveFirst!: (price: { id: string; tax_behavior: 'exclusive' }) => void;
    let calls = 0;
    const retrieve = jest.fn<StripePriceTaxReader['prices']['retrieve']>(id => {
      calls += 1;
      if (calls === 1) {
        return new Promise(resolve => {
          resolveFirst = price => resolve({ ...price, id });
        });
      }
      return Promise.resolve({ id, tax_behavior: 'inclusive' });
    });
    const stripe = priceReader(retrieve);

    const first = resolveServiceFeeTaxInput({
      principal: { kind: 'price', priceId: 'price_stale' },
      stripe,
    });
    invalidateServiceFeePriceTaxBehaviorCache('price_stale');
    resolveFirst({ id: 'price_stale', tax_behavior: 'exclusive' });

    await expect(first).resolves.toEqual({ source: 'price', taxBehavior: 'exclusive' });
    await expect(
      resolveServiceFeeTaxInput({ principal: { kind: 'price', priceId: 'price_stale' }, stripe })
    ).resolves.toEqual({ source: 'price', taxBehavior: 'inclusive' });
    expect(retrieve).toHaveBeenCalledTimes(2);
  });

  test('does not cache unspecified or failed retrievals', async () => {
    let behavior: 'unspecified' | 'exclusive' = 'unspecified';
    const retrieve = jest.fn<StripePriceTaxReader['prices']['retrieve']>(async id => ({
      id,
      tax_behavior: behavior,
    }));
    const stripe = priceReader(retrieve);

    await expect(
      resolveServiceFeeTaxInput({
        principal: { kind: 'price', priceId: 'price_unresolved' },
        stripe,
      })
    ).rejects.toThrow('service_fee_tax_behavior_unresolved');

    behavior = 'exclusive';
    await expect(
      resolveServiceFeeTaxInput({
        principal: { kind: 'price', priceId: 'price_unresolved' },
        stripe,
      })
    ).resolves.toEqual({ source: 'price', taxBehavior: 'exclusive' });
    expect(retrieve).toHaveBeenCalledTimes(2);

    const failing = jest
      .fn<StripePriceTaxReader['prices']['retrieve']>()
      .mockRejectedValueOnce(new Error('stripe retrieval failed'))
      .mockResolvedValueOnce({ id: 'price_failure', tax_behavior: 'inclusive' });
    const failingStripe = priceReader(failing);
    await expect(
      resolveServiceFeeTaxInput({
        principal: { kind: 'price', priceId: 'price_failure' },
        stripe: failingStripe,
      })
    ).rejects.toThrow('stripe retrieval failed');
    await expect(
      resolveServiceFeeTaxInput({
        principal: { kind: 'price', priceId: 'price_failure' },
        stripe: failingStripe,
      })
    ).resolves.toEqual({ source: 'price', taxBehavior: 'inclusive' });
    expect(failing).toHaveBeenCalledTimes(2);
  });

  test('direct explicit taxBehavior resolves without retrieving the Stripe Price', async () => {
    const retrieve = jest.fn<StripePriceTaxReader['prices']['retrieve']>(async () => {
      throw new Error('should not retrieve');
    });
    const stripe = priceReader(retrieve);

    await expect(
      resolveServiceFeeTaxInput({
        principal: { kind: 'price', priceId: 'price_direct', taxBehavior: 'inclusive' },
        stripe,
      })
    ).resolves.toEqual({ source: 'price', taxBehavior: 'inclusive' });
    await expect(
      resolveServiceFeeTaxInput({
        principal: { kind: 'price', priceId: 'price_direct', taxBehavior: 'exclusive' },
      })
    ).resolves.toEqual({ source: 'price', taxBehavior: 'exclusive' });
    expect(retrieve).not.toHaveBeenCalled();
  });

  test('direct unspecified or null taxBehavior rejects without retrieving the Stripe Price', async () => {
    const retrieve = jest.fn<StripePriceTaxReader['prices']['retrieve']>(async () => {
      throw new Error('should not retrieve');
    });
    const stripe = priceReader(retrieve);

    await expect(
      resolveServiceFeeTaxInput({
        principal: { kind: 'price', priceId: 'price_direct', taxBehavior: 'unspecified' },
        stripe,
      })
    ).rejects.toThrow('service_fee_tax_behavior_unresolved');
    await expect(
      resolveServiceFeeTaxInput({
        principal: { kind: 'price', priceId: 'price_direct', taxBehavior: null },
        stripe,
      })
    ).rejects.toThrow('service_fee_tax_behavior_unresolved');
    expect(retrieve).not.toHaveBeenCalled();
  });
});
