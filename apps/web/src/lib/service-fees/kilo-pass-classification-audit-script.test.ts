import { beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';
import type Stripe from 'stripe';

import type * as KiloPassAuditScript from '../../scripts/service-fees/kilo-pass-classification-audit';

const mockRetrieve = jest.fn<(id: string) => Promise<Stripe.Subscription>>();
const mockList =
  jest.fn<
    (params: Stripe.SubscriptionItemListParams) => Promise<Stripe.ApiList<Stripe.SubscriptionItem>>
  >();

// `jest.mock` from `@jest/globals` is not hoisted here, so the mock is registered first and the
// script is imported only afterwards; it then never binds the real Stripe client.
jest.doMock('@kilocode/web-shared/lib/stripe-client', () => ({
  getStripeClient: async () => ({
    subscriptions: { retrieve: mockRetrieve },
    subscriptionItems: { list: mockList },
  }),
}));

let retrieveStripeSubscriptionSnapshot: typeof KiloPassAuditScript.retrieveStripeSubscriptionSnapshot;

beforeAll(async () => {
  ({ retrieveStripeSubscriptionSnapshot } =
    await import('../../scripts/service-fees/kilo-pass-classification-audit'));
});

function subscriptionItem(id: string): Stripe.SubscriptionItem {
  return {
    id,
    price: { id: `price_${id}`, product: `prod_${id}` },
  } as Stripe.SubscriptionItem;
}

function subscription(): Stripe.Subscription {
  return {
    id: 'sub_audit',
    status: 'active',
    metadata: {},
  } as Stripe.Subscription;
}

function itemPage(
  data: Stripe.SubscriptionItem[],
  hasMore: boolean
): Stripe.ApiList<Stripe.SubscriptionItem> {
  return {
    object: 'list',
    data,
    has_more: hasMore,
    url: '/v1/subscription_items',
  };
}

describe('retrieveStripeSubscriptionSnapshot', () => {
  beforeEach(() => {
    mockRetrieve.mockReset();
    mockList.mockReset();
    mockRetrieve.mockResolvedValue(subscription());
  });

  test('requests up to 100 expanded subscription items', async () => {
    mockList.mockResolvedValue(itemPage([subscriptionItem('si_pass')], false));

    await expect(retrieveStripeSubscriptionSnapshot('sub_audit')).resolves.toMatchObject({
      id: 'sub_audit',
      items: [{ id: 'si_pass', priceId: 'price_si_pass', productId: 'prod_si_pass' }],
    });
    expect(mockRetrieve).toHaveBeenCalledWith('sub_audit');
    expect(mockList).toHaveBeenCalledWith({
      subscription: 'sub_audit',
      limit: 100,
      expand: ['data.price'],
    });
  });

  test('paginates instead of silently truncating subscription items', async () => {
    mockList
      .mockResolvedValueOnce(itemPage([subscriptionItem('si_1')], true))
      .mockResolvedValueOnce(itemPage([subscriptionItem('si_2')], false));

    await expect(retrieveStripeSubscriptionSnapshot('sub_audit')).resolves.toMatchObject({
      items: [{ id: 'si_1' }, { id: 'si_2' }],
    });
    expect(mockList).toHaveBeenNthCalledWith(2, {
      subscription: 'sub_audit',
      limit: 100,
      expand: ['data.price'],
      starting_after: 'si_1',
    });
  });
});
