import './stripe-test-env';

import { describe, test, expect, beforeAll, beforeEach, afterEach } from '@jest/globals';
import type * as creditsModule from '@kilocode/web-shared/lib/credits';
import type * as organizationBillingModule from '@/lib/organizations/organization-billing';
import type * as bouncerClientModule from '@kilocode/web-shared/lib/bouncer/client';
import { processStripePaymentEventHook } from '@/lib/stripe';
import { warnExceptInTest } from '@kilocode/web-shared/lib/utils.server';

import {
  credit_transactions,
  kilo_pass_org_agreements,
  kilo_pass_org_audit_records,
  organizations,
  user_affiliate_events,
  stripe_service_fee_assessments,
} from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { eq, and } from 'drizzle-orm';
import type Stripe from 'stripe';
import { createOrganization } from '@kilocode/web-shared/lib/organizations/organizations';
import {
  KiloPassOrgAgreementState,
  KiloPassOrgProcessingCondition,
} from '@kilocode/db/schema-types';
import { activatePaidAgreement, createPendingAgreement } from '@/lib/kilo-pass-org/service';
import { cleanupDbForTest } from '@kilocode/web-shared/lib/drizzle';

import {
  initStripeTestClient,
  baseStripeEvent,
  mockChargeInvoice,
  sampleStripeDispute,
  sampleStripeCharge,
} from './stripe-test-helpers';

jest.mock('@/lib/bot/state', () => ({ getBotState: jest.fn(() => ({})) }));

// Allow spying on processTopUp / processTopupForOrganization inside stripe.ts.
// The mock delegates to the real implementation by default so existing tests are unaffected.
// We use global `jest` (not the @jest/globals import) because SWC only hoists bare
// `jest.mock(...)` calls — it does NOT hoist `importedJest.mock(...)`.
jest.mock('@kilocode/web-shared/lib/credits', () => {
  const actual = jest.requireActual<typeof creditsModule>('@kilocode/web-shared/lib/credits');
  return {
    __esModule: true,
    ...actual,
    processTopUp: jest.fn((...args: Parameters<typeof actual.processTopUp>) =>
      actual.processTopUp(...args)
    ),
  };
});
jest.mock('@/lib/organizations/organization-billing', () => {
  const actual = jest.requireActual<typeof organizationBillingModule>(
    '@/lib/organizations/organization-billing'
  );
  return {
    __esModule: true,
    ...actual,
    processTopupForOrganization: jest.fn(
      (...args: Parameters<typeof actual.processTopupForOrganization>) =>
        actual.processTopupForOrganization(...args)
    ),
  };
});
jest.mock('@kilocode/web-shared/lib/utils.server', () => {
  const actual = jest.requireActual('@kilocode/web-shared/lib/utils.server');
  return { ...actual, logExceptInTest: jest.fn(), warnExceptInTest: jest.fn() };
});
jest.mock(
  'tldts',
  () => ({
    getDomain: jest.fn((host: string) => host),
  }),
  { virtual: true }
);
// The webhook's inline bouncer steps are stubbed at the HTTP boundary: delivery fails by default
// (the row stays queued) and the charge gate answers "unavailable" (fail open). Tests that state an
// outcome override these.
jest.mock('@/lib/organizations/paid-seat-coverage', () => ({
  handlePaidSeatCoverageInvoiceEvent: jest.fn(async () => undefined),
  handlePaidSeatCoverageChargeRefundEvent: jest.fn(async () => undefined),
  handlePaidSeatCoverageCreditNoteEvent: jest.fn(async () => undefined),
  handlePaidSeatCoverageDisputeByIdEvent: jest.fn(async () => undefined),
  handlePaidSeatCoverageDisputeEvent: jest.fn(async () => undefined),
  handlePaidSeatCoverageSubscriptionEvent: jest.fn(async () => undefined),
}));
jest.mock('@kilocode/web-shared/lib/bouncer/client', () => {
  const actual = jest.requireActual<typeof bouncerClientModule>(
    '@kilocode/web-shared/lib/bouncer/client'
  );
  return {
    __esModule: true,
    ...actual,
    deliverCreditEventWireBody: jest.fn(async () => ({
      delivered: false,
      permanent: false,
      status: null,
      error: 'TypeError',
    })),
    chargeDecide: jest.fn(async () => null),
  };
});
let client: Stripe;
beforeAll(async () => {
  client = await initStripeTestClient();
});

describe('handleSuccessfulChargeWithPayment (org/user routing & side-effects)', () => {
  let listCheckoutSessionsSpy: { mockRestore: () => void } | undefined;

  beforeEach(async () => {
    jest.mocked(warnExceptInTest).mockClear();
    listCheckoutSessionsSpy = jest.spyOn(client.checkout.sessions, 'list').mockResolvedValue({
      object: 'list',
      data: [],
      has_more: false,
      url: '/v1/checkout/sessions',
    } as unknown as Stripe.Response<Stripe.ApiList<Stripe.Checkout.Session>>);
  });

  afterEach(() => {
    listCheckoutSessionsSpy?.mockRestore();
  });

  test.each(['invoice.voided', 'invoice.marked_uncollectible'] as const)(
    'ends a pending organization checkout for terminal event %s',
    async type => {
      const endPendingOrganizationKiloPassForTerminalInvoice = jest.fn().mockResolvedValue(true);
      const invoice = {
        id: 'in_org_terminal',
        object: 'invoice',
        parent: {
          subscription_details: {
            subscription: 'sub_org_terminal',
            metadata: {
              type: 'kilo-pass-org',
              organizationId: 'org_1',
              kiloUserId: 'user_1',
              tier: 'tier_19',
              cadence: 'monthly',
            },
          },
        },
        lines: { data: [] },
      } as unknown as Stripe.Invoice;
      try {
        jest.resetModules();
        jest.doMock('@/lib/kilo-pass-org/stripe-adapter', () => ({
          endPendingOrganizationKiloPassForTerminalInvoice,
          handleOrganizationKiloPassInvoicePaid: jest.fn(),
          handleOrganizationKiloPassPaymentAdverseForInvoice: jest.fn(),
          handleOrganizationKiloPassSubscriptionEvent: jest.fn(),
        }));
        await jest.isolateModulesAsync(async () => {
          const { processStripePaymentEventHook: dispatch } = await import('@/lib/stripe');
          await dispatch({
            ...baseStripeEvent(),
            type,
            data: { object: invoice, previous_attributes: {} },
          } as Stripe.Event);
        });
        expect(endPendingOrganizationKiloPassForTerminalInvoice).toHaveBeenCalledWith(invoice);
      } finally {
        jest.dontMock('@/lib/kilo-pass-org/stripe-adapter');
        jest.resetModules();
      }
    }
  );

  test.each([
    'customer.subscription.created',
    'customer.subscription.updated',
    'customer.subscription.deleted',
  ] as const)(
    'dispatches %s organization lifecycle events to the organization adapter',
    async type => {
      const handleOrganizationKiloPassSubscriptionEvent = jest.fn().mockResolvedValue(undefined);
      const subscription = {
        id: 'sub_org_lifecycle_dispatch',
        metadata: { type: 'kilo-pass-org' },
      } as unknown as Stripe.Subscription;
      try {
        jest.resetModules();
        jest.doMock('@/lib/kilo-pass-org/stripe-adapter', () => ({
          endPendingOrganizationKiloPassForTerminalInvoice: jest.fn(),
          handleOrganizationKiloPassInvoicePaid: jest.fn(),
          handleOrganizationKiloPassPaymentAdverseForInvoice: jest.fn(),
          handleOrganizationKiloPassSubscriptionEvent,
        }));
        jest.doMock('@/lib/organizations/organization-seats', () => ({
          handleSubscriptionEvent: jest.fn().mockResolvedValue(undefined),
        }));
        await jest.isolateModulesAsync(async () => {
          const { processStripePaymentEventHook: dispatch } = await import('@/lib/stripe');
          await dispatch({
            ...baseStripeEvent(),
            type,
            data: { object: subscription, previous_attributes: {} },
          } as Stripe.Event);
        });
        expect(handleOrganizationKiloPassSubscriptionEvent).toHaveBeenCalledWith(subscription);
      } finally {
        jest.dontMock('@/lib/kilo-pass-org/stripe-adapter');
        jest.dontMock('@/lib/organizations/organization-seats');
        jest.resetModules();
      }
    }
  );

  test.each(['charge.refunded', 'charge.dispute.created'] as const)(
    '%s suspends the real organization agreement once without reversing granted credits',
    async type => {
      await cleanupDbForTest();
      const user = await insertTestUser();
      const organization = await createOrganization('Organization adverse payment', user.id);
      const subscriptionId = `sub_org_adverse_${crypto.randomUUID()}`;
      const chargeId = `ch_org_adverse_${crypto.randomUUID()}`;
      const window = {
        start: new Date('2026-07-01T00:00:00.000Z'),
        end: new Date('2026-08-01T00:00:00.000Z'),
      };
      const pending = await createPendingAgreement({
        parentOrganizationId: organization.id,
        actorUserId: user.id,
        tier: 'tier_19',
        cadence: 'monthly',
        paidSeatCount: 1,
        issuanceAnchorAt: window.start,
        providerSubscriptionId: subscriptionId,
        providerSeatAddOnItemId: `si_${crypto.randomUUID()}`,
        initialAllocations: [],
      });
      await activatePaidAgreement({
        agreementId: pending.agreementId,
        recipientUserId: user.id,
        paidFrom: window.start,
        paidUntil: window.end,
        paidSeatCount: 1,
        firstWindow: window,
        isBridge: false,
      });
      const granted = await db
        .select()
        .from(credit_transactions)
        .where(eq(credit_transactions.organization_id, organization.id));
      expect(granted.length).toBeGreaterThan(0);
      const before = await db.query.organizations.findFirst({
        where: eq(organizations.id, organization.id),
      });
      const invoice = {
        id: `in_${chargeId}`,
        object: 'invoice',
        parent: {
          subscription_details: {
            subscription: subscriptionId,
            metadata: {
              type: 'kilo-pass-org',
              organizationId: organization.id,
              kiloUserId: user.id,
              tier: 'tier_19',
              cadence: 'monthly',
            },
          },
        },
        lines: { data: [] },
      } as unknown as Stripe.Invoice;
      const provider = mockChargeInvoice(invoice, { customer: user.stripe_customer_id });
      const charge = sampleStripeCharge({
        id: chargeId,
        customer: user.stripe_customer_id,
        payment_intent: 'pi_invoice_context',
        amount: 1900,
        amount_refunded: 1900,
      });
      const event = {
        ...baseStripeEvent(),
        type,
        data: {
          object:
            type === 'charge.refunded'
              ? charge
              : sampleStripeDispute({
                  id: `dp_${chargeId}`,
                  charge: chargeId,
                  status: 'needs_response',
                }),
        },
      } as Stripe.Event;
      try {
        await processStripePaymentEventHook(event);
        expect(provider.payments).toHaveBeenCalledTimes(1);
        if (type === 'charge.dispute.created') {
          expect(provider.charges).toHaveBeenCalledTimes(1);
        } else {
          expect(provider.charges).not.toHaveBeenCalled();
        }
        const observed = await db.query.kilo_pass_org_agreements.findFirst({
          where: eq(kilo_pass_org_agreements.id, pending.agreementId),
        });
        expect(observed?.state).toBe(KiloPassOrgAgreementState.Active);
        expect(observed?.processing_condition).toBe(
          KiloPassOrgProcessingCondition.SuspendedForReview
        );
        expect(observed?.payment_review_required_at).not.toBeNull();
        await processStripePaymentEventHook(event);
        expect(provider.payments).toHaveBeenCalledTimes(2);
        if (type === 'charge.dispute.created') {
          expect(provider.charges).toHaveBeenCalledTimes(2);
        } else {
          expect(provider.charges).not.toHaveBeenCalled();
        }
        const replayed = await db.query.kilo_pass_org_agreements.findFirst({
          where: eq(kilo_pass_org_agreements.id, pending.agreementId),
        });
        expect(replayed?.payment_review_required_at).toBe(observed?.payment_review_required_at);
        const audits = await db
          .select()
          .from(kilo_pass_org_audit_records)
          .where(
            and(
              eq(kilo_pass_org_audit_records.agreement_id, pending.agreementId),
              eq(kilo_pass_org_audit_records.action, 'payment_review_suspended')
            )
          );
        expect(audits).toHaveLength(1);
        const remaining = await db
          .select()
          .from(credit_transactions)
          .where(eq(credit_transactions.organization_id, organization.id));
        expect(remaining).toEqual(granted);
        const after = await db.query.organizations.findFirst({
          where: eq(organizations.id, organization.id),
        });
        expect(after?.total_microdollars_acquired).toBe(before?.total_microdollars_acquired);
        expect(
          await db
            .select()
            .from(user_affiliate_events)
            .where(eq(user_affiliate_events.event_type, 'sale_reversal'))
        ).toHaveLength(0);
      } finally {
        provider.mockRestore();
      }
    }
  );

  test('a delayed fee-only charge.refunded with extra refunded amount still records the fee refund without suspending the organization agreement', async () => {
    await cleanupDbForTest();
    const user = await insertTestUser();
    const organization = await createOrganization('Organization fee refund', user.id);
    const subscriptionId = `sub_org_fee_refund_${crypto.randomUUID()}`;
    const chargeId = `ch_org_fee_refund_${crypto.randomUUID()}`;
    const window = {
      start: new Date('2026-07-01T00:00:00.000Z'),
      end: new Date('2026-08-01T00:00:00.000Z'),
    };
    const pending = await createPendingAgreement({
      parentOrganizationId: organization.id,
      actorUserId: user.id,
      tier: 'tier_19',
      cadence: 'monthly',
      paidSeatCount: 1,
      issuanceAnchorAt: window.start,
      providerSubscriptionId: subscriptionId,
      providerSeatAddOnItemId: `si_${crypto.randomUUID()}`,
      initialAllocations: [],
    });
    await activatePaidAgreement({
      agreementId: pending.agreementId,
      recipientUserId: user.id,
      paidFrom: window.start,
      paidUntil: window.end,
      paidSeatCount: 1,
      firstWindow: window,
      isBridge: false,
    });
    const assessmentKey = `invoice:${crypto.randomUUID()}`;
    await db.insert(stripe_service_fee_assessments).values({
      assessment_key: assessmentKey,
      version: 'test',
      flow: 'organization_kilo_pass',
      outcome: 'charged',
      currency: 'usd',
      kilo_user_id: user.id,
      organization_id: organization.id,
      stripe_invoice_id: `in_${chargeId}`,
      stripe_charge_id: chargeId,
      stripe_invoice_fee_line_item_id: `il_fee_${chargeId}`,
      eligibility_created_at: '2026-11-01T12:00:00.000Z',
      eligible_subtotal_minor: 1_900,
      expected_fee_minor: 95,
      charged_fee_minor: 95,
      gross_paid_minor: 1_995,
      settled_product_minor: 1_900,
      settled_at: '2026-11-01T12:01:00.000Z',
    });
    const invoice = {
      id: `in_${chargeId}`,
      object: 'invoice',
      parent: {
        subscription_details: {
          subscription: subscriptionId,
          metadata: {
            type: 'kilo-pass-org',
            organizationId: organization.id,
            kiloUserId: user.id,
            tier: 'tier_19',
            cadence: 'monthly',
          },
        },
      },
      lines: { data: [] },
    } as unknown as Stripe.Invoice;
    const feeRefund = {
      id: `re_${chargeId}`,
      object: 'refund',
      amount: 95,
      status: 'succeeded',
      metadata: { serviceFeeRefundProductMinor: '0', serviceFeeRefundFeeMinor: '95' },
    } as unknown as Stripe.Refund;
    const provider = mockChargeInvoice(invoice, { customer: user.stripe_customer_id });
    const listRefunds = jest.spyOn(client.refunds, 'list').mockResolvedValue({
      object: 'list',
      data: [feeRefund],
      has_more: false,
      url: '/v1/refunds',
      lastResponse: { headers: {}, requestId: 'req_fee_refund', statusCode: 200 },
    } as unknown as Stripe.Response<Stripe.ApiList<Stripe.Refund>>);
    const charge = sampleStripeCharge({
      id: chargeId,
      customer: user.stripe_customer_id,
      payment_intent: 'pi_invoice_context',
      amount: 1_995,
      amount_refunded: 200,
      refunds: { object: 'list', data: [feeRefund], has_more: false, url: '' },
    });
    try {
      await processStripePaymentEventHook({
        ...baseStripeEvent(),
        type: 'charge.refunded',
        data: { object: charge },
      } as Stripe.Event);

      const agreement = await db.query.kilo_pass_org_agreements.findFirst({
        where: eq(kilo_pass_org_agreements.id, pending.agreementId),
      });
      expect(agreement?.payment_review_required_at).toBeNull();
      const assessment = await db.query.stripe_service_fee_assessments.findFirst({
        where: eq(stripe_service_fee_assessments.assessment_key, assessmentKey),
      });
      expect(assessment).toMatchObject({ refunded_fee_minor: 95, refunded_product_minor: 0 });
    } finally {
      listRefunds.mockRestore();
      provider.mockRestore();
    }
  });
});
