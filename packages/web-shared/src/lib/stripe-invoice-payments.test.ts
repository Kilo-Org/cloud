import { describe, expect, jest, test } from '@jest/globals';
import type Stripe from 'stripe';

import { getStripeChargeInvoice, getStripeInvoiceChargeId } from './stripe-invoice-payments';

function paidPayment(payment: Record<string, unknown>) {
  return { status: 'paid', payment } as unknown as Stripe.InvoicePayment;
}

function makeInvoice(payments?: Partial<Stripe.ApiList<Stripe.InvoicePayment>>) {
  return {
    id: 'in_123',
    ...(payments ? { payments: { data: [], has_more: false, ...payments } } : {}),
  } as unknown as Stripe.Invoice;
}

function makeStripe(
  options: {
    paymentIntent?: Record<string, unknown>;
    invoicePayments?: Record<string, unknown>;
  } = {}
) {
  const list = jest.fn<(...args: unknown[]) => Promise<unknown>>(
    async () => options.invoicePayments
  );
  const retrieve = jest.fn<(...args: unknown[]) => Promise<unknown>>(
    async () => options.paymentIntent
  );
  const stripe = {
    invoicePayments: { list },
    paymentIntents: { retrieve },
  } as unknown as Stripe;
  return { stripe, list, retrieve };
}

describe('getStripeInvoiceChargeId', () => {
  test('expands payment_intent on invoicePayments.list and resolves in one round trip', async () => {
    const { stripe, list, retrieve } = makeStripe({
      invoicePayments: {
        data: [
          paidPayment({
            type: 'payment_intent',
            payment_intent: { id: 'pi_123', latest_charge: { id: 'ch_expanded' } },
          }),
        ],
        has_more: false,
      },
    });

    const chargeId = await getStripeInvoiceChargeId(stripe, makeInvoice());

    expect(chargeId).toBe('ch_expanded');
    expect(list).toHaveBeenCalledTimes(1);
    expect(list).toHaveBeenCalledWith({
      invoice: 'in_123',
      status: 'paid',
      limit: 2,
      expand: ['data.payment.payment_intent'],
    });
    expect(retrieve).not.toHaveBeenCalled();
  });

  test('falls back to paymentIntents.retrieve when payment_intent is an unexpanded string', async () => {
    const { stripe, list, retrieve } = makeStripe({
      invoicePayments: {
        data: [paidPayment({ type: 'payment_intent', payment_intent: 'pi_unexpanded' })],
        has_more: false,
      },
      paymentIntent: { id: 'pi_unexpanded', latest_charge: 'ch_retrieved' },
    });

    const chargeId = await getStripeInvoiceChargeId(stripe, makeInvoice());

    expect(chargeId).toBe('ch_retrieved');
    expect(list).toHaveBeenCalledTimes(1);
    expect(retrieve).toHaveBeenCalledWith('pi_unexpanded');
  });

  test('falls back to paymentIntents.retrieve for embedded unexpanded invoice.payments', async () => {
    const { stripe, list, retrieve } = makeStripe({
      paymentIntent: { id: 'pi_embedded', latest_charge: { id: 'ch_embedded' } },
    });
    const invoice = makeInvoice({
      data: [paidPayment({ type: 'payment_intent', payment_intent: 'pi_embedded' })],
      has_more: false,
    });

    const chargeId = await getStripeInvoiceChargeId(stripe, invoice);

    expect(chargeId).toBe('ch_embedded');
    expect(list).not.toHaveBeenCalled();
    expect(retrieve).toHaveBeenCalledWith('pi_embedded');
  });

  test('resolves direct charge payments without retrieving a payment intent', async () => {
    const { stripe, list, retrieve } = makeStripe();
    const invoice = makeInvoice({
      data: [paidPayment({ type: 'charge', charge: 'ch_direct' })],
      has_more: false,
    });

    const chargeId = await getStripeInvoiceChargeId(stripe, invoice);

    expect(chargeId).toBe('ch_direct');
    expect(list).not.toHaveBeenCalled();
    expect(retrieve).not.toHaveBeenCalled();
  });

  test('returns null when payments are paginated or multiple are paid', async () => {
    const { stripe } = makeStripe({
      invoicePayments: {
        data: [paidPayment({ type: 'charge', charge: 'ch_1' })],
        has_more: true,
      },
    });
    expect(await getStripeInvoiceChargeId(stripe, makeInvoice())).toBeNull();

    const { stripe: multiStripe } = makeStripe({
      invoicePayments: {
        data: [
          paidPayment({ type: 'charge', charge: 'ch_1' }),
          paidPayment({ type: 'charge', charge: 'ch_2' }),
        ],
        has_more: false,
      },
    });
    expect(await getStripeInvoiceChargeId(multiStripe, makeInvoice())).toBeNull();
  });

  test('returns null for absent or unpaid payments', async () => {
    const { stripe } = makeStripe({
      invoicePayments: { data: [], has_more: false },
    });
    expect(await getStripeInvoiceChargeId(stripe, makeInvoice())).toBeNull();

    const { stripe: unpaidStripe } = makeStripe({
      invoicePayments: {
        data: [{ status: 'open', payment: { type: 'charge', charge: 'ch_unpaid' } }],
        has_more: false,
      },
    });
    expect(await getStripeInvoiceChargeId(unpaidStripe, makeInvoice())).toBeNull();
  });

  test('returns null when latest_charge is absent', async () => {
    const { stripe } = makeStripe({
      invoicePayments: {
        data: [
          paidPayment({
            type: 'payment_intent',
            payment_intent: { id: 'pi_123', latest_charge: null },
          }),
        ],
        has_more: false,
      },
    });

    expect(await getStripeInvoiceChargeId(stripe, makeInvoice())).toBeNull();
  });

  test.each([
    { label: 'empty', data: [] },
    {
      label: 'unpaid-only',
      data: [{ status: 'open', payment: { type: 'charge', charge: 'ch_open' } }],
    },
    {
      label: 'unsettled',
      data: [
        paidPayment({
          type: 'payment_intent',
          payment_intent: { id: 'pi_123', latest_charge: null },
        }),
      ],
    },
  ])('falls back to invoicePayments.list when an embedded snapshot is $label', async ({ data }) => {
    const { stripe, list } = makeStripe({
      invoicePayments: {
        data: [paidPayment({ type: 'charge', charge: 'ch_listed' })],
        has_more: false,
      },
    });
    const invoice = makeInvoice({ data: data as Stripe.InvoicePayment[], has_more: false });

    const chargeId = await getStripeInvoiceChargeId(stripe, invoice);

    expect(chargeId).toBe('ch_listed');
    expect(list).toHaveBeenCalledTimes(1);
  });

  test('returns null without falling back when the embedded snapshot has multiple paid payments', async () => {
    const { stripe, list } = makeStripe({
      invoicePayments: {
        data: [paidPayment({ type: 'charge', charge: 'ch_listed' })],
        has_more: false,
      },
    });
    const invoice = makeInvoice({
      data: [
        paidPayment({ type: 'charge', charge: 'ch_1' }),
        paidPayment({ type: 'charge', charge: 'ch_2' }),
      ],
      has_more: false,
    });

    expect(await getStripeInvoiceChargeId(stripe, invoice)).toBeNull();
    expect(list).not.toHaveBeenCalled();
  });

  test('returns null from a listed page with multiple paid payments or no settled charge', async () => {
    const { stripe: multiStripe } = makeStripe({
      invoicePayments: {
        data: [
          paidPayment({ type: 'charge', charge: 'ch_1' }),
          paidPayment({ type: 'charge', charge: 'ch_2' }),
        ],
        has_more: false,
      },
    });
    expect(await getStripeInvoiceChargeId(multiStripe, makeInvoice())).toBeNull();

    const { stripe: paginatedStripe } = makeStripe({
      invoicePayments: {
        data: [paidPayment({ type: 'charge', charge: 'ch_1' })],
        has_more: true,
      },
    });
    expect(await getStripeInvoiceChargeId(paginatedStripe, makeInvoice())).toBeNull();

    const { stripe: unsettledStripe } = makeStripe({
      invoicePayments: {
        data: [
          paidPayment({
            type: 'payment_intent',
            payment_intent: { id: 'pi_123', latest_charge: null },
          }),
        ],
        has_more: false,
      },
    });
    expect(await getStripeInvoiceChargeId(unsettledStripe, makeInvoice())).toBeNull();
  });
});

describe('getStripeChargeInvoice', () => {
  test('returns the single invoice paid by a payment intent', async () => {
    const invoice = { id: 'in_paid' } as unknown as Stripe.Invoice;
    const list = jest.fn<(...args: unknown[]) => Promise<unknown>>(async () => ({
      data: [{ invoice }],
      has_more: false,
    }));
    const stripe = { invoicePayments: { list } } as unknown as Pick<Stripe, 'invoicePayments'>;

    const result = await getStripeChargeInvoice(stripe, {
      payment_intent: 'pi_123',
    } as unknown as Pick<Stripe.Charge, 'payment_intent'>);

    expect(result).toBe(invoice);
    expect(list).toHaveBeenCalledWith({
      payment: { type: 'payment_intent', payment_intent: 'pi_123' },
      expand: ['data.invoice'],
      limit: 2,
    });
  });

  test('throws when a payment intent pays multiple invoices', async () => {
    const list = jest.fn(async () => ({
      data: [{ invoice: { id: 'in_1' } }, { invoice: { id: 'in_2' } }],
      has_more: false,
    }));
    const stripe = { invoicePayments: { list } } as unknown as Pick<Stripe, 'invoicePayments'>;

    await expect(
      getStripeChargeInvoice(stripe, {
        payment_intent: 'pi_123',
      } as unknown as Pick<Stripe.Charge, 'payment_intent'>)
    ).rejects.toThrow('PaymentIntent pi_123 pays multiple invoices');
  });

  test('returns null when the charge has no payment intent', async () => {
    const list = jest.fn();
    const stripe = { invoicePayments: { list } } as unknown as Pick<Stripe, 'invoicePayments'>;

    const result = await getStripeChargeInvoice(stripe, {
      payment_intent: null,
    } as unknown as Pick<Stripe.Charge, 'payment_intent'>);

    expect(result).toBeNull();
    expect(list).not.toHaveBeenCalled();
  });
});
