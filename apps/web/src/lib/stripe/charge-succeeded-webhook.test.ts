import { describe, test, expect, beforeEach, afterEach } from '@jest/globals';
import type Stripe from 'stripe';

jest.mock('@/lib/user', () => ({
  __esModule: true,
  findUserByStripeCustomerId: jest.fn(async () => undefined),
}));
jest.mock('@kilocode/web-shared/lib/stripe-client', () => ({
  __esModule: true,
  getStripeClient: jest.fn(),
  invalidateStripePaymentMethodCache: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/stripe-invoice-payments', () => ({
  __esModule: true,
  getStripeChargeInvoice: jest.fn(),
  getStripeInvoiceChargeId: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/bouncer/credit-events', () => ({
  __esModule: true,
  enqueueCreditEvent: jest.fn(),
  reportChargeAttempted: jest.fn(),
}));

import { processStripePaymentEventHook } from '@/lib/stripe';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { findUserByStripeCustomerId } from '@/lib/user';
import { getStripeClient } from '@kilocode/web-shared/lib/stripe-client';
import { getStripeChargeInvoice } from '@kilocode/web-shared/lib/stripe-invoice-payments';
import { enqueueCreditEvent } from '@kilocode/web-shared/lib/bouncer/credit-events';

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
};

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function paymentIntent(overrides: Partial<Stripe.PaymentIntent> = {}): Stripe.PaymentIntent {
  return {
    id: 'pi_test',
    object: 'payment_intent',
    metadata: { kiloUserId: 'user_test' },
    ...overrides,
  } as Stripe.PaymentIntent;
}

function charge(overrides: Partial<Stripe.Charge> = {}): Stripe.Charge {
  return {
    id: 'ch_test',
    object: 'charge',
    amount: 2500,
    customer: 'cus_test',
    payment_intent: 'pi_test',
    payment_method_details: { card: { fingerprint: 'fp_test' } },
    ...overrides,
  } as Stripe.Charge;
}

function chargeSucceededEvent(chargeObject: Stripe.Charge): Stripe.ChargeSucceededEvent {
  return {
    id: 'evt_test',
    object: 'event',
    api_version: '2023-10-16',
    created: 1234567890,
    livemode: false,
    pending_webhooks: 0,
    request: null,
    type: 'charge.succeeded',
    data: { object: chargeObject },
  } as Stripe.ChargeSucceededEvent;
}

function invoice(overrides: Partial<Stripe.Invoice> = {}): Stripe.Invoice {
  return {
    id: 'in_test',
    object: 'invoice',
    parent: null,
    metadata: {},
    ...overrides,
  } as Stripe.Invoice;
}

describe('charge.succeeded webhook', () => {
  let paymentIntentsRetrieve: jest.Mock;
  let client: { paymentIntents: { retrieve: jest.Mock } };

  beforeEach(() => {
    jest.clearAllMocks();
    paymentIntentsRetrieve = jest.fn();
    client = { paymentIntents: { retrieve: paymentIntentsRetrieve } };
    jest.mocked(getStripeClient).mockResolvedValue(client as unknown as Stripe);
    jest.mocked(getStripeChargeInvoice).mockResolvedValue(null);
    jest.mocked(enqueueCreditEvent).mockResolvedValue(undefined as never);
    jest.mocked(findUserByStripeCustomerId).mockResolvedValue(undefined);
    jest
      .spyOn(db, 'transaction')
      .mockImplementation(async (callback: any) => callback({} as never));
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('starts payment-intent and invoice lookups concurrently before either resolves', async () => {
    const pi = deferred<Stripe.PaymentIntent>();
    const invoiceLookup = deferred<Stripe.Invoice | null>();
    paymentIntentsRetrieve.mockReturnValue(pi.promise);
    jest.mocked(getStripeChargeInvoice).mockReturnValue(invoiceLookup.promise);

    const processing = processStripePaymentEventHook(chargeSucceededEvent(charge()));
    await new Promise(resolve => setImmediate(resolve));

    expect(paymentIntentsRetrieve).toHaveBeenCalledTimes(1);
    expect(getStripeChargeInvoice).toHaveBeenCalledTimes(1);
    // Neither read has resolved, so no credit/reporting work may have started.
    expect(findUserByStripeCustomerId).not.toHaveBeenCalled();
    expect(enqueueCreditEvent).not.toHaveBeenCalled();

    invoiceLookup.resolve(null);
    pi.resolve(paymentIntent());
    await processing;

    expect(enqueueCreditEvent).toHaveBeenCalledTimes(1);
  });

  test('does not retrieve an already-expanded PaymentIntent while still looking up the invoice', async () => {
    const expanded = paymentIntent();
    jest.mocked(getStripeChargeInvoice).mockResolvedValue(null);

    await processStripePaymentEventHook(chargeSucceededEvent(charge({ payment_intent: expanded })));

    expect(paymentIntentsRetrieve).not.toHaveBeenCalled();
    expect(getStripeChargeInvoice).toHaveBeenCalledTimes(1);
    expect(enqueueCreditEvent).toHaveBeenCalledTimes(1);
  });

  test('rejects a nullish payment_intent before acquiring the client or calling Stripe', async () => {
    await expect(
      processStripePaymentEventHook(chargeSucceededEvent(charge({ payment_intent: null })))
    ).rejects.toThrow();

    expect(getStripeClient).not.toHaveBeenCalled();
    expect(paymentIntentsRetrieve).not.toHaveBeenCalled();
    expect(getStripeChargeInvoice).not.toHaveBeenCalled();
    expect(enqueueCreditEvent).not.toHaveBeenCalled();
  });

  test.each([
    { kind: 'standalone charge', invoiceValue: null, reported: 1 },
    {
      kind: 'subscription invoice',
      invoiceValue: invoice({ parent: { subscription_details: {} } as Stripe.Invoice.Parent }),
      reported: 0,
    },
    {
      kind: 'auto top-up invoice',
      invoiceValue: invoice({ metadata: { type: 'auto-topup' } }),
      reported: 0,
    },
  ])('reports a $kind $reported time(s)', async ({ invoiceValue, reported }) => {
    jest.mocked(getStripeChargeInvoice).mockResolvedValue(invoiceValue);

    await processStripePaymentEventHook(
      chargeSucceededEvent(charge({ payment_intent: paymentIntent() }))
    );

    expect(enqueueCreditEvent).toHaveBeenCalledTimes(reported);
  });

  test('propagates a payment-intent lookup failure without running credit handling or reporting', async () => {
    paymentIntentsRetrieve.mockRejectedValue(new Error('payment intent unavailable'));
    jest.mocked(getStripeChargeInvoice).mockResolvedValue(null);

    await expect(processStripePaymentEventHook(chargeSucceededEvent(charge()))).rejects.toThrow(
      'payment intent unavailable'
    );

    expect(findUserByStripeCustomerId).not.toHaveBeenCalled();
    expect(enqueueCreditEvent).not.toHaveBeenCalled();
  });

  test('propagates an invoice lookup failure without running credit handling or reporting', async () => {
    paymentIntentsRetrieve.mockResolvedValue(paymentIntent());
    jest.mocked(getStripeChargeInvoice).mockRejectedValue(new Error('invoice lookup failed'));

    await expect(processStripePaymentEventHook(chargeSucceededEvent(charge()))).rejects.toThrow(
      'invoice lookup failed'
    );

    expect(findUserByStripeCustomerId).not.toHaveBeenCalled();
    expect(enqueueCreditEvent).not.toHaveBeenCalled();
  });
});
