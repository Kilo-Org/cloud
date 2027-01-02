import { beforeEach, describe, expect, test } from '@jest/globals';
import type Stripe from 'stripe';
import { captureException } from '@sentry/nextjs';

import { loadSubscription } from '@/lib/service-fees/stripe-helpers';

jest.mock('server-only', () => ({}));
jest.mock('@sentry/nextjs', () => ({
  captureException: jest.fn(),
}));

const mockedCaptureException = jest.mocked(captureException);

function invoiceWithSubscription(subscription: string | Stripe.Subscription): Stripe.Invoice {
  return {
    id: 'in_test_123',
    parent: {
      subscription_details: {
        subscription,
      },
    },
  } as unknown as Stripe.Invoice;
}

describe('loadSubscription', () => {
  beforeEach(() => {
    mockedCaptureException.mockClear();
  });

  test('returns null without reporting when the subscription is resource_missing', async () => {
    const error = Object.assign(new Error('No such subscription'), { code: 'resource_missing' });
    const stripe = {
      subscriptions: {
        retrieve: jest.fn(async () => {
          throw error;
        }),
      },
    };

    await expect(loadSubscription(invoiceWithSubscription('sub_missing'), stripe)).resolves.toBe(
      null
    );
    expect(mockedCaptureException).not.toHaveBeenCalled();
  });

  test('reports unexpected retrieval errors and returns null', async () => {
    const error = new Error('Stripe unavailable');
    const stripe = {
      subscriptions: {
        retrieve: jest.fn(async () => {
          throw error;
        }),
      },
    };

    await expect(loadSubscription(invoiceWithSubscription('sub_fail'), stripe)).resolves.toBe(null);
    expect(mockedCaptureException).toHaveBeenCalledTimes(1);
    expect(mockedCaptureException).toHaveBeenCalledWith(error, {
      tags: { source: 'service_fee_load_subscription' },
      extra: {
        stripeInvoiceId: 'in_test_123',
        stripeSubscriptionId: 'sub_fail',
      },
    });
  });

  test('returns an expanded subscription without calling retrieve', async () => {
    const expanded = { id: 'sub_expanded' } as Stripe.Subscription;
    const retrieve = jest.fn(async () => expanded);
    const stripe = { subscriptions: { retrieve } };

    await expect(loadSubscription(invoiceWithSubscription(expanded), stripe)).resolves.toBe(
      expanded
    );
    expect(retrieve).not.toHaveBeenCalled();
    expect(mockedCaptureException).not.toHaveBeenCalled();
  });
});
