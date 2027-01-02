// @jest-needs-db
import Stripe from 'stripe';
import { randomUUID } from 'crypto';

// Mock stripe-client before importing handleUpdateSeatCount
jest.mock('@kilocode/web-shared/lib/stripe-client', () => {
  const client = {
    subscriptions: {
      retrieve: jest.fn(),
      update: jest.fn(),
    },
    invoices: {
      retrieve: jest.fn(),
      list: jest.fn(),
      pay: jest.fn(),
    },
    subscriptionSchedules: {
      retrieve: jest.fn(),
      release: jest.fn(),
    },
  };
  return { client, getStripeClient: async () => client };
});

jest.mock('@/lib/kilo-pass-org/stripe-adapter', () => ({
  handleOrganizationKiloPassInvoicePaid: jest.fn().mockResolvedValue(true),
  handleOrganizationKiloPassPaymentAdverseForInvoice: jest.fn(),
  handleOrganizationKiloPassSubscriptionEvent: jest.fn(),
  resolveOrganizationKiloPassSubscriptionItem: jest.fn(({ subscription }) =>
    subscription?.items?.data?.find((item: Stripe.SubscriptionItem) => item.id === 'si_kilo_pass')
  ),
  prepareOrganizationKiloPassSeatCapacityFee: jest.fn(async ({ prorationDate }) => ({
    prorationDate,
    organizationPassItemId: 'si_kilo_pass',
    shouldAttach: false,
    assessmentKey: null,
    assessment: null,
    feeInvoiceItem: null,
    expectedFeeMinor: 0,
    commercialMetadata: null,
  })),
  attachPreparedOrganizationKiloPassServiceFee: jest.fn().mockResolvedValue(null),
  stagePreparedOrganizationKiloPassServiceFeeItem: jest.fn().mockResolvedValue(null),
  discardStagedOrganizationKiloPassServiceFeeItem: jest.fn().mockResolvedValue(undefined),
}));

// Mock organization-seats to avoid DB calls
jest.mock('@/lib/organizations/organization-seats', () => ({
  handleSubscriptionEvent: jest.fn().mockResolvedValue(undefined),
}));

import {
  handleCancelSubscription,
  handleStopCancellation,
  handleUpdateSeatCount,
  KNOWN_SEAT_PRICE_IDS,
} from './stripe';
import { STRIPE_TEAMS_SUBSCRIPTION_PRODUCT_ID } from '@kilocode/web-shared/lib/config.server';
import { handleOrganizationKiloPassInvoicePaid } from '@/lib/kilo-pass-org/stripe-adapter';

const { client } = jest.requireMock<{ client: Stripe }>('@kilocode/web-shared/lib/stripe-client');

// Get references to the mocked functions after import
const mockSubscriptionsRetrieve = client.subscriptions.retrieve as jest.Mock;
const mockSubscriptionsUpdate = client.subscriptions.update as jest.Mock;
const mockInvoicesList = client.invoices.list as jest.Mock;
const mockInvoicesPay = client.invoices.pay as jest.Mock;
const mockSubscriptionSchedulesRetrieve = client.subscriptionSchedules.retrieve as jest.Mock;
const mockSubscriptionSchedulesRelease = client.subscriptionSchedules.release as jest.Mock;
const mockHandleOrganizationKiloPassInvoicePaid =
  handleOrganizationKiloPassInvoicePaid as jest.Mock;
const mockHandleSubscriptionEvent = jest.requireMock<{
  handleSubscriptionEvent: jest.Mock;
}>('@/lib/organizations/organization-seats').handleSubscriptionEvent;

describe('handleUpdateSeatCount with 3DS', () => {
  const mockSubscriptionId = 'sub_test_123';
  const mockItemId = 'si_test_456';

  beforeEach(() => {
    jest.clearAllMocks();
    KNOWN_SEAT_PRICE_IDS.add('price_test_seat');
    mockInvoicesList.mockResolvedValue({
      object: 'list',
      data: [],
      has_more: false,
      url: '/v1/invoices',
    });
  });

  afterEach(() => {
    KNOWN_SEAT_PRICE_IDS.delete('price_test_seat');
  });

  it('uses a prefetched subscription without re-fetching it or its attached schedule', async () => {
    const beforeUpdate = Math.floor(Date.now() / 1000);
    const afterUpdate = beforeUpdate + 30;
    let nowSeconds = beforeUpdate;
    const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => nowSeconds * 1000);
    const prefetchedSubscription = {
      id: mockSubscriptionId,
      status: 'active',
      schedule: { id: 'sub_sched_test', status: 'active', metadata: {} },
      items: {
        data: [{ id: mockItemId, quantity: 5, price: { id: 'price_test_seat' } }],
      },
      latest_invoice: 'inv_test_789',
    };

    mockSubscriptionsUpdate.mockImplementation(async () => {
      nowSeconds = afterUpdate;
      return {
        ...prefetchedSubscription,
        items: { data: [{ id: mockItemId, quantity: 10, price: { id: 'price_test_seat' } }] },
        latest_invoice: {
          id: 'inv_test_789',
          status: 'paid',
          amount_paid: 1000,
          parent: { subscription_details: { subscription: mockSubscriptionId } },
          lines: { data: [] },
        },
      };
    });

    let result;
    try {
      result = await handleUpdateSeatCount(
        mockSubscriptionId,
        10,
        5,
        {},
        undefined,
        prefetchedSubscription as Stripe.Subscription
      );
    } finally {
      nowSpy.mockRestore();
    }

    expect(result).toEqual({
      success: true,
      message: 'Subscription updated to 10 seats successfully.',
    });
    expect(mockSubscriptionsRetrieve).not.toHaveBeenCalled();
    expect(mockSubscriptionSchedulesRetrieve).not.toHaveBeenCalled();
    const eventCreated = mockHandleSubscriptionEvent.mock.calls[0]?.[3];
    expect(eventCreated).toBe(beforeUpdate);
  });

  it('returns success when seat update completes without 3DS', async () => {
    const mockSubscription = {
      id: mockSubscriptionId,
      status: 'active',
      items: {
        data: [{ id: mockItemId, quantity: 5, price: { id: 'price_test_seat' } }],
      },
      latest_invoice: 'inv_test_789',
    };

    mockSubscriptionsRetrieve.mockResolvedValue(mockSubscription);
    mockSubscriptionsUpdate.mockResolvedValue({
      ...mockSubscription,
      items: { data: [{ id: mockItemId, quantity: 10, price: { id: 'price_test_seat' } }] },
      latest_invoice: {
        id: 'inv_test_789',
        status: 'paid',
        amount_paid: 1000,
        parent: { subscription_details: { subscription: mockSubscriptionId } },
        lines: { data: [] },
      },
    });

    const result = await handleUpdateSeatCount(mockSubscriptionId, 10, 5);

    expect(result).toEqual({
      success: true,
      message: 'Subscription updated to 10 seats successfully.',
    });
    expect(result.requiresAction).toBeUndefined();
    expect(result.paymentIntentClientSecret).toBeUndefined();
  });

  it('returns requiresAction when 3DS authentication is needed', async () => {
    const mockSubscription = {
      id: mockSubscriptionId,
      status: 'active',
      items: {
        data: [{ id: mockItemId, quantity: 5, price: { id: 'price_test_seat' } }],
      },
      latest_invoice: 'inv_test_789',
    };

    const mockPaymentIntentClientSecret = `pi_${randomUUID()}_secret_test`;

    // First call: initial retrieve before update
    // Second call: re-retrieve after 3DS error with expanded invoice
    mockSubscriptionsRetrieve.mockResolvedValueOnce(mockSubscription).mockResolvedValueOnce({
      ...mockSubscription,
      latest_invoice: {
        id: 'inv_test_789',
        payment_intent: {
          id: `pi_${randomUUID()}`,
          status: 'requires_action',
          client_secret: mockPaymentIntentClientSecret,
        },
      },
    });

    // Simulate Stripe throwing a card error requiring 3DS
    // Use Object.assign to set the code property which is checked in the handler
    const stripeError = Object.assign(
      new Stripe.errors.StripeCardError({
        type: 'card_error',
        message: 'Payment requires additional authentication',
      }),
      { code: 'subscription_payment_intent_requires_action' }
    );

    mockSubscriptionsUpdate.mockRejectedValue(stripeError);

    const result = await handleUpdateSeatCount(mockSubscriptionId, 10, 5);

    expect(result).toEqual({
      success: false,
      message:
        'Payment requires additional authentication. Please complete the verification process.',
      requiresAction: true,
      paymentIntentClientSecret: mockPaymentIntentClientSecret,
    });
  });

  it('throws other Stripe errors', async () => {
    const mockSubscription = {
      id: mockSubscriptionId,
      status: 'active',
      items: {
        data: [{ id: mockItemId, quantity: 5, price: { id: 'price_test_seat' } }],
      },
      latest_invoice: 'inv_test_789',
    };

    mockSubscriptionsRetrieve.mockResolvedValue(mockSubscription);

    // Simulate a different Stripe error (not 3DS related)
    const stripeError = Object.assign(
      new Stripe.errors.StripeCardError({
        type: 'card_error',
        message: 'Your card was declined',
      }),
      { code: 'card_declined' }
    );

    mockSubscriptionsUpdate.mockRejectedValue(stripeError);

    await expect(handleUpdateSeatCount(mockSubscriptionId, 10, 5)).rejects.toThrow(
      'Your card was declined'
    );
  });

  it('does not invoke proration behavior for seat decreases', async () => {
    const mockSubscription = {
      id: mockSubscriptionId,
      items: {
        data: [{ id: mockItemId, quantity: 10, price: { id: 'price_test_seat' } }],
      },
      latest_invoice: 'inv_test_789',
    };

    mockSubscriptionsRetrieve.mockResolvedValue(mockSubscription);
    mockSubscriptionsUpdate.mockResolvedValue({
      ...mockSubscription,
      items: { data: [{ id: mockItemId, quantity: 5, price: { id: 'price_test_seat' } }] },
    });

    const result = await handleUpdateSeatCount(mockSubscriptionId, 5, 10);

    // Verify the update was called with proration_behavior: 'none' for decreases
    expect(mockSubscriptionsUpdate).toHaveBeenCalledWith(
      mockSubscriptionId,
      expect.objectContaining({
        proration_behavior: 'none',
        payment_behavior: undefined,
      }),
      expect.any(Object)
    );

    expect(result.success).toBe(true);
  });

  it('invokes proration behavior for seat increases', async () => {
    const mockSubscription = {
      id: mockSubscriptionId,
      status: 'active',
      items: {
        data: [{ id: mockItemId, quantity: 5, price: { id: 'price_test_seat' } }],
      },
      latest_invoice: 'inv_test_789',
    };

    mockSubscriptionsRetrieve.mockResolvedValue(mockSubscription);
    mockSubscriptionsUpdate.mockResolvedValue({
      ...mockSubscription,
      items: { data: [{ id: mockItemId, quantity: 10, price: { id: 'price_test_seat' } }] },
      latest_invoice: {
        id: 'inv_test_789',
        status: 'paid',
        amount_paid: 1000,
        parent: { subscription_details: { subscription: mockSubscriptionId } },
        lines: { data: [] },
      },
    });

    await handleUpdateSeatCount(mockSubscriptionId, 10, 5);

    // Verify the update was called with proration_behavior: 'always_invoice'
    // and payment_behavior: 'pending_if_incomplete' for increases
    expect(mockSubscriptionsUpdate).toHaveBeenCalledWith(
      mockSubscriptionId,
      expect.objectContaining({
        proration_behavior: 'always_invoice',
        payment_behavior: 'pending_if_incomplete',
      }),
      expect.any(Object)
    );
  });

  it('eagerly reconciles a paid organization Kilo Pass seat increase', async () => {
    const paidInvoice = {
      id: 'inv_paid_increase',
      status: 'paid',
      amount_paid: 2900,
      parent: { subscription_details: { subscription: mockSubscriptionId } },
      lines: { data: [] },
    };
    const mockSubscription = {
      id: mockSubscriptionId,
      status: 'active',
      metadata: { type: 'kilo-pass-org' },
      items: {
        data: [
          { id: mockItemId, quantity: 6, price: { id: 'price_test_seat' } },
          { id: 'si_kilo_pass', quantity: 6, price: { id: 'price_kilo_pass' } },
        ],
      },
      latest_invoice: 'inv_previous',
    };

    mockSubscriptionsRetrieve.mockResolvedValue(mockSubscription);
    mockSubscriptionsUpdate.mockResolvedValue({
      ...mockSubscription,
      items: {
        data: [
          { id: mockItemId, quantity: 10, price: { id: 'price_test_seat' } },
          { id: 'si_kilo_pass', quantity: 10, price: { id: 'price_kilo_pass' } },
        ],
      },
      latest_invoice: { id: paidInvoice.id, status: 'open' },
    });
    mockInvoicesPay.mockResolvedValue(paidInvoice);

    await expect(handleUpdateSeatCount(mockSubscriptionId, 10, 6)).resolves.toEqual(
      expect.objectContaining({ success: true })
    );

    expect(mockHandleOrganizationKiloPassInvoicePaid).toHaveBeenCalledWith(
      expect.objectContaining({
        invoice: paidInvoice,
        paidSeatCount: 10,
        serviceFee: expect.any(Object),
      })
    );
  });

  it('does not eagerly reconcile an organization Kilo Pass seat decrease', async () => {
    const mockSubscription = {
      id: mockSubscriptionId,
      status: 'active',
      metadata: { type: 'kilo-pass-org' },
      items: {
        data: [
          { id: mockItemId, quantity: 10, price: { id: 'price_test_seat' } },
          { id: 'si_kilo_pass', quantity: 10, price: { id: 'price_kilo_pass' } },
        ],
      },
      latest_invoice: 'inv_previous',
    };
    mockSubscriptionsRetrieve.mockResolvedValue(mockSubscription);
    mockSubscriptionsUpdate.mockResolvedValue({
      ...mockSubscription,
      latest_invoice: { id: 'inv_previous', status: 'paid' },
    });

    await expect(handleUpdateSeatCount(mockSubscriptionId, 6, 10)).resolves.toEqual(
      expect.objectContaining({ success: true })
    );

    expect(mockHandleOrganizationKiloPassInvoicePaid).not.toHaveBeenCalled();
  });

  it('ignores non-seat add-ons when preserving free seat items', async () => {
    const mockSubscription = {
      id: mockSubscriptionId,
      status: 'active',
      items: {
        data: [
          {
            id: mockItemId,
            quantity: 5,
            price: { id: 'price_test_seat', product: STRIPE_TEAMS_SUBSCRIPTION_PRODUCT_ID },
          },
          {
            id: 'si_free_seats',
            quantity: 2,
            price: {
              id: 'price_free_seats',
              product: STRIPE_TEAMS_SUBSCRIPTION_PRODUCT_ID,
            },
          },
          {
            id: 'si_kilo_pass',
            quantity: 27,
            price: { id: 'price_kilo_pass', product: 'prod_kilo_pass_not_seats' },
          },
        ],
      },
      latest_invoice: 'inv_test_789',
    };

    mockSubscriptionsRetrieve.mockResolvedValue(mockSubscription);
    mockSubscriptionsUpdate.mockResolvedValue({
      ...mockSubscription,
      items: { data: [{ id: mockItemId, quantity: 6, price: { id: 'price_test_seat' } }] },
      latest_invoice: {
        id: 'inv_test_789',
        status: 'paid',
        amount_paid: 1000,
        parent: { subscription_details: { subscription: mockSubscriptionId } },
        lines: { data: [] },
      },
    });

    await handleUpdateSeatCount(mockSubscriptionId, 8, 7);

    expect(mockSubscriptionsUpdate).toHaveBeenCalledWith(
      mockSubscriptionId,
      expect.objectContaining({
        items: [{ id: mockItemId, quantity: 6 }],
      }),
      expect.any(Object)
    );
  });

  it('rejects seat increases when the subscription is not active', async () => {
    mockSubscriptionsRetrieve.mockResolvedValue({
      id: mockSubscriptionId,
      status: 'past_due',
      items: { data: [{ id: mockItemId, quantity: 5, price: { id: 'price_test_seat' } }] },
    });

    await expect(handleUpdateSeatCount(mockSubscriptionId, 10, 5)).rejects.toThrow(/not active/);
    expect(mockSubscriptionsUpdate).not.toHaveBeenCalled();
    expect(mockHandleSubscriptionEvent).not.toHaveBeenCalled();
  });

  it('rejects seat increases when the subscription has a pending update', async () => {
    mockSubscriptionsRetrieve.mockResolvedValue({
      id: mockSubscriptionId,
      status: 'active',
      pending_update: { expires_at: 1_800_000_000, subscription_items: [] },
      items: { data: [{ id: mockItemId, quantity: 5, price: { id: 'price_test_seat' } }] },
    });

    await expect(handleUpdateSeatCount(mockSubscriptionId, 10, 5)).rejects.toThrow(
      /pending update/
    );
    expect(mockSubscriptionsUpdate).not.toHaveBeenCalled();
    expect(mockHandleSubscriptionEvent).not.toHaveBeenCalled();
  });

  it('rejects seat increases when the subscription has an open unpaid invoice', async () => {
    mockSubscriptionsRetrieve.mockResolvedValue({
      id: mockSubscriptionId,
      status: 'active',
      items: { data: [{ id: mockItemId, quantity: 5, price: { id: 'price_test_seat' } }] },
    });
    mockInvoicesList.mockResolvedValue({
      object: 'list',
      data: [{ id: 'inv_open', status: 'open', amount_due: 500, amount_paid: 0 }],
      has_more: false,
      url: '/v1/invoices',
    });

    await expect(handleUpdateSeatCount(mockSubscriptionId, 10, 5)).rejects.toThrow(
      /open unpaid invoice/
    );
    expect(mockInvoicesList).toHaveBeenCalledWith({
      subscription: mockSubscriptionId,
      status: 'open',
      limit: 1,
    });
    expect(mockSubscriptionsUpdate).not.toHaveBeenCalled();
    expect(mockHandleSubscriptionEvent).not.toHaveBeenCalled();
  });

  it('does not sync seats when the proration invoice remains unpaid', async () => {
    const mockSubscription = {
      id: mockSubscriptionId,
      status: 'active',
      items: { data: [{ id: mockItemId, quantity: 5, price: { id: 'price_test_seat' } }] },
      latest_invoice: 'inv_test_789',
    };
    mockSubscriptionsRetrieve.mockResolvedValue(mockSubscription);
    mockSubscriptionsUpdate.mockResolvedValue({
      ...mockSubscription,
      items: { data: [{ id: mockItemId, quantity: 10, price: { id: 'price_test_seat' } }] },
      latest_invoice: { id: 'inv_open', status: 'open', amount_paid: 0 },
    });
    mockInvoicesPay.mockResolvedValue({
      id: 'inv_open',
      status: 'open',
      amount_paid: 0,
      payment_intent: null,
    });

    await expect(handleUpdateSeatCount(mockSubscriptionId, 10, 5)).rejects.toThrow(
      /payment was not completed/
    );
    expect(mockHandleSubscriptionEvent).not.toHaveBeenCalled();
  });

  it('does not sync seats when a paid invoice still leaves a pending update', async () => {
    const mockSubscription = {
      id: mockSubscriptionId,
      status: 'active',
      items: { data: [{ id: mockItemId, quantity: 5, price: { id: 'price_test_seat' } }] },
      latest_invoice: 'inv_test_789',
    };
    mockSubscriptionsRetrieve.mockResolvedValueOnce(mockSubscription).mockResolvedValueOnce({
      ...mockSubscription,
      pending_update: { expires_at: 1_800_000_000, subscription_items: [] },
    });
    mockSubscriptionsUpdate.mockResolvedValue({
      ...mockSubscription,
      pending_update: { expires_at: 1_800_000_000, subscription_items: [] },
      latest_invoice: { id: 'inv_paid', status: 'paid', amount_paid: 1000 },
    });

    await expect(handleUpdateSeatCount(mockSubscriptionId, 10, 5)).rejects.toThrow(
      /still pending payment/
    );
    expect(mockHandleSubscriptionEvent).not.toHaveBeenCalled();
  });

  it('re-fetches the subscription after a pending update settles via invoice payment', async () => {
    const beforeUpdate = Math.floor(Date.now() / 1000);
    const afterPayment = beforeUpdate + 30;
    const afterRetrieve = afterPayment + 30;
    let nowSeconds = beforeUpdate;
    const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => nowSeconds * 1000);
    const mockSubscription = {
      id: mockSubscriptionId,
      status: 'active',
      items: { data: [{ id: mockItemId, quantity: 5, price: { id: 'price_test_seat' } }] },
      latest_invoice: 'inv_test_789',
    };
    const settledSubscription = {
      ...mockSubscription,
      items: { data: [{ id: mockItemId, quantity: 10, price: { id: 'price_test_seat' } }] },
      latest_invoice: { id: 'inv_paid', status: 'paid', amount_paid: 1000 },
    };
    mockSubscriptionsRetrieve
      .mockImplementationOnce(async () => mockSubscription)
      .mockImplementationOnce(async () => {
        nowSeconds = afterRetrieve;
        return settledSubscription;
      });
    mockSubscriptionsUpdate.mockResolvedValue({
      ...mockSubscription,
      pending_update: { expires_at: 1_800_000_000, subscription_items: [] },
      latest_invoice: { id: 'inv_paid', status: 'open', amount_paid: 0 },
    });
    mockInvoicesPay.mockImplementation(async () => {
      nowSeconds = afterPayment;
      return {
        id: 'inv_paid',
        status: 'paid',
        amount_paid: 1000,
        payment_intent: null,
      };
    });

    try {
      await expect(handleUpdateSeatCount(mockSubscriptionId, 10, 5)).resolves.toMatchObject({
        success: true,
      });
    } finally {
      nowSpy.mockRestore();
    }
    expect(mockSubscriptionsRetrieve).toHaveBeenCalledTimes(2);
    expect(mockSubscriptionsRetrieve).toHaveBeenLastCalledWith(mockSubscriptionId, {
      expand: ['latest_invoice.lines'],
    });
    expect(mockHandleSubscriptionEvent).toHaveBeenCalledWith(
      settledSubscription,
      expect.any(String),
      false,
      afterPayment
    );
  });

  it('captures the cancellation-stop snapshot time before calling Stripe', async () => {
    const beforeUpdate = Math.floor(Date.now() / 1000);
    const afterUpdate = beforeUpdate + 30;
    let nowSeconds = beforeUpdate;
    const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => nowSeconds * 1000);
    const updatedSubscription = { id: mockSubscriptionId, status: 'active' } as Stripe.Subscription;
    mockSubscriptionsUpdate.mockImplementation(async () => {
      nowSeconds = afterUpdate;
      return updatedSubscription;
    });

    try {
      await handleStopCancellation(mockSubscriptionId);
    } finally {
      nowSpy.mockRestore();
    }

    expect(mockHandleSubscriptionEvent).toHaveBeenCalledWith(
      updatedSubscription,
      expect.any(String),
      false,
      beforeUpdate
    );
  });

  it('captures the cancel snapshot time before calling Stripe and post-update work', async () => {
    const beforeUpdate = Math.floor(Date.now() / 1000);
    const afterUpdate = beforeUpdate + 30;
    const afterRelease = afterUpdate + 30;
    let nowSeconds = beforeUpdate;
    const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => nowSeconds * 1000);
    const canceledSubscription = {
      id: mockSubscriptionId,
      status: 'active',
      schedule: { id: 'sub_sched_cancel', status: 'active' },
    } as unknown as Stripe.Subscription;
    mockSubscriptionsUpdate.mockImplementation(async () => {
      nowSeconds = afterUpdate;
      return canceledSubscription;
    });
    mockSubscriptionSchedulesRelease.mockImplementation(async () => {
      nowSeconds = afterRelease;
      return { id: 'sub_sched_cancel', status: 'released' };
    });

    try {
      await handleCancelSubscription(mockSubscriptionId);
    } finally {
      nowSpy.mockRestore();
    }

    expect(mockSubscriptionSchedulesRelease).toHaveBeenCalledWith('sub_sched_cancel');
    expect(mockHandleSubscriptionEvent).toHaveBeenCalledWith(
      canceledSubscription,
      expect.any(String),
      false,
      beforeUpdate
    );
  });

  it('does not eagerly reconcile Kilo Pass for a $0 proration invoice', async () => {
    const mockSubscription = {
      id: mockSubscriptionId,
      status: 'active',
      metadata: { type: 'kilo-pass-org' },
      items: {
        data: [
          { id: mockItemId, quantity: 6, price: { id: 'price_test_seat' } },
          { id: 'si_kilo_pass', quantity: 6, price: { id: 'price_kilo_pass' } },
        ],
      },
      latest_invoice: 'inv_previous',
    };
    mockSubscriptionsRetrieve.mockResolvedValue(mockSubscription);
    mockSubscriptionsUpdate.mockResolvedValue({
      ...mockSubscription,
      items: {
        data: [
          { id: mockItemId, quantity: 10, price: { id: 'price_test_seat' } },
          { id: 'si_kilo_pass', quantity: 10, price: { id: 'price_kilo_pass' } },
        ],
      },
      latest_invoice: {
        id: 'inv_zero_proration',
        status: 'paid',
        amount_paid: 0,
        parent: { subscription_details: { subscription: mockSubscriptionId } },
        lines: { data: [] },
      },
    });

    await expect(handleUpdateSeatCount(mockSubscriptionId, 10, 6)).resolves.toMatchObject({
      success: true,
    });
    expect(mockHandleOrganizationKiloPassInvoicePaid).not.toHaveBeenCalled();
  });

  it('throws when subscription has no items', async () => {
    const mockSubscription = {
      id: mockSubscriptionId,
      items: {
        data: [],
      },
    };

    mockSubscriptionsRetrieve.mockResolvedValue(mockSubscription);

    await expect(handleUpdateSeatCount(mockSubscriptionId, 10, 5)).rejects.toThrow(
      `No recognized paid seat item found in subscription ${mockSubscriptionId}`
    );
  });
});
