import { beforeEach, describe, expect, test } from '@jest/globals';
import type Stripe from 'stripe';
import { SEAT_PRICE_IDS } from '@kilocode/web-shared/lib/organizations/stripe-seat-line-items';
import { SEAT_SUBSCRIPTION_METADATA_TYPES } from '@kilocode/web-shared/lib/organizations/paid-seat-coverage';
import { getStripeClient } from '@kilocode/web-shared/lib/stripe-client';
import { getStripeChargeInvoice } from '@kilocode/web-shared/lib/stripe-invoice-payments';

jest.mock('@/lib/organizations/paid-seat-coverage', () => ({
  handlePaidSeatCoverageInvoiceEvent: jest.fn(async () => undefined),
  handlePaidSeatCoverageChargeRefundEvent: jest.fn(async () => undefined),
  handlePaidSeatCoverageCreditNoteEvent: jest.fn(async () => undefined),
  handlePaidSeatCoverageDisputeByIdEvent: jest.fn(async () => undefined),
  handlePaidSeatCoverageDisputeEvent: jest.fn(async () => undefined),
  handlePaidSeatCoverageSubscriptionEvent: jest.fn(async () => undefined),
}));
jest.mock('@/lib/organizations/organization-seats', () => ({
  handleSubscriptionEvent: jest.fn(async () => undefined),
}));
jest.mock('@kilocode/web-shared/lib/stripe-invoice-payments', () => ({
  getStripeChargeInvoice: jest.fn(async () => null),
  getStripeInvoiceChargeId: jest.fn(async () => null),
}));
jest.mock('@/lib/stripe/disputes', () => ({
  observeStripeDisputeCreated: jest.fn(async () => undefined),
}));
jest.mock('@/lib/service-fees/refunds', () => {
  class ServiceFeeObservationNotReadyError extends Error {}
  return {
    ServiceFeeObservationNotReadyError,
    isServiceFeeOnlyRefundedCharge: jest.fn(async () => false),
    observeServiceFeeChargeRefunded: jest.fn(async () => ({ assessment: null })),
    observeServiceFeeCreditNote: jest.fn(async () => ({ status: 'ignored' })),
  };
});
jest.mock('@/lib/service-fees/disputes', () => ({
  observeServiceFeeDisputeClosed: jest.fn(async () => undefined),
  observeServiceFeeDisputeFundsWithdrawn: jest.fn(async () => undefined),
}));
jest.mock('@/lib/kilo-pass-org/stripe-adapter', () => ({
  endPendingOrganizationKiloPassForTerminalInvoice: jest.fn(async () => undefined),
  handleOrganizationKiloPassInvoicePaid: jest.fn(async () => undefined),
  handleOrganizationKiloPassPaymentAdverseForInvoice: jest.fn(async () => undefined),
  handleOrganizationKiloPassSubscriptionEvent: jest.fn(async () => undefined),
}));
jest.mock('@/lib/kilo-pass/stripe-handlers', () => ({
  handleKiloPassInvoicePaid: jest.fn(async () => undefined),
  handleKiloPassSubscriptionEvent: jest.fn(async () => undefined),
  handleKiloPassVoidedScheduledChangeInvoice: jest.fn(async () => ({ released: false })),
}));
jest.mock('@/lib/kiloclaw/stripe-handlers', () => ({
  handleKiloClawSubscriptionCreated: jest.fn(async () => undefined),
  handleKiloClawSubscriptionUpdated: jest.fn(async () => undefined),
  handleKiloClawSubscriptionDeleted: jest.fn(async () => undefined),
  handleKiloClawScheduleEvent: jest.fn(async () => undefined),
  handleKiloClawInvoicePaid: jest.fn(async () => undefined),
}));
jest.mock('@/lib/impact/kilo-pass-referrals', () => ({
  markPersonalKiloPassReferralPaymentAdverse: jest.fn(async () => undefined),
}));

import {
  handlePaidSeatCoverageChargeRefundEvent,
  handlePaidSeatCoverageCreditNoteEvent,
  handlePaidSeatCoverageDisputeByIdEvent,
  handlePaidSeatCoverageDisputeEvent,
  handlePaidSeatCoverageInvoiceEvent,
  handlePaidSeatCoverageSubscriptionEvent,
} from '@/lib/organizations/paid-seat-coverage';
import { handleSubscriptionEvent } from '@/lib/organizations/organization-seats';
import { handleOrganizationKiloPassPaymentAdverseForInvoice } from '@/lib/kilo-pass-org/stripe-adapter';
import { markPersonalKiloPassReferralPaymentAdverse } from '@/lib/impact/kilo-pass-referrals';
import {
  isServiceFeeOnlyRefundedCharge,
  observeServiceFeeChargeRefunded,
  observeServiceFeeCreditNote,
  ServiceFeeObservationNotReadyError,
} from '@/lib/service-fees/refunds';
import { processStripePaymentEventHook } from '@/lib/stripe';
import {
  baseStripeEvent,
  sampleStripeCharge,
  sampleStripeChargeResponse,
  sampleStripeDispute,
} from '@/lib/stripe/stripe-test-helpers';

const seatPriceId = [...SEAT_PRICE_IDS][0]!;
const kiloPassPriceId =
  process.env.STRIPE_KILO_PASS_TIER_19_MONTHLY_PRICE_ID ?? 'price_test_kilo_pass_tier_19_monthly';
const eventCreated = 1_800_000_000;

function organizationEventBase() {
  return {
    ...baseStripeEvent(),
    id: `evt_${Math.random().toString(36).slice(2)}`,
    api_version: '2026-09-30.endive',
    created: eventCreated,
  };
}

function seatInvoice(overrides: Partial<Stripe.Invoice> = {}): Stripe.Invoice {
  return {
    id: 'in_seat_webhook',
    object: 'invoice',
    amount_paid: 0,
    currency: 'usd',
    created: eventCreated,
    period_start: eventCreated,
    period_end: eventCreated + 2_592_000,
    status: 'paid',
    metadata: {},
    lines: {
      object: 'list',
      data: [{ pricing: { price_details: { price: seatPriceId } } }],
      has_more: false,
      url: '/v1/invoices/in_seat_webhook/lines',
    },
    parent: {
      type: 'subscription_details',
      quote_details: null,
      subscription_details: {
        subscription: 'sub_seat_webhook',
        metadata: { type: 'seats', organizationId: 'org_seat_webhook' },
      },
    },
    ...overrides,
  } as unknown as Stripe.Invoice;
}

function organizationKiloPassRefundInvoice(): Stripe.Invoice {
  return seatInvoice({
    lines: {
      object: 'list',
      data: [
        {
          pricing: {
            type: 'price_details',
            price_details: { price: kiloPassPriceId, product: 'prod_kilo_pass_test' },
            unit_amount_decimal: null,
          },
        },
      ],
      has_more: false,
      url: '/v1/invoices/in_seat_webhook/lines',
    } as unknown as Stripe.Invoice['lines'],
    parent: {
      type: 'subscription_details',
      quote_details: null,
      subscription_details: {
        subscription: 'sub_seat_webhook',
        metadata: {
          type: 'kilo-pass-org',
          organizationId: 'org_seat_webhook',
          kiloUserId: 'user_seat_webhook',
          tier: 'tier_19',
          cadence: 'monthly',
        },
      },
    } as Stripe.Invoice['parent'],
  });
}

function seatSubscriptionEventSubscription(): Stripe.Subscription {
  return {
    id: 'sub_seat_webhook',
    object: 'subscription',
    status: 'active',
    ended_at: null,
    latest_invoice: 'in_seat_webhook',
    metadata: { type: 'seats', organizationId: 'org_seat_webhook' },
  } as unknown as Stripe.Subscription;
}

function seatCharge(): Stripe.Charge {
  return sampleStripeCharge({
    id: 'ch_seat_webhook',
    amount: 4_900,
    amount_refunded: 1_000,
  });
}

describe('paid seat coverage webhook dispatch', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.mocked(getStripeChargeInvoice).mockResolvedValue(null);
  });

  test.each(['invoice.paid', 'invoice.voided', 'invoice.marked_uncollectible'] as const)(
    '%s dispatches recognized seat subscription invoices to the coverage handler',
    async type => {
      const invoice = seatInvoice({ status: type === 'invoice.paid' ? 'paid' : 'open' });
      await processStripePaymentEventHook({
        ...organizationEventBase(),
        type,
        data: { object: invoice, previous_attributes: {} },
      } as Stripe.Event);

      expect(handlePaidSeatCoverageInvoiceEvent).toHaveBeenCalledWith({
        invoice,
        eventCreated,
      });
    }
  );

  test.each([
    'customer.subscription.created',
    'customer.subscription.updated',
    'customer.subscription.deleted',
  ] as const)(
    '%s dispatches recognized seat subscription lifecycle events to the coverage handler',
    async type => {
      for (const metadataType of SEAT_SUBSCRIPTION_METADATA_TYPES) {
        jest.clearAllMocks();
        const subscription = seatSubscriptionEventSubscription();
        subscription.metadata = { ...subscription.metadata, type: metadataType };
        await processStripePaymentEventHook({
          ...organizationEventBase(),
          type,
          data: { object: subscription, previous_attributes: {} },
        } as Stripe.Event);

        expect(handleSubscriptionEvent).toHaveBeenCalledWith(
          subscription,
          expect.any(String),
          type === 'customer.subscription.created',
          eventCreated
        );
        expect(handlePaidSeatCoverageSubscriptionEvent).toHaveBeenCalledWith({
          subscription,
          eventCreated,
        });
      }
    }
  );

  test.each([
    'customer.subscription.created',
    'customer.subscription.updated',
    'customer.subscription.deleted',
  ] as const)('%s discards subscriptions with unrecognized metadata types', async type => {
    const subscription = seatSubscriptionEventSubscription();
    subscription.metadata = { ...subscription.metadata, type: 'unrecognized-seat-type' };
    await processStripePaymentEventHook({
      ...organizationEventBase(),
      type,
      data: { object: subscription, previous_attributes: {} },
    } as Stripe.Event);

    expect(handleSubscriptionEvent).not.toHaveBeenCalled();
    expect(handlePaidSeatCoverageSubscriptionEvent).not.toHaveBeenCalled();
  });

  test('invoice.paid for an organization Kilo Pass add-on invoice also reconciles seat coverage', async () => {
    const invoice = seatInvoice({
      status: 'paid',
      parent: {
        type: 'subscription_details',
        quote_details: null,
        subscription_details: {
          subscription: 'sub_seat_webhook',
          metadata: {
            type: 'kilo-pass-org',
            organizationId: 'org_seat_webhook',
            kiloUserId: 'user_seat_webhook',
            tier: 'tier_19',
            cadence: 'monthly',
          },
        },
      } as Stripe.Invoice['parent'],
    });
    await processStripePaymentEventHook({
      ...organizationEventBase(),
      type: 'invoice.paid',
      data: { object: invoice, previous_attributes: {} },
    } as Stripe.Event);

    expect(handlePaidSeatCoverageInvoiceEvent).toHaveBeenCalledWith({
      invoice,
      eventCreated,
    });
  });

  test.each([
    'customer.subscription.created',
    'customer.subscription.updated',
    'customer.subscription.deleted',
  ] as const)(
    '%s for a Kilo Pass add-on subscription also reconciles seat coverage',
    async type => {
      const subscription = seatSubscriptionEventSubscription();
      subscription.metadata = {
        type: 'kilo-pass-org',
        organizationId: 'org_seat_webhook',
        kiloUserId: 'user_seat_webhook',
        tier: 'tier_19',
        cadence: 'monthly',
      };
      await processStripePaymentEventHook({
        ...organizationEventBase(),
        type,
        data: { object: subscription, previous_attributes: {} },
      } as Stripe.Event);

      expect(handleSubscriptionEvent).toHaveBeenCalledWith(
        subscription,
        expect.any(String),
        type === 'customer.subscription.created',
        eventCreated
      );
      expect(handlePaidSeatCoverageSubscriptionEvent).toHaveBeenCalledWith({
        subscription,
        eventCreated,
      });
    }
  );

  test.each(['credit_note.created', 'credit_note.updated', 'credit_note.voided'] as const)(
    '%s dispatches credit notes to the coverage handler',
    async type => {
      const creditNote = {
        id: 'cn_seat_webhook',
        object: 'credit_note',
        invoice: 'in_seat_webhook',
        status: 'issued',
        amount: 1_000,
        lines: { object: 'list', data: [], has_more: false, url: '' },
      } as unknown as Stripe.CreditNote;
      await processStripePaymentEventHook({
        ...organizationEventBase(),
        type,
        data: { object: creditNote, previous_attributes: {} },
      } as Stripe.Event);

      expect(observeServiceFeeCreditNote).toHaveBeenCalledWith({
        store: expect.anything(),
        creditNote,
        stripe: expect.anything(),
      });
      expect(handlePaidSeatCoverageCreditNoteEvent).toHaveBeenCalledWith({
        creditNote,
        eventCreated,
        stripe: expect.anything(),
      });
    }
  );

  test('credit_note.voided pre-settlement observation failure still dispatches the coverage handler', async () => {
    const creditNote = {
      id: 'cn_seat_voided_unsettled',
      object: 'credit_note',
      invoice: 'in_seat_webhook',
      status: 'void',
      amount: 1_000,
      lines: { object: 'list', data: [], has_more: false, url: '' },
    } as unknown as Stripe.CreditNote;
    jest
      .mocked(observeServiceFeeCreditNote)
      .mockRejectedValueOnce(new ServiceFeeObservationNotReadyError('assessment:1'));

    await processStripePaymentEventHook({
      ...organizationEventBase(),
      type: 'credit_note.voided',
      data: { object: creditNote, previous_attributes: {} },
    } as Stripe.Event);

    expect(observeServiceFeeCreditNote).toHaveBeenCalledWith({
      store: expect.anything(),
      creditNote,
      stripe: expect.anything(),
    });
    expect(handlePaidSeatCoverageCreditNoteEvent).toHaveBeenCalledWith({
      creditNote,
      eventCreated,
      stripe: expect.anything(),
    });
  });

  test('credit_note.voided observation errors other than not-ready propagate and skip the coverage handler', async () => {
    const creditNote = {
      id: 'cn_seat_voided_failure',
      object: 'credit_note',
      invoice: 'in_seat_webhook',
      status: 'void',
      amount: 1_000,
      lines: { object: 'list', data: [], has_more: false, url: '' },
    } as unknown as Stripe.CreditNote;
    jest.mocked(observeServiceFeeCreditNote).mockRejectedValueOnce(new Error('stripe unavailable'));

    await expect(
      processStripePaymentEventHook({
        ...organizationEventBase(),
        type: 'credit_note.voided',
        data: { object: creditNote, previous_attributes: {} },
      } as Stripe.Event)
    ).rejects.toThrow('stripe unavailable');

    expect(observeServiceFeeCreditNote).toHaveBeenCalledWith({
      store: expect.anything(),
      creditNote,
      stripe: expect.anything(),
    });
    expect(handlePaidSeatCoverageCreditNoteEvent).not.toHaveBeenCalled();
  });

  test.each(['charge.dispute.funds_withdrawn', 'charge.dispute.funds_reinstated'] as const)(
    '%s dispatches the dispute charge to the coverage handler',
    async type => {
      const dispute = sampleStripeDispute({
        id: 'dp_seat_webhook',
        charge: 'ch_seat_webhook',
        amount: 4_900,
        status: 'under_review',
        created: eventCreated,
        currency: 'usd',
      });
      await processStripePaymentEventHook({
        ...organizationEventBase(),
        type,
        data: { object: dispute, previous_attributes: {} },
      } as Stripe.Event);

      expect(handlePaidSeatCoverageDisputeByIdEvent).toHaveBeenCalledWith({
        dispute,
        eventCreated,
      });
    }
  );

  test('charge.refunded dispatches the invoice to the coverage handler even for a fee-only refund', async () => {
    const invoice = organizationKiloPassRefundInvoice();
    jest.mocked(getStripeChargeInvoice).mockResolvedValue(invoice);
    jest
      .mocked(observeServiceFeeChargeRefunded)
      .mockResolvedValueOnce({ assessment: { chargedFeeMinor: 500 } } as never);
    jest.mocked(isServiceFeeOnlyRefundedCharge).mockResolvedValueOnce(true);
    const client = await getStripeClient();
    const retrieveCharge = jest
      .spyOn(client.charges, 'retrieve')
      .mockResolvedValue(sampleStripeChargeResponse(seatCharge()));
    const charge = seatCharge();

    try {
      await processStripePaymentEventHook({
        ...organizationEventBase(),
        type: 'charge.refunded',
        data: { object: charge, previous_attributes: {} },
      } as Stripe.Event);

      expect(observeServiceFeeChargeRefunded).toHaveBeenCalled();
      expect(isServiceFeeOnlyRefundedCharge).toHaveBeenCalled();
      expect(handleOrganizationKiloPassPaymentAdverseForInvoice).not.toHaveBeenCalled();
      expect(markPersonalKiloPassReferralPaymentAdverse).not.toHaveBeenCalled();
      expect(handlePaidSeatCoverageChargeRefundEvent).toHaveBeenCalledWith({
        invoice,
        eventCreated,
        stripe: expect.anything(),
      });
    } finally {
      retrieveCharge.mockRestore();
    }
  });

  test('charge.refunded runs legacy fee, suspension, and referral handling before a rejecting coverage handler', async () => {
    const invoice = organizationKiloPassRefundInvoice();
    jest.mocked(getStripeChargeInvoice).mockResolvedValue(invoice);
    jest
      .mocked(observeServiceFeeChargeRefunded)
      .mockResolvedValueOnce({ assessment: { chargedFeeMinor: 500 } } as never);
    jest.mocked(isServiceFeeOnlyRefundedCharge).mockResolvedValueOnce(false);
    jest
      .mocked(handlePaidSeatCoverageChargeRefundEvent)
      .mockRejectedValueOnce(new Error('coverage failed'));
    const client = await getStripeClient();
    const retrieveCharge = jest
      .spyOn(client.charges, 'retrieve')
      .mockResolvedValue(sampleStripeChargeResponse(seatCharge()));
    const charge = seatCharge();

    try {
      await expect(
        processStripePaymentEventHook({
          ...organizationEventBase(),
          type: 'charge.refunded',
          data: { object: charge, previous_attributes: {} },
        } as Stripe.Event)
      ).rejects.toThrow('coverage failed');

      expect(observeServiceFeeChargeRefunded).toHaveBeenCalled();
      expect(isServiceFeeOnlyRefundedCharge).toHaveBeenCalled();
      expect(handleOrganizationKiloPassPaymentAdverseForInvoice).toHaveBeenCalledWith(invoice);
      expect(markPersonalKiloPassReferralPaymentAdverse).toHaveBeenCalledWith(
        expect.objectContaining({
          sourcePaymentId: invoice.id,
          reason: 'refund',
        })
      );
      expect(handlePaidSeatCoverageChargeRefundEvent).toHaveBeenCalledWith({
        invoice,
        eventCreated,
        stripe: expect.anything(),
      });
    } finally {
      retrieveCharge.mockRestore();
    }
  });

  test.each(['charge.dispute.created', 'charge.dispute.updated', 'charge.dispute.closed'] as const)(
    '%s dispatches the dispute charge to the coverage handler',
    async type => {
      const dispute = sampleStripeDispute({
        id: 'dp_seat_webhook',
        charge: 'ch_seat_webhook',
        amount: 4_900,
        status: type === 'charge.dispute.closed' ? 'won' : 'needs_response',
        created: eventCreated,
        currency: 'usd',
      });
      const client = await getStripeClient();
      const retrieveCharge = jest
        .spyOn(client.charges, 'retrieve')
        .mockResolvedValue(sampleStripeChargeResponse(seatCharge()));

      try {
        await processStripePaymentEventHook({
          ...organizationEventBase(),
          type,
          data: { object: dispute, previous_attributes: {} },
        } as Stripe.Event);

        expect(handlePaidSeatCoverageDisputeEvent).toHaveBeenCalledWith({
          charge: expect.objectContaining({ id: 'ch_seat_webhook' }),
          eventCreated,
          ...(type === 'charge.dispute.created' ? { invoice: null } : {}),
        });
        expect(getStripeChargeInvoice).toHaveBeenCalledTimes(
          type === 'charge.dispute.created' || type === 'charge.dispute.closed' ? 1 : 0
        );
      } finally {
        retrieveCharge.mockRestore();
      }
    }
  );
});
