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
      pay: jest.fn(),
    },
  };
  return { client, getStripeClient: async () => client };
});

jest.mock('@/lib/kilo-pass-org/stripe-adapter', () => ({
  handleOrganizationKiloPassInvoicePaid: jest.fn().mockResolvedValue(true),
  handleOrganizationKiloPassPaymentAdverseForInvoice: jest.fn(),
  handleOrganizationKiloPassSubscriptionEvent: jest.fn(),
  stagePreparedOrganizationKiloPassServiceFeeItem: jest.fn().mockResolvedValue(null),
  discardStagedOrganizationKiloPassServiceFeeItem: jest.fn().mockResolvedValue(undefined),
}));

// Mock organization-seats to avoid DB calls
jest.mock('@/lib/organizations/organization-seats', () => ({
  handleSubscriptionEvent: jest.fn().mockResolvedValue(undefined),
}));

import { handleUpdateSeatCount, KNOWN_SEAT_PRICE_IDS } from './stripe';
import { STRIPE_TEAMS_SUBSCRIPTION_PRODUCT_ID } from '@kilocode/web-shared/lib/config.server';
import { handleOrganizationKiloPassInvoicePaid } from '@/lib/kilo-pass-org/stripe-adapter';

const { client } = jest.requireMock<{ client: Stripe }>('@kilocode/web-shared/lib/stripe-client');

// Get references to the mocked functions after import
const mockSubscriptionsRetrieve = client.subscriptions.retrieve as jest.Mock;
const mockSubscriptionsUpdate = client.subscriptions.update as jest.Mock;
const mockInvoicesPay = client.invoices.pay as jest.Mock;
const mockHandleOrganizationKiloPassInvoicePaid =
  handleOrganizationKiloPassInvoicePaid as jest.Mock;

describe('handleUpdateSeatCount with 3DS', () => {
  const mockSubscriptionId = 'sub_test_123';
  const mockItemId = 'si_test_456';

  beforeEach(() => {
    jest.clearAllMocks();
    KNOWN_SEAT_PRICE_IDS.add('price_test_seat');
  });

  afterEach(() => {
    KNOWN_SEAT_PRICE_IDS.delete('price_test_seat');
  });

  it('returns success when seat update completes without 3DS', async () => {
    const mockSubscription = {
      id: mockSubscriptionId,
      items: {
        data: [{ id: mockItemId, quantity: 5, price: { id: 'price_test_seat' } }],
      },
      latest_invoice: 'inv_test_789',
    };

    mockSubscriptionsRetrieve.mockResolvedValue(mockSubscription);
    mockSubscriptionsUpdate.mockResolvedValue({
      ...mockSubscription,
      items: { data: [{ id: mockItemId, quantity: 10, price: { id: 'price_test_seat' } }] },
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
      items: {
        data: [{ id: mockItemId, quantity: 5, price: { id: 'price_test_seat' } }],
      },
      latest_invoice: 'inv_test_789',
    };

    mockSubscriptionsRetrieve.mockResolvedValue(mockSubscription);
    mockSubscriptionsUpdate.mockResolvedValue({
      ...mockSubscription,
      items: { data: [{ id: mockItemId, quantity: 10, price: { id: 'price_test_seat' } }] },
    });

    await handleUpdateSeatCount(mockSubscriptionId, 10, 5);

    // Verify the update was called with proration_behavior: 'always_invoice'
    // and payment_behavior: 'allow_incomplete' for increases
    expect(mockSubscriptionsUpdate).toHaveBeenCalledWith(
      mockSubscriptionId,
      expect.objectContaining({
        proration_behavior: 'always_invoice',
        payment_behavior: 'allow_incomplete',
      }),
      expect.any(Object)
    );
  });

  it('eagerly reconciles a paid organization Kilo Pass seat increase', async () => {
    const paidInvoice = {
      id: 'inv_paid_increase',
      status: 'paid',
      parent: { subscription_details: { subscription: mockSubscriptionId } },
      lines: { data: [] },
    };
    const mockSubscription = {
      id: mockSubscriptionId,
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
