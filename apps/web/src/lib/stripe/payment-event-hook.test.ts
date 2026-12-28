import './stripe-test-env';

import { describe, test, expect, beforeAll, beforeEach, afterEach } from '@jest/globals';
import type * as creditsModule from '@kilocode/web-shared/lib/credits';
import type * as organizationBillingModule from '@/lib/organizations/organization-billing';
import type * as bouncerClientModule from '@kilocode/web-shared/lib/bouncer/client';
import { ensurePaymentMethodStored, processStripePaymentEventHook } from '@/lib/stripe';
import {
  invalidatePaymentMethodInfoCache,
  retrievePaymentMethodInfo,
} from '@/lib/stripePaymentMethodInfo';
import { warnExceptInTest } from '@kilocode/web-shared/lib/utils.server';

import {
  type User,
  payment_methods,
  credit_transactions,
  kilo_pass_audit_log,
  kilo_pass_scheduled_changes,
  kilo_pass_subscriptions,
  kilo_pass_org_agreements,
  organizations,
  kilocode_users,
  pending_impact_sale_reversals,
  stripe_dispute_cases,
  stripe_early_fraud_warning_actions,
  stripe_early_fraud_warning_cases,
  user_affiliate_attributions,
  user_affiliate_events,
  impact_referral_rewards,
  bouncer_credit_event_outbox,
} from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { softDeleteUser } from '@/lib/user';
import { createTestPaymentMethod } from '@kilocode/web-shared/tests/helpers/payment-method.helper';
import { eq, and } from 'drizzle-orm';
import type Stripe from 'stripe';
import { createOrganization } from '@kilocode/web-shared/lib/organizations/organizations';
import {
  KiloPassAuditLogAction,
  KiloPassAuditLogResult,
  KiloPassCadence,
  KiloPassIssuanceItemKind,
  KiloPassScheduledChangeStatus,
  KiloPassTier,
} from '@kilocode/web-shared/lib/kilo-pass/enums';
import {
  ImpactReferralRewardStatus,
  StripeDisputeCaseStatus,
  StripeDisputeOwnerClassification,
  KiloPassOrgAgreementState,
  KiloPassOrgProcessingCondition,
} from '@kilocode/db/schema-types';
import { activatePaidAgreement, createPendingAgreement } from '@/lib/kilo-pass-org/service';
import type * as kiloPassStripeHandlersModule from '@/lib/kilo-pass/stripe-handlers';
import { cleanupDbForTest } from '@kilocode/web-shared/lib/drizzle';

import {
  initStripeTestClient,
  sampleStripePaymentMethod,
  baseStripeEvent,
  sampleInvoicePayments,
  mockChargeInvoice,
  mockChargeRetrieveForKiloClaw,
  mockChargeRetrieveForKiloPass,
  personalKiloPassWebhookInvoice,
  seedPersonalKiloPassWebhookContext,
  seedPersonalKiloPassBaseIssuance,
  seedKiloPassReferralReward,
  sampleStripeDispute,
  sampleStripeCharge,
  sampleStripeChargeResponse,
  sampleEarlyFraudWarningEvent,
  CURRENT_KILOCLAW_STANDARD_PRICE_ID,
  CURRENT_KILO_PASS_TIER_19_MONTHLY_PRICE_ID,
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

describe('processStripePaymentEventHook', () => {
  let testUser: User;
  let mockStripePaymentMethod: Stripe.PaymentMethod;
  let restoreInvoicePayments: (() => void) | undefined;

  beforeEach(async () => {
    testUser = await insertTestUser();
    mockStripePaymentMethod = sampleStripePaymentMethod();
    mockStripePaymentMethod.customer = testUser.stripe_customer_id!;
    const invoicePayments = jest.spyOn(client.invoicePayments, 'list').mockResolvedValue({
      object: 'list',
      data: [],
      has_more: false,
      url: '/v1/invoice_payments',
      lastResponse: { headers: {}, requestId: 'req_no_invoice', statusCode: 200 },
    });
    restoreInvoicePayments = () => invoicePayments.mockRestore();
  });

  afterEach(() => restoreInvoicePayments?.());

  test('should handle payment_method.attached event', async () => {
    const event: Stripe.Event = {
      id: 'evt_test_attached',
      object: 'event',
      api_version: '2023-10-16',
      created: 1234567890,
      data: {
        object: mockStripePaymentMethod,
        previous_attributes: {},
      },
      livemode: false,
      pending_webhooks: 0,
      request: null,
      type: 'payment_method.attached',
    };

    await processStripePaymentEventHook(event);

    const storedPaymentMethod = await db.query.payment_methods.findFirst({
      where: and(
        eq(payment_methods.stripe_id, mockStripePaymentMethod.id),
        eq(payment_methods.user_id, testUser.id)
      ),
    });

    expect(storedPaymentMethod).not.toBeNull();
    expect(storedPaymentMethod?.stripe_id).toBe(mockStripePaymentMethod.id);
    expect(storedPaymentMethod?.user_id).toBe(testUser.id);
  });

  test('should handle payment_method.updated event', async () => {
    await ensurePaymentMethodStored(testUser.id, mockStripePaymentMethod);

    mockStripePaymentMethod.card!.last4 = '9999';
    mockStripePaymentMethod.card!.brand = 'amex';

    const event: Stripe.Event = {
      ...baseStripeEvent(),
      data: {
        object: mockStripePaymentMethod,
        previous_attributes: {},
      },
      type: 'payment_method.updated',
    };

    await processStripePaymentEventHook(event);

    const storedPaymentMethod = await db.query.payment_methods.findFirst({
      where: and(
        eq(payment_methods.stripe_id, mockStripePaymentMethod.id),
        eq(payment_methods.user_id, testUser.id)
      ),
    });

    expect(storedPaymentMethod).not.toBeNull();
    expect(storedPaymentMethod?.last4).toBe('9999');
    expect(storedPaymentMethod?.brand).toBe('amex');
  });

  test('should handle payment_method.detached event', async () => {
    const existingPaymentMethod = {
      ...createTestPaymentMethod(testUser.id),
      stripe_id: mockStripePaymentMethod.id,
      stripe_fingerprint: mockStripePaymentMethod.card?.fingerprint ?? undefined,
    };
    await db.insert(payment_methods).values(existingPaymentMethod);
    mockStripePaymentMethod.customer = null;

    const event: Stripe.Event = {
      ...baseStripeEvent(),
      data: {
        object: mockStripePaymentMethod,
        previous_attributes: {},
      },
      type: 'payment_method.detached',
    };

    await processStripePaymentEventHook(event);

    const storedPaymentMethod = await db.query.payment_methods.findMany({
      where: and(eq(payment_methods.user_id, testUser.id)),
    });

    expect(storedPaymentMethod.length).toBe(1);
    expect(storedPaymentMethod[0].deleted_at).not.toBeNull();
    await processStripePaymentEventHook(event);
    const replayedPaymentMethod = await db.query.payment_methods.findFirst({
      where: eq(payment_methods.stripe_id, mockStripePaymentMethod.id),
    });
    expect(replayedPaymentMethod?.deleted_at).not.toBeNull();
  });

  test('should invalidate cached payment method info on payment method updates', async () => {
    const paymentMethodId = `pm_cache_updated_${Math.random()}`;
    const retrieveSpy = jest.spyOn(client.paymentMethods, 'retrieve').mockResolvedValue({
      id: paymentMethodId,
      type: 'card',
      card: { last4: '4242', brand: 'visa' },
      link: null,
    } as unknown as Stripe.Response<Stripe.PaymentMethod>);

    try {
      await retrievePaymentMethodInfo(paymentMethodId);
      retrieveSpy.mockClear();

      const event: Stripe.Event = {
        ...baseStripeEvent(),
        data: {
          object: { ...mockStripePaymentMethod, id: paymentMethodId },
          previous_attributes: {},
        },
        type: 'payment_method.updated',
      };
      await processStripePaymentEventHook(event);

      await retrievePaymentMethodInfo(paymentMethodId);
      expect(retrieveSpy).toHaveBeenCalledTimes(1);
      expect(retrieveSpy).toHaveBeenCalledWith(paymentMethodId);
    } finally {
      retrieveSpy.mockRestore();
      invalidatePaymentMethodInfoCache(paymentMethodId);
    }
  });

  test('radar.early_fraud_warning.created persists a personal observation', async () => {
    await cleanupDbForTest();
    testUser = await insertTestUser();
    const retrieveSpy = jest.spyOn(client.charges, 'retrieve').mockResolvedValue(
      sampleStripeChargeResponse(
        sampleStripeCharge({
          id: 'ch_radar_123',
          amount: 1900,
          currency: 'usd',
          customer: testUser.stripe_customer_id,
          payment_intent: 'pi_radar_123',
        })
      )
    );

    await processStripePaymentEventHook(
      sampleEarlyFraudWarningEvent({
        eventId: 'evt_radar_warning',
        warningId: 'issfr_123',
        charge: 'ch_radar_123',
      })
    );

    const [fraudCase] = await db.select().from(stripe_early_fraud_warning_cases);
    const actions = await db.select().from(stripe_early_fraud_warning_actions);
    expect(fraudCase).toEqual(
      expect.objectContaining({
        stripe_early_fraud_warning_id: 'issfr_123',
        stripe_event_id: 'evt_radar_warning',
        stripe_charge_id: 'ch_radar_123',
        stripe_payment_intent_id: 'pi_radar_123',
        stripe_customer_id: testUser.stripe_customer_id,
        amount_minor_units: 1900,
        currency: 'usd',
        owner_classification: 'personal',
        kilo_user_id: testUser.id,
        organization_id: null,
        status: 'review_required',
        reason: 'Observation only: canonical personal owner matched; manual review required',
      })
    );
    expect(fraudCase.review_required_at).not.toBeNull();
    expect(actions).toHaveLength(0);
    expect(retrieveSpy).toHaveBeenCalledTimes(1);
    expect(retrieveSpy).toHaveBeenCalledWith('ch_radar_123');

    retrieveSpy.mockRestore();
  });

  test('radar.early_fraud_warning.created records personal Kilo Pass adverse payment and clears threshold', async () => {
    await cleanupDbForTest();
    testUser = await insertTestUser({ kilo_pass_threshold: 19_000_000 });
    const invoiceId = 'in_personal_kilo_pass_radar_fraud_adverse';
    const stripeSubscriptionId = `sub_${crypto.randomUUID()}`;
    const chargeId = `ch_${crypto.randomUUID()}`;
    await seedPersonalKiloPassWebhookContext({
      userId: testUser.id,
      invoiceId,
      stripeSubscriptionId,
    });
    const invoice = personalKiloPassWebhookInvoice({
      invoiceId,
      stripeSubscriptionId,
      userId: testUser.id,
    });
    const provider = mockChargeInvoice(invoice, {
      customer: testUser.stripe_customer_id,
      payment_intent: 'pi_invoice_context',
    });
    const event = sampleEarlyFraudWarningEvent({
      eventId: 'evt_personal_kilo_pass_radar_fraud_adverse',
      warningId: 'issfr_personal_kilo_pass_radar_fraud_adverse',
      charge: chargeId,
    });
    try {
      await processStripePaymentEventHook(event);
      await processStripePaymentEventHook(event);

      expect(provider.charges).toHaveBeenCalledTimes(2);
      expect(provider.payments).toHaveBeenCalledTimes(2);
      const audits = await db
        .select()
        .from(kilo_pass_audit_log)
        .where(
          and(
            eq(kilo_pass_audit_log.stripe_invoice_id, invoiceId),
            eq(kilo_pass_audit_log.action, KiloPassAuditLogAction.StripeWebhookReceived)
          )
        );
      const adverse = audits.filter(audit => {
        const payload = audit.payload_json as Record<string, unknown>;
        return payload.adverseEvent === 'fraud';
      });
      expect(adverse).toHaveLength(1);
      expect(adverse[0]).toMatchObject({
        kilo_user_id: testUser.id,
        stripe_invoice_id: invoiceId,
      });
      expect(adverse[0]?.payload_json).toEqual(
        expect.objectContaining({
          adverseEvent: 'fraud',
          stripeChargeId: chargeId,
        })
      );

      const userRow = await db.query.kilocode_users.findFirst({
        where: eq(kilocode_users.id, testUser.id),
      });
      expect(userRow?.kilo_pass_threshold).toBeNull();
    } finally {
      provider.mockRestore();
    }
  });

  test('radar.early_fraud_warning.created cancels earned Kilo Pass referral rewards', async () => {
    await cleanupDbForTest();
    testUser = await insertTestUser();
    const invoiceId = 'in_kilo_pass_referral_radar_fraud';
    const stripeSubscriptionId = `sub_${crypto.randomUUID()}`;
    const chargeId = `ch_${crypto.randomUUID()}`;
    const rewardId = await seedKiloPassReferralReward({
      userId: testUser.id,
      invoiceId,
      status: ImpactReferralRewardStatus.Earned,
    });
    const invoice = personalKiloPassWebhookInvoice({
      invoiceId,
      stripeSubscriptionId,
      userId: testUser.id,
    });
    const provider = mockChargeInvoice(invoice, {
      customer: testUser.stripe_customer_id,
      payment_intent: 'pi_invoice_context',
    });
    try {
      await processStripePaymentEventHook(
        sampleEarlyFraudWarningEvent({
          eventId: 'evt_fraud_kilo_pass_referral_radar_reward',
          warningId: 'issfr_fraud_kilo_pass_referral_radar_reward',
          charge: chargeId,
        })
      );
      expect(provider.charges).toHaveBeenCalledTimes(1);
      expect(provider.payments).toHaveBeenCalledTimes(1);

      const reward = await db.query.impact_referral_rewards.findFirst({
        where: eq(impact_referral_rewards.id, rewardId),
      });
      expect(reward).toEqual(
        expect.objectContaining({
          status: ImpactReferralRewardStatus.Canceled,
          review_reason: 'referral_payment_fraud',
        })
      );
    } finally {
      provider.mockRestore();
    }
  });

  test('radar.early_fraud_warning.created suspends organization Kilo Pass agreements', async () => {
    await cleanupDbForTest();
    const user = await insertTestUser();
    const organization = await createOrganization('Organization radar fraud', user.id);
    const subscriptionId = `sub_org_radar_${crypto.randomUUID()}`;
    const chargeId = `ch_org_radar_${crypto.randomUUID()}`;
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
    try {
      await processStripePaymentEventHook(
        sampleEarlyFraudWarningEvent({
          eventId: 'evt_org_kilo_pass_radar_fraud',
          warningId: 'issfr_org_kilo_pass_radar_fraud',
          charge: chargeId,
        })
      );
      expect(provider.charges).toHaveBeenCalledTimes(1);
      expect(provider.payments).toHaveBeenCalledTimes(1);

      const observed = await db.query.kilo_pass_org_agreements.findFirst({
        where: eq(kilo_pass_org_agreements.id, pending.agreementId),
      });
      expect(observed?.state).toBe(KiloPassOrgAgreementState.Active);
      expect(observed?.processing_condition).toBe(
        KiloPassOrgProcessingCondition.SuspendedForReview
      );
      expect(observed?.payment_review_required_at).not.toBeNull();
    } finally {
      provider.mockRestore();
    }
  });

  test('radar.early_fraud_warning.created does not link a new case to a soft-deleted user', async () => {
    await cleanupDbForTest();
    testUser = await insertTestUser();
    await softDeleteUser(testUser.id);
    const retrieveSpy = jest.spyOn(client.charges, 'retrieve').mockResolvedValue(
      sampleStripeChargeResponse(
        sampleStripeCharge({
          id: 'ch_deleted_customer',
          customer: testUser.stripe_customer_id,
        })
      )
    );

    await processStripePaymentEventHook(
      sampleEarlyFraudWarningEvent({
        eventId: 'evt_deleted_customer',
        warningId: 'issfr_deleted_customer',
        charge: 'ch_deleted_customer',
      })
    );

    const [fraudCase] = await db.select().from(stripe_early_fraud_warning_cases);
    expect(fraudCase).toEqual(
      expect.objectContaining({
        stripe_customer_id: testUser.stripe_customer_id,
        owner_classification: 'unmatched',
        kilo_user_id: null,
        status: 'review_required',
        reason: 'No canonical customer owner matched; manual review required',
      })
    );
    expect(await db.select().from(stripe_early_fraud_warning_actions)).toHaveLength(0);

    retrieveSpy.mockRestore();
  });

  test('radar.early_fraud_warning.created does not link a case during concurrent soft deletion', async () => {
    await cleanupDbForTest();
    testUser = await insertTestUser();
    const retrieveSpy = jest.spyOn(client.charges, 'retrieve').mockResolvedValue(
      sampleStripeChargeResponse(
        sampleStripeCharge({
          id: 'ch_deleting_customer',
          customer: testUser.stripe_customer_id,
        })
      )
    );
    let observationPromise: Promise<void> | null = null;

    await db.transaction(async tx => {
      await tx
        .update(kilocode_users)
        .set({ blocked_reason: 'soft-deleted at 2026-05-28T12:00:00.000Z' })
        .where(eq(kilocode_users.id, testUser.id));
      observationPromise = processStripePaymentEventHook(
        sampleEarlyFraudWarningEvent({
          eventId: 'evt_deleting_customer',
          warningId: 'issfr_deleting_customer',
          charge: 'ch_deleting_customer',
        })
      );
      await new Promise(resolve => setImmediate(resolve));
    });

    if (!observationPromise) {
      throw new Error('Observation did not start during deletion transaction');
    }
    await observationPromise;

    const [fraudCase] = await db.select().from(stripe_early_fraud_warning_cases);
    expect(fraudCase).toEqual(
      expect.objectContaining({
        stripe_customer_id: testUser.stripe_customer_id,
        owner_classification: 'unmatched',
        kilo_user_id: null,
        status: 'review_required',
      })
    );
    expect(await db.select().from(stripe_early_fraud_warning_actions)).toHaveLength(0);

    retrieveSpy.mockRestore();
  });

  test('radar.early_fraud_warning.created does not link a case during concurrent deletion-in-progress', async () => {
    await cleanupDbForTest();
    testUser = await insertTestUser();
    const retrieveSpy = jest.spyOn(client.charges, 'retrieve').mockResolvedValue(
      sampleStripeChargeResponse(
        sampleStripeCharge({
          id: 'ch_deletion_in_progress_customer',
          customer: testUser.stripe_customer_id,
        })
      )
    );
    let observationPromise: Promise<void> | null = null;

    await db.transaction(async tx => {
      await tx
        .update(kilocode_users)
        .set({ blocked_reason: 'deletion-in-progress at 2026-05-28T12:00:00.000Z' })
        .where(eq(kilocode_users.id, testUser.id));
      observationPromise = processStripePaymentEventHook(
        sampleEarlyFraudWarningEvent({
          eventId: 'evt_deletion_in_progress_customer',
          warningId: 'issfr_deletion_in_progress_customer',
          charge: 'ch_deletion_in_progress_customer',
        })
      );
      await new Promise(resolve => setImmediate(resolve));
    });

    if (!observationPromise) {
      throw new Error('Observation did not start during deletion transaction');
    }
    await observationPromise;

    const [fraudCase] = await db.select().from(stripe_early_fraud_warning_cases);
    expect(fraudCase).toEqual(
      expect.objectContaining({
        stripe_customer_id: testUser.stripe_customer_id,
        owner_classification: 'unmatched',
        kilo_user_id: null,
        status: 'review_required',
      })
    );
    expect(await db.select().from(stripe_early_fraud_warning_actions)).toHaveLength(0);

    retrieveSpy.mockRestore();
  });

  test('radar.early_fraud_warning.created deduplicates repeated delivery without creating actions', async () => {
    await cleanupDbForTest();
    testUser = await insertTestUser();
    const retrieveSpy = jest
      .spyOn(client.charges, 'retrieve')
      .mockResolvedValue(
        sampleStripeChargeResponse(
          sampleStripeCharge({ id: 'ch_duplicate', customer: testUser.stripe_customer_id })
        )
      );

    await processStripePaymentEventHook(
      sampleEarlyFraudWarningEvent({
        eventId: 'evt_duplicate_first',
        warningId: 'issfr_duplicate',
        charge: 'ch_duplicate',
      })
    );
    await processStripePaymentEventHook(
      sampleEarlyFraudWarningEvent({
        eventId: 'evt_duplicate_second',
        warningId: 'issfr_duplicate',
        charge: 'ch_duplicate',
      })
    );

    const fraudCases = await db.select().from(stripe_early_fraud_warning_cases);
    const actions = await db.select().from(stripe_early_fraud_warning_actions);
    expect(fraudCases).toHaveLength(1);
    expect(fraudCases[0]).toEqual(
      expect.objectContaining({
        stripe_event_id: 'evt_duplicate_first',
        stripe_early_fraud_warning_id: 'issfr_duplicate',
        status: 'review_required',
      })
    );
    expect(actions).toHaveLength(0);
    expect(retrieveSpy).toHaveBeenCalledTimes(2);

    retrieveSpy.mockRestore();
  });

  test('radar.early_fraud_warning.created classifies organization ownership for review only', async () => {
    await cleanupDbForTest();
    const [organization] = await db
      .insert(organizations)
      .values({ name: 'Warning Review Organization', stripe_customer_id: 'cus_efw_organization' })
      .returning();
    const retrieveSpy = jest
      .spyOn(client.charges, 'retrieve')
      .mockResolvedValue(
        sampleStripeChargeResponse(
          sampleStripeCharge({ id: 'ch_organization', customer: 'cus_efw_organization' })
        )
      );

    await processStripePaymentEventHook(
      sampleEarlyFraudWarningEvent({
        eventId: 'evt_organization',
        warningId: 'issfr_organization',
        charge: 'ch_organization',
      })
    );

    const [fraudCase] = await db.select().from(stripe_early_fraud_warning_cases);
    expect(fraudCase).toEqual(
      expect.objectContaining({
        owner_classification: 'organization',
        kilo_user_id: null,
        organization_id: organization.id,
        status: 'review_required',
        reason: 'Organization-owned warning; manual review required',
      })
    );
    expect(await db.select().from(stripe_early_fraud_warning_actions)).toHaveLength(0);

    retrieveSpy.mockRestore();
  });

  test('radar.early_fraud_warning.created retains ambiguous customer ownership without owner links', async () => {
    await cleanupDbForTest();
    testUser = await insertTestUser({ stripe_customer_id: 'cus_efw_shared' });
    await db
      .insert(organizations)
      .values({ name: 'Shared Customer Organization', stripe_customer_id: 'cus_efw_shared' });
    const retrieveSpy = jest
      .spyOn(client.charges, 'retrieve')
      .mockResolvedValue(
        sampleStripeChargeResponse(
          sampleStripeCharge({ id: 'ch_shared', customer: 'cus_efw_shared' })
        )
      );

    await processStripePaymentEventHook(
      sampleEarlyFraudWarningEvent({
        eventId: 'evt_ambiguous',
        warningId: 'issfr_ambiguous',
        charge: 'ch_shared',
      })
    );

    const [fraudCase] = await db.select().from(stripe_early_fraud_warning_cases);
    expect(fraudCase).toEqual(
      expect.objectContaining({
        owner_classification: 'ambiguous',
        kilo_user_id: null,
        organization_id: null,
        status: 'review_required',
        reason: 'Canonical customer ownership is ambiguous; manual review required',
      })
    );
    expect(await db.select().from(stripe_early_fraud_warning_actions)).toHaveLength(0);

    retrieveSpy.mockRestore();
  });

  test('radar.early_fraud_warning.created retains an already disputed charge for manual review', async () => {
    await cleanupDbForTest();
    testUser = await insertTestUser();
    const retrieveSpy = jest.spyOn(client.charges, 'retrieve').mockResolvedValue(
      sampleStripeChargeResponse(
        sampleStripeCharge({
          id: 'ch_disputed_warning',
          customer: testUser.stripe_customer_id,
          disputed: true,
        })
      )
    );

    await processStripePaymentEventHook(
      sampleEarlyFraudWarningEvent({
        eventId: 'evt_disputed_warning',
        warningId: 'issfr_disputed_warning',
        charge: 'ch_disputed_warning',
      })
    );

    const [fraudCase] = await db.select().from(stripe_early_fraud_warning_cases);
    expect(fraudCase).toEqual(
      expect.objectContaining({
        owner_classification: 'personal',
        kilo_user_id: testUser.id,
        status: 'review_required',
        reason: 'Warned charge is already disputed; manual review required',
      })
    );
    expect(await db.select().from(stripe_early_fraud_warning_actions)).toHaveLength(0);

    retrieveSpy.mockRestore();
  });

  test('radar.early_fraud_warning.created retains unmatched and malformed warnings for review', async () => {
    await cleanupDbForTest();
    const retrieveSpy = jest
      .spyOn(client.charges, 'retrieve')
      .mockResolvedValue(
        sampleStripeChargeResponse(
          sampleStripeCharge({ id: 'ch_unmatched', customer: 'cus_unknown' })
        )
      );

    await processStripePaymentEventHook(
      sampleEarlyFraudWarningEvent({
        eventId: 'evt_unmatched',
        warningId: 'issfr_unmatched',
        charge: 'ch_unmatched',
      })
    );
    await processStripePaymentEventHook(
      sampleEarlyFraudWarningEvent({
        eventId: 'evt_malformed',
        warningId: 'issfr_malformed',
        charge: null,
      })
    );

    const fraudCases = await db
      .select()
      .from(stripe_early_fraud_warning_cases)
      .orderBy(stripe_early_fraud_warning_cases.stripe_early_fraud_warning_id);
    expect(fraudCases).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          stripe_early_fraud_warning_id: 'issfr_unmatched',
          owner_classification: 'unmatched',
          reason: 'No canonical customer owner matched; manual review required',
        }),
        expect.objectContaining({
          stripe_early_fraud_warning_id: 'issfr_malformed',
          stripe_charge_id: null,
          owner_classification: 'unmatched',
          reason: 'Warning does not identify a charge; manual review required',
        }),
      ])
    );
    expect(fraudCases.every(fraudCase => fraudCase.status === 'review_required')).toBe(true);
    expect(await db.select().from(stripe_early_fraud_warning_actions)).toHaveLength(0);
    expect(retrieveSpy).toHaveBeenCalledTimes(1);

    retrieveSpy.mockRestore();
  });

  test('radar.early_fraud_warning.created records retrieval failures as safe review cases', async () => {
    await cleanupDbForTest();
    const retrieveSpy = jest
      .spyOn(client.charges, 'retrieve')
      .mockRejectedValue(new Error('Temporary Stripe retrieval failure'));

    await processStripePaymentEventHook(
      sampleEarlyFraudWarningEvent({
        eventId: 'evt_retrieval_failed',
        warningId: 'issfr_retrieval_failed',
        charge: 'ch_retrieval_failed',
        paymentIntent: 'pi_retrieval_failed',
      })
    );

    const [fraudCase] = await db.select().from(stripe_early_fraud_warning_cases);
    expect(fraudCase).toEqual(
      expect.objectContaining({
        stripe_charge_id: 'ch_retrieval_failed',
        stripe_payment_intent_id: 'pi_retrieval_failed',
        stripe_customer_id: null,
        owner_classification: 'unmatched',
        status: 'review_required',
        reason: 'Charge context retrieval failed; manual review required',
        failure_context: 'Stripe charge retrieval failed during warning observation',
      })
    );
    expect(await db.select().from(stripe_early_fraud_warning_actions)).toHaveLength(0);
    expect(retrieveSpy).toHaveBeenCalledTimes(1);

    retrieveSpy.mockRestore();
  });

  test('charge.dispute.created persists the dispute case with the charge customer', async () => {
    await cleanupDbForTest();
    testUser = await insertTestUser();

    const kiloClawInvoice = {
      object: 'invoice',
      lines: {
        data: [{ pricing: { price_details: { price: CURRENT_KILOCLAW_STANDARD_PRICE_ID } } }],
      },
    } as unknown as Stripe.Invoice;
    const retrieveSpy = mockChargeInvoice(kiloClawInvoice, {
      customer: testUser.stripe_customer_id,
      payment_intent: 'pi_dispute_created_123',
    });

    const event: Stripe.Event = {
      ...baseStripeEvent(),
      id: 'evt_dispute_created_abuse',
      data: {
        object: sampleStripeDispute({
          id: 'dp_created_123',
          charge: 'ch_dispute_created_123',
        }),
        previous_attributes: {},
      },
      type: 'charge.dispute.created',
    };

    await processStripePaymentEventHook(event);

    const [disputeCase] = await db.select().from(stripe_dispute_cases);
    expect(disputeCase).toEqual(
      expect.objectContaining({
        stripe_dispute_id: 'dp_created_123',
        stripe_event_id: 'evt_dispute_created_abuse',
        stripe_charge_id: 'ch_dispute_created_123',
        stripe_payment_intent_id: 'pi_dispute_created_123',
        stripe_customer_id: testUser.stripe_customer_id,
        amount_minor_units: 2900,
        currency: 'usd',
        dispute_reason: 'fraudulent',
        stripe_status: 'warning_needs_response',
        owner_classification: StripeDisputeOwnerClassification.Personal,
        kilo_user_id: testUser.id,
        status: StripeDisputeCaseStatus.NeedsAction,
      })
    );

    retrieveSpy.mockRestore();
  });

  test('charge.dispute.created persists dispute case when charge enrichment fails', async () => {
    await cleanupDbForTest();

    const retrieveSpy = jest
      .spyOn(client.charges, 'retrieve')
      .mockRejectedValue(new Error('charge retrieve failed'));
    const event: Stripe.Event = {
      ...baseStripeEvent(),
      id: 'evt_dispute_created_enrichment_failed',
      data: {
        object: sampleStripeDispute({
          id: 'dp_created_enrichment_failed',
          charge: 'ch_dispute_enrichment_failed',
          payment_intent: 'pi_dispute_enrichment_failed',
          status: 'needs_response',
        }),
        previous_attributes: {},
      },
      type: 'charge.dispute.created',
    };

    await expect(processStripePaymentEventHook(event)).rejects.toThrow('charge retrieve failed');

    const [disputeCase] = await db.select().from(stripe_dispute_cases);
    expect(disputeCase).toEqual(
      expect.objectContaining({
        stripe_dispute_id: 'dp_created_enrichment_failed',
        stripe_event_id: 'evt_dispute_created_enrichment_failed',
        stripe_charge_id: 'ch_dispute_enrichment_failed',
        stripe_payment_intent_id: 'pi_dispute_enrichment_failed',
        stripe_customer_id: null,
        stripe_status: 'needs_response',
        owner_classification: StripeDisputeOwnerClassification.Unmatched,
        kilo_user_id: null,
        organization_id: null,
        status: StripeDisputeCaseStatus.ReviewRequired,
      })
    );

    retrieveSpy.mockRestore();
  });

  test('charge.dispute.closed updates an existing dispute case', async () => {
    await cleanupDbForTest();
    testUser = await insertTestUser();

    await db.insert(stripe_dispute_cases).values({
      stripe_dispute_id: 'dp_closed_123',
      stripe_event_id: 'evt_dispute_created_original',
      stripe_charge_id: 'ch_dispute_closed_123',
      stripe_customer_id: testUser.stripe_customer_id,
      owner_classification: StripeDisputeOwnerClassification.Personal,
      kilo_user_id: testUser.id,
      status: StripeDisputeCaseStatus.NeedsAction,
      status_reason: 'Canonical personal owner matched; admin action required',
      stripe_status: 'needs_response',
    });

    const retrieveSpy = jest.spyOn(client.charges, 'retrieve').mockResolvedValue(
      sampleStripeChargeResponse(
        sampleStripeCharge({
          id: 'ch_dispute_closed_123',
          customer: testUser.stripe_customer_id,
          payment_intent: 'pi_dispute_closed_123',
        })
      )
    );
    const event: Stripe.Event = {
      ...baseStripeEvent(),
      id: 'evt_dispute_closed',
      data: {
        object: sampleStripeDispute({
          id: 'dp_closed_123',
          charge: 'ch_dispute_closed_123',
          payment_intent: 'pi_dispute_closed_123',
          status: 'lost',
        }),
        previous_attributes: {},
      },
      type: 'charge.dispute.closed',
    };

    await processStripePaymentEventHook(event);

    const [disputeCase] = await db
      .select()
      .from(stripe_dispute_cases)
      .where(eq(stripe_dispute_cases.stripe_dispute_id, 'dp_closed_123'));
    expect(disputeCase).toEqual(
      expect.objectContaining({
        stripe_event_id: 'evt_dispute_closed',
        stripe_payment_intent_id: 'pi_dispute_closed_123',
        stripe_status: 'lost',
        status: StripeDisputeCaseStatus.Closed,
      })
    );

    retrieveSpy.mockRestore();
  });

  test('should handle missing user gracefully', async () => {
    mockStripePaymentMethod.customer = 'cus_nonexistent';

    const event: Stripe.Event = {
      ...baseStripeEvent(),
      data: {
        object: mockStripePaymentMethod,
        previous_attributes: {},
      },
      type: 'payment_method.attached',
    };

    await processStripePaymentEventHook(event);

    const paymentMethodExists = await db.query.payment_methods.findFirst({
      where: eq(payment_methods.stripe_id, mockStripePaymentMethod.id),
    });

    expect(paymentMethodExists).toBeUndefined();
  });

  test('should handle null customer gracefully', async () => {
    mockStripePaymentMethod.customer = null;

    const event: Stripe.Event = {
      ...baseStripeEvent(),
      data: {
        object: mockStripePaymentMethod,
        previous_attributes: {},
      },
      type: 'payment_method.attached',
    };

    await processStripePaymentEventHook(event);

    const paymentMethodExists = await db.query.payment_methods.findFirst({
      where: eq(payment_methods.stripe_id, mockStripePaymentMethod.id),
    });

    expect(paymentMethodExists).toBeUndefined();
  });

  test('charge.dispute.created enqueues sale reversal for matched charge', async () => {
    await cleanupDbForTest();
    testUser = await insertTestUser();

    await db.insert(user_affiliate_attributions).values({
      user_id: testUser.id,
      provider: 'impact',
      tracking_id: 'impact-click-123',
    });

    await db.insert(user_affiliate_events).values({
      user_id: testUser.id,
      provider: 'impact',
      event_type: 'sale',
      dedupe_key: 'affiliate:impact:sale:invoice-123',
      delivery_state: 'delivered',
      payload_json: {
        trackingId: 'impact-click-123',
        customerId: testUser.id,
        customerEmailHash: 'hashed-email',
        orderId: 'invoice-123',
        eventDate: '2026-04-09T10:00:00.000Z',
        amount: 29,
        currencyCode: 'usd',
        stripeChargeId: 'ch_dispute_123',
        impactActionId: '1000.2000.3000',
      },
      stripe_charge_id: 'ch_dispute_123',
      impact_action_id: '1000.2000.3000',
    });

    const retrieveSpy = await mockChargeRetrieveForKiloClaw(CURRENT_KILOCLAW_STANDARD_PRICE_ID);

    const event: Stripe.Event = {
      ...baseStripeEvent(),
      id: 'evt_dispute_created',
      type: 'charge.dispute.created',
      data: {
        object: sampleStripeDispute({
          id: 'dp_123',
          charge: 'ch_dispute_123',
        }),
        previous_attributes: {},
      },
    };

    await processStripePaymentEventHook(event);
    retrieveSpy.mockRestore();

    const reversalEvents = await db
      .select()
      .from(user_affiliate_events)
      .where(eq(user_affiliate_events.event_type, 'sale_reversal'));

    expect(reversalEvents).toHaveLength(1);
    expect(reversalEvents[0]).toMatchObject({
      user_id: testUser.id,
      parent_event_id: expect.any(String),
      delivery_state: 'queued',
      stripe_charge_id: 'ch_dispute_123',
      dedupe_key: 'affiliate:impact:sale_reversal:ch_dispute_123',
    });
    expect(reversalEvents[0]?.payload_json.disputeId).toBe('dp_123');
  });

  test('charge.dispute.created maps a metadata-resolved Kilo Pass partial dispute to its sale reversal', async () => {
    await cleanupDbForTest();
    testUser = await insertTestUser();

    await db.insert(user_affiliate_attributions).values({
      user_id: testUser.id,
      provider: 'impact',
      tracking_id: 'impact-click-123',
    });

    await db.insert(user_affiliate_events).values({
      user_id: testUser.id,
      provider: 'impact',
      event_type: 'sale',
      dedupe_key: 'affiliate:impact:sale:in_kilo_pass_metadata_dispute',
      delivery_state: 'delivered',
      payload_json: {
        trackingId: 'impact-click-123',
        customerId: testUser.id,
        customerEmailHash: 'hashed-email',
        orderId: 'in_kilo_pass_metadata_dispute',
        eventDate: '2026-04-09T10:00:00.000Z',
        amount: 29,
        currencyCode: 'usd',
        stripeChargeId: 'ch_kilo_pass_metadata_dispute',
        impactActionId: '1000.2000.3000',
      },
      stripe_charge_id: 'ch_kilo_pass_metadata_dispute',
      impact_action_id: '1000.2000.3000',
    });

    const kiloPassInvoice = {
      id: 'in_kilo_pass_metadata_dispute',
      object: 'invoice',
      parent: {
        subscription_details: {
          metadata: {
            type: 'kilo-pass',
            kiloUserId: testUser.id,
            tier: KiloPassTier.Tier19,
            cadence: KiloPassCadence.Monthly,
          },
        },
      },
      lines: { data: [] },
    } as unknown as Stripe.Invoice;
    const retrieveSpy = mockChargeInvoice(kiloPassInvoice);

    const event: Stripe.Event = {
      ...baseStripeEvent(),
      id: 'evt_dispute_kilo_pass_metadata_partial',
      type: 'charge.dispute.created',
      data: {
        object: sampleStripeDispute({
          id: 'dp_kilo_pass_metadata_partial',
          charge: 'ch_kilo_pass_metadata_dispute',
          amount: 900,
        }),
        previous_attributes: {},
      },
    };

    await processStripePaymentEventHook(event);
    retrieveSpy.mockRestore();

    const reversalEvents = await db
      .select()
      .from(user_affiliate_events)
      .where(eq(user_affiliate_events.event_type, 'sale_reversal'));

    expect(reversalEvents).toHaveLength(1);
    expect(reversalEvents[0]).toMatchObject({
      user_id: testUser.id,
      delivery_state: 'queued',
      stripe_charge_id: 'ch_kilo_pass_metadata_dispute',
      dedupe_key: 'affiliate:impact:sale_reversal:ch_kilo_pass_metadata_dispute',
    });
    expect(reversalEvents[0]?.payload_json.disputeId).toBe('dp_kilo_pass_metadata_partial');
  });

  test('charge.dispute.created marks applied Kilo Pass referral rewards for support review', async () => {
    await cleanupDbForTest();
    testUser = await insertTestUser();
    const invoiceId = 'in_kilo_pass_referral_dispute';
    const rewardId = await seedKiloPassReferralReward({
      userId: testUser.id,
      invoiceId,
      status: ImpactReferralRewardStatus.Applied,
    });
    const retrieveSpy = await mockChargeRetrieveForKiloPass(invoiceId, testUser.id);

    const event: Stripe.Event = {
      ...baseStripeEvent(),
      id: 'evt_dispute_kilo_pass_referral_reward',
      type: 'charge.dispute.created',
      data: {
        object: sampleStripeDispute({
          id: 'dp_kilo_pass_referral_reward',
          charge: 'ch_kilo_pass_referral_dispute',
        }),
        previous_attributes: {},
      },
    };

    await processStripePaymentEventHook(event);
    retrieveSpy.mockRestore();

    const reward = await db.query.impact_referral_rewards.findFirst({
      where: eq(impact_referral_rewards.id, rewardId),
    });
    expect(reward).toEqual(
      expect.objectContaining({
        status: ImpactReferralRewardStatus.ReviewRequired,
        review_reason: 'referral_payment_chargeback',
      })
    );
  });

  test('charge.refunded cancels pending Kilo Pass referral rewards by Stripe invoice identity', async () => {
    await cleanupDbForTest();
    testUser = await insertTestUser();
    const invoiceId = 'in_kilo_pass_referral_refund';
    const rewardId = await seedKiloPassReferralReward({
      userId: testUser.id,
      invoiceId,
      status: ImpactReferralRewardStatus.Pending,
    });
    const retrieveSpy = await mockChargeRetrieveForKiloPass(invoiceId, testUser.id);

    const event: Stripe.Event = {
      ...baseStripeEvent(),
      id: 'evt_refund_kilo_pass_referral_reward',
      type: 'charge.refunded',
      data: {
        object: {
          id: 'ch_kilo_pass_referral_refund',
          object: 'charge',
          amount_refunded: 1900,
          created: 1712743200,
          payment_intent: 'pi_invoice_context',
        } as unknown as Stripe.Charge,
        previous_attributes: {},
      },
    };

    await processStripePaymentEventHook(event);
    expect(retrieveSpy.payments).toHaveBeenCalledTimes(1);
    expect(retrieveSpy.charges).not.toHaveBeenCalled();
    retrieveSpy.mockRestore();

    const reward = await db.query.impact_referral_rewards.findFirst({
      where: eq(impact_referral_rewards.id, rewardId),
    });
    expect(reward).toEqual(
      expect.objectContaining({
        status: ImpactReferralRewardStatus.Canceled,
        review_reason: 'referral_payment_refund',
      })
    );
  });

  test('charge.updated fraud marking cancels earned Kilo Pass referral rewards by Stripe invoice identity', async () => {
    await cleanupDbForTest();
    testUser = await insertTestUser();
    const invoiceId = 'in_kilo_pass_referral_fraud';
    const rewardId = await seedKiloPassReferralReward({
      userId: testUser.id,
      invoiceId,
      status: ImpactReferralRewardStatus.Earned,
    });
    const retrieveSpy = await mockChargeRetrieveForKiloPass(invoiceId, testUser.id);

    const event: Stripe.Event = {
      ...baseStripeEvent(),
      id: 'evt_fraud_kilo_pass_referral_reward',
      type: 'charge.updated',
      data: {
        object: {
          id: 'ch_kilo_pass_referral_fraud',
          object: 'charge',
          created: 1712743200,
          payment_intent: 'pi_invoice_context',
          fraud_details: { stripe_report: 'fraudulent' },
        } as unknown as Stripe.Charge,
        previous_attributes: {},
      },
    };

    await processStripePaymentEventHook(event);
    expect(retrieveSpy.payments).toHaveBeenCalledTimes(1);
    expect(retrieveSpy.charges).not.toHaveBeenCalled();
    retrieveSpy.mockRestore();

    const reward = await db.query.impact_referral_rewards.findFirst({
      where: eq(impact_referral_rewards.id, rewardId),
    });
    expect(reward).toEqual(
      expect.objectContaining({
        status: ImpactReferralRewardStatus.Canceled,
        review_reason: 'referral_payment_fraud',
      })
    );
  });

  test('charge.dispute.created records personal Kilo Pass adverse payment and clears threshold', async () => {
    await cleanupDbForTest();
    testUser = await insertTestUser({ kilo_pass_threshold: 19_000_000 });
    const invoiceId = 'in_personal_kilo_pass_dispute_adverse';
    const stripeSubscriptionId = `sub_${crypto.randomUUID()}`;
    const chargeId = `ch_${crypto.randomUUID()}`;
    await seedPersonalKiloPassWebhookContext({
      userId: testUser.id,
      invoiceId,
      stripeSubscriptionId,
    });
    const invoice = personalKiloPassWebhookInvoice({
      invoiceId,
      stripeSubscriptionId,
      userId: testUser.id,
    });
    const provider = mockChargeInvoice(invoice, {
      customer: testUser.stripe_customer_id,
      payment_intent: 'pi_invoice_context',
    });
    const event: Stripe.Event = {
      ...baseStripeEvent(),
      id: 'evt_personal_kilo_pass_dispute_adverse',
      type: 'charge.dispute.created',
      data: {
        object: sampleStripeDispute({
          id: 'dp_personal_kilo_pass_dispute_adverse',
          charge: chargeId,
          status: 'needs_response',
        }),
        previous_attributes: {},
      },
    };
    try {
      await processStripePaymentEventHook(event);
      await processStripePaymentEventHook(event);

      const audits = await db
        .select()
        .from(kilo_pass_audit_log)
        .where(
          and(
            eq(kilo_pass_audit_log.stripe_invoice_id, invoiceId),
            eq(kilo_pass_audit_log.action, KiloPassAuditLogAction.StripeWebhookReceived)
          )
        );
      const adverse = audits.filter(audit => {
        const payload = audit.payload_json as Record<string, unknown>;
        return payload.adverseEvent === 'chargeback';
      });
      expect(adverse).toHaveLength(1);
      expect(adverse[0]).toMatchObject({
        kilo_user_id: testUser.id,
        stripe_invoice_id: invoiceId,
      });

      const userRow = await db.query.kilocode_users.findFirst({
        where: eq(kilocode_users.id, testUser.id),
      });
      expect(userRow?.kilo_pass_threshold).toBeNull();
    } finally {
      provider.mockRestore();
    }
  });

  test('charge.dispute.closed won restores the personal Kilo Pass threshold from the base issuance baseline', async () => {
    await cleanupDbForTest();
    testUser = await insertTestUser({
      kilo_pass_threshold: null,
      microdollars_used: 15_000_000,
      total_microdollars_acquired: 100_000_000,
    });
    const invoiceId = 'in_personal_kilo_pass_won_threshold_restore';
    const stripeSubscriptionId = `sub_${crypto.randomUUID()}`;
    const chargeId = `ch_${crypto.randomUUID()}`;
    await seedPersonalKiloPassBaseIssuance({
      userId: testUser.id,
      invoiceId,
      stripeSubscriptionId,
      baselineMicrodollarsUsed: 5_000_000,
      amountUsd: 19,
    });
    const invoice = personalKiloPassWebhookInvoice({
      invoiceId,
      stripeSubscriptionId,
      userId: testUser.id,
    });
    const provider = mockChargeInvoice(invoice, {
      customer: testUser.stripe_customer_id,
      payment_intent: 'pi_invoice_context',
    });
    const event: Stripe.Event = {
      ...baseStripeEvent(),
      id: 'evt_personal_kilo_pass_won_threshold_restore',
      type: 'charge.dispute.closed',
      data: {
        object: sampleStripeDispute({
          id: 'dp_personal_kilo_pass_won_threshold_restore',
          charge: chargeId,
          status: 'won',
        }),
        previous_attributes: {},
      },
    };
    try {
      await processStripePaymentEventHook(event);

      const userRow = await db.query.kilocode_users.findFirst({
        where: eq(kilocode_users.id, testUser.id),
      });
      expect(userRow?.kilo_pass_threshold).toBe(24_000_000);
    } finally {
      provider.mockRestore();
    }
  });

  test('charge.dispute.closed warning_closed restores the personal Kilo Pass threshold from the base issuance baseline', async () => {
    await cleanupDbForTest();
    testUser = await insertTestUser({
      kilo_pass_threshold: null,
      microdollars_used: 15_000_000,
      total_microdollars_acquired: 100_000_000,
    });
    const invoiceId = 'in_personal_kilo_pass_warning_closed_threshold_restore';
    const stripeSubscriptionId = `sub_${crypto.randomUUID()}`;
    const chargeId = `ch_${crypto.randomUUID()}`;
    await seedPersonalKiloPassBaseIssuance({
      userId: testUser.id,
      invoiceId,
      stripeSubscriptionId,
      baselineMicrodollarsUsed: 5_000_000,
      amountUsd: 19,
    });
    const invoice = personalKiloPassWebhookInvoice({
      invoiceId,
      stripeSubscriptionId,
      userId: testUser.id,
    });
    const provider = mockChargeInvoice(invoice, {
      customer: testUser.stripe_customer_id,
      payment_intent: 'pi_invoice_context',
    });
    const event: Stripe.Event = {
      ...baseStripeEvent(),
      id: 'evt_personal_kilo_pass_warning_closed_threshold_restore',
      type: 'charge.dispute.closed',
      data: {
        object: sampleStripeDispute({
          id: 'dp_personal_kilo_pass_warning_closed_threshold_restore',
          charge: chargeId,
          status: 'warning_closed',
        }),
        previous_attributes: {},
      },
    };
    try {
      await processStripePaymentEventHook(event);

      const userRow = await db.query.kilocode_users.findFirst({
        where: eq(kilocode_users.id, testUser.id),
      });
      expect(userRow?.kilo_pass_threshold).toBe(24_000_000);
    } finally {
      provider.mockRestore();
    }
  });

  test('charge.dispute.closed won does not restore the threshold after bonus-like credits were issued', async () => {
    await cleanupDbForTest();
    testUser = await insertTestUser({
      kilo_pass_threshold: null,
      total_microdollars_acquired: 100_000_000,
    });
    const invoiceId = 'in_personal_kilo_pass_won_with_bonus';
    const stripeSubscriptionId = `sub_${crypto.randomUUID()}`;
    const chargeId = `ch_${crypto.randomUUID()}`;
    await seedPersonalKiloPassBaseIssuance({
      userId: testUser.id,
      invoiceId,
      stripeSubscriptionId,
      baselineMicrodollarsUsed: 5_000_000,
      bonusKind: KiloPassIssuanceItemKind.Bonus,
    });
    const invoice = personalKiloPassWebhookInvoice({
      invoiceId,
      stripeSubscriptionId,
      userId: testUser.id,
    });
    const provider = mockChargeInvoice(invoice, {
      customer: testUser.stripe_customer_id,
      payment_intent: 'pi_invoice_context',
    });
    const event: Stripe.Event = {
      ...baseStripeEvent(),
      id: 'evt_personal_kilo_pass_won_with_bonus',
      type: 'charge.dispute.closed',
      data: {
        object: sampleStripeDispute({
          id: 'dp_personal_kilo_pass_won_with_bonus',
          charge: chargeId,
          status: 'won',
        }),
        previous_attributes: {},
      },
    };
    try {
      await processStripePaymentEventHook(event);

      const userRow = await db.query.kilocode_users.findFirst({
        where: eq(kilocode_users.id, testUser.id),
      });
      expect(userRow?.kilo_pass_threshold).toBeNull();
    } finally {
      provider.mockRestore();
    }
  });

  test('charge.dispute.closed won does not restore the threshold for a non-matching invoice', async () => {
    await cleanupDbForTest();
    testUser = await insertTestUser({
      kilo_pass_threshold: null,
      total_microdollars_acquired: 100_000_000,
    });
    const stripeSubscriptionId = `sub_${crypto.randomUUID()}`;
    const chargeId = `ch_${crypto.randomUUID()}`;
    await seedPersonalKiloPassBaseIssuance({
      userId: testUser.id,
      invoiceId: 'in_personal_kilo_pass_other_issuance',
      stripeSubscriptionId,
      baselineMicrodollarsUsed: 5_000_000,
    });
    const invoice = personalKiloPassWebhookInvoice({
      invoiceId: 'in_personal_kilo_pass_non_matching_invoice',
      stripeSubscriptionId,
      userId: testUser.id,
    });
    const provider = mockChargeInvoice(invoice, {
      customer: testUser.stripe_customer_id,
      payment_intent: 'pi_invoice_context',
    });
    const event: Stripe.Event = {
      ...baseStripeEvent(),
      id: 'evt_personal_kilo_pass_won_non_matching_invoice',
      type: 'charge.dispute.closed',
      data: {
        object: sampleStripeDispute({
          id: 'dp_personal_kilo_pass_won_non_matching_invoice',
          charge: chargeId,
          status: 'won',
        }),
        previous_attributes: {},
      },
    };
    try {
      await processStripePaymentEventHook(event);

      const userRow = await db.query.kilocode_users.findFirst({
        where: eq(kilocode_users.id, testUser.id),
      });
      expect(userRow?.kilo_pass_threshold).toBeNull();
    } finally {
      provider.mockRestore();
    }
  });

  test('charge.refunded records personal Kilo Pass adverse payment and clears threshold', async () => {
    await cleanupDbForTest();
    testUser = await insertTestUser({ kilo_pass_threshold: 19_000_000 });
    const invoiceId = 'in_personal_kilo_pass_refund_adverse';
    const stripeSubscriptionId = `sub_${crypto.randomUUID()}`;
    const chargeId = `ch_${crypto.randomUUID()}`;
    await seedPersonalKiloPassWebhookContext({
      userId: testUser.id,
      invoiceId,
      stripeSubscriptionId,
    });
    const invoice = personalKiloPassWebhookInvoice({
      invoiceId,
      stripeSubscriptionId,
      userId: testUser.id,
    });
    const provider = mockChargeInvoice(invoice, {
      customer: testUser.stripe_customer_id,
      payment_intent: 'pi_invoice_context',
    });
    const charge = sampleStripeCharge({
      id: chargeId,
      customer: testUser.stripe_customer_id,
      payment_intent: 'pi_invoice_context',
      amount: 1900,
      amount_refunded: 1900,
      refunded: true,
    });
    const event: Stripe.Event = {
      ...baseStripeEvent(),
      id: 'evt_personal_kilo_pass_refund_adverse',
      type: 'charge.refunded',
      data: { object: charge, previous_attributes: {} },
    };
    try {
      await processStripePaymentEventHook(event);

      const audits = await db
        .select()
        .from(kilo_pass_audit_log)
        .where(
          and(
            eq(kilo_pass_audit_log.stripe_invoice_id, invoiceId),
            eq(kilo_pass_audit_log.action, KiloPassAuditLogAction.StripeWebhookReceived)
          )
        );
      const adverse = audits.filter(audit => {
        const payload = audit.payload_json as Record<string, unknown>;
        return payload.adverseEvent === 'refund';
      });
      expect(adverse).toHaveLength(1);
      expect(adverse[0]?.payload_json).toMatchObject({ fullyRefunded: true });
      expect(adverse[0]?.kilo_user_id).toBe(testUser.id);

      const userRow = await db.query.kilocode_users.findFirst({
        where: eq(kilocode_users.id, testUser.id),
      });
      expect(userRow?.kilo_pass_threshold).toBeNull();
    } finally {
      provider.mockRestore();
    }
  });

  test('charge.updated fraud marking records personal Kilo Pass adverse payment and clears threshold', async () => {
    await cleanupDbForTest();
    testUser = await insertTestUser({ kilo_pass_threshold: 19_000_000 });
    const invoiceId = 'in_personal_kilo_pass_fraud_adverse';
    const stripeSubscriptionId = `sub_${crypto.randomUUID()}`;
    const chargeId = `ch_${crypto.randomUUID()}`;
    await seedPersonalKiloPassWebhookContext({
      userId: testUser.id,
      invoiceId,
      stripeSubscriptionId,
    });
    const invoice = personalKiloPassWebhookInvoice({
      invoiceId,
      stripeSubscriptionId,
      userId: testUser.id,
    });
    const provider = mockChargeInvoice(invoice, {
      customer: testUser.stripe_customer_id,
      payment_intent: 'pi_invoice_context',
    });
    const charge = sampleStripeCharge({
      id: chargeId,
      customer: testUser.stripe_customer_id,
      payment_intent: 'pi_invoice_context',
      amount: 1900,
      fraud_details: { stripe_report: 'fraudulent' },
    });
    const event: Stripe.Event = {
      ...baseStripeEvent(),
      id: 'evt_personal_kilo_pass_fraud_adverse',
      type: 'charge.updated',
      data: { object: charge, previous_attributes: {} },
    };
    try {
      await processStripePaymentEventHook(event);

      const audits = await db
        .select()
        .from(kilo_pass_audit_log)
        .where(
          and(
            eq(kilo_pass_audit_log.stripe_invoice_id, invoiceId),
            eq(kilo_pass_audit_log.action, KiloPassAuditLogAction.StripeWebhookReceived)
          )
        );
      const adverse = audits.filter(audit => {
        const payload = audit.payload_json as Record<string, unknown>;
        return payload.adverseEvent === 'fraud';
      });
      expect(adverse).toHaveLength(1);
      expect(adverse[0]?.kilo_user_id).toBe(testUser.id);

      const userRow = await db.query.kilocode_users.findFirst({
        where: eq(kilocode_users.id, testUser.id),
      });
      expect(userRow?.kilo_pass_threshold).toBeNull();
    } finally {
      provider.mockRestore();
    }
  });

  test('charge.dispute.created persists pending row for unmatched KiloClaw charge', async () => {
    await cleanupDbForTest();
    testUser = await insertTestUser();

    const retrieveSpy = await mockChargeRetrieveForKiloClaw(CURRENT_KILOCLAW_STANDARD_PRICE_ID);

    const event: Stripe.Event = {
      ...baseStripeEvent(),
      id: 'evt_dispute_unmatched',
      type: 'charge.dispute.created',
      data: {
        object: sampleStripeDispute({
          id: 'dp_unmatched',
          charge: 'ch_missing',
        }),
        previous_attributes: {},
      },
    };

    await processStripePaymentEventHook(event);
    retrieveSpy.mockRestore();

    const reversalEvents = await db
      .select()
      .from(user_affiliate_events)
      .where(eq(user_affiliate_events.event_type, 'sale_reversal'));
    const pendingRows = await db.select().from(pending_impact_sale_reversals);

    expect(reversalEvents).toHaveLength(0);
    expect(pendingRows).toHaveLength(1);
    expect(pendingRows[0]).toMatchObject({
      stripe_charge_id: 'ch_missing',
      dispute_id: 'dp_unmatched',
    });
  });

  test('charge.dispute.created does nothing when charge id is missing', async () => {
    await cleanupDbForTest();
    testUser = await insertTestUser();

    const event: Stripe.Event = {
      ...baseStripeEvent(),
      id: 'evt_dispute_missing_charge',
      type: 'charge.dispute.created',
      data: {
        object: sampleStripeDispute({
          id: 'dp_missing_charge',
          charge: '',
        }),
        previous_attributes: {},
      },
    };

    await processStripePaymentEventHook(event);

    const reversalEvents = await db
      .select()
      .from(user_affiliate_events)
      .where(eq(user_affiliate_events.event_type, 'sale_reversal'));

    expect(reversalEvents).toHaveLength(0);
  });

  test('charge.dispute.created skips legacy delivered sale without stored mapping', async () => {
    await cleanupDbForTest();
    testUser = await insertTestUser();

    await db.insert(user_affiliate_attributions).values({
      user_id: testUser.id,
      provider: 'impact',
      tracking_id: 'impact-click-123',
    });

    await db.insert(user_affiliate_events).values({
      user_id: testUser.id,
      provider: 'impact',
      event_type: 'sale',
      dedupe_key: 'affiliate:impact:sale:legacy-invoice-123',
      delivery_state: 'delivered',
      payload_json: {
        trackingId: 'impact-click-123',
        customerId: testUser.id,
        customerEmailHash: 'hashed-email',
        orderId: 'legacy-invoice-123',
        eventDate: '2026-04-09T10:00:00.000Z',
        amount: 29,
        currencyCode: 'usd',
        stripeChargeId: 'ch_legacy_missing_mapping',
      },
      stripe_charge_id: 'ch_legacy_missing_mapping',
    });

    const retrieveSpy = await mockChargeRetrieveForKiloClaw(CURRENT_KILOCLAW_STANDARD_PRICE_ID);

    const event: Stripe.Event = {
      ...baseStripeEvent(),
      id: 'evt_dispute_legacy',
      type: 'charge.dispute.created',
      data: {
        object: sampleStripeDispute({
          id: 'dp_legacy',
          charge: 'ch_legacy_missing_mapping',
        }),
        previous_attributes: {},
      },
    };

    await processStripePaymentEventHook(event);
    retrieveSpy.mockRestore();

    const reversalEvents = await db
      .select()
      .from(user_affiliate_events)
      .where(eq(user_affiliate_events.event_type, 'sale_reversal'));

    expect(reversalEvents).toHaveLength(0);
  });

  test('charge.dispute.created persists pending row for unmatched Kilo Pass invoice charge', async () => {
    await cleanupDbForTest();
    testUser = await insertTestUser();

    const kiloPassInvoice = {
      id: 'in_kilo_pass_pending',
      object: 'invoice',
      lines: {
        data: [
          { pricing: { price_details: { price: CURRENT_KILO_PASS_TIER_19_MONTHLY_PRICE_ID } } },
        ],
      },
    } as unknown as Stripe.Invoice;
    const retrieveSpy = mockChargeInvoice(kiloPassInvoice);

    const event: Stripe.Event = {
      ...baseStripeEvent(),
      id: 'evt_dispute_kilo_pass_pending',
      type: 'charge.dispute.created',
      data: {
        object: sampleStripeDispute({
          id: 'dp_kilo_pass_pending',
          charge: 'ch_kilo_pass_missing',
        }),
        previous_attributes: {},
      },
    };

    await processStripePaymentEventHook(event);

    const reversalEvents = await db
      .select()
      .from(user_affiliate_events)
      .where(eq(user_affiliate_events.event_type, 'sale_reversal'));
    const pendingRows = await db.select().from(pending_impact_sale_reversals);

    expect(reversalEvents).toHaveLength(0);
    expect(pendingRows).toHaveLength(1);
    expect(pendingRows[0]).toMatchObject({
      stripe_charge_id: 'ch_kilo_pass_missing',
      dispute_id: 'dp_kilo_pass_pending',
    });

    retrieveSpy.mockRestore();
  });

  test('charge.dispute.created dedupes duplicate pending Kilo Pass reversal intent', async () => {
    await cleanupDbForTest();
    testUser = await insertTestUser();

    const kiloPassInvoice = {
      id: 'in_kilo_pass_duplicate',
      object: 'invoice',
      lines: {
        data: [
          { pricing: { price_details: { price: CURRENT_KILO_PASS_TIER_19_MONTHLY_PRICE_ID } } },
        ],
      },
    } as unknown as Stripe.Invoice;
    const retrieveSpy = mockChargeInvoice(kiloPassInvoice);

    const firstEvent: Stripe.Event = {
      ...baseStripeEvent(),
      id: 'evt_dispute_kilo_pass_duplicate_first',
      type: 'charge.dispute.created',
      data: {
        object: sampleStripeDispute({
          id: 'dp_kilo_pass_duplicate_first',
          charge: 'ch_kilo_pass_duplicate',
        }),
        previous_attributes: {},
      },
    };
    const secondEvent: Stripe.Event = {
      ...baseStripeEvent(),
      id: 'evt_dispute_kilo_pass_duplicate_second',
      type: 'charge.dispute.created',
      data: {
        object: sampleStripeDispute({
          id: 'dp_kilo_pass_duplicate_second',
          charge: 'ch_kilo_pass_duplicate',
        }),
        previous_attributes: {},
      },
    };

    await processStripePaymentEventHook(firstEvent);
    await processStripePaymentEventHook(secondEvent);

    const reversalEvents = await db
      .select()
      .from(user_affiliate_events)
      .where(eq(user_affiliate_events.event_type, 'sale_reversal'));
    const pendingRows = await db.select().from(pending_impact_sale_reversals);

    expect(reversalEvents).toHaveLength(0);
    expect(pendingRows).toHaveLength(1);
    expect(pendingRows[0]).toMatchObject({
      stripe_charge_id: 'ch_kilo_pass_duplicate',
      dispute_id: 'dp_kilo_pass_duplicate_first',
    });

    retrieveSpy.mockRestore();
  });

  test('duplicate deferred Kilo Pass disputes materialize one reversal after sale identity is recoverable', async () => {
    await cleanupDbForTest();
    testUser = await insertTestUser();

    const kiloPassInvoice = {
      id: 'in_kilo_pass_deferred_materialization',
      object: 'invoice',
      parent: {
        subscription_details: {
          metadata: {
            type: 'kilo-pass',
            kiloUserId: testUser.id,
            tier: KiloPassTier.Tier19,
            cadence: KiloPassCadence.Monthly,
          },
        },
      },
      lines: { data: [] },
    } as unknown as Stripe.Invoice;
    const retrieveSpy = mockChargeInvoice(kiloPassInvoice);

    const firstEvent: Stripe.Event = {
      ...baseStripeEvent(),
      id: 'evt_dispute_kilo_pass_deferred_first',
      type: 'charge.dispute.created',
      data: {
        object: sampleStripeDispute({
          id: 'dp_kilo_pass_deferred_first',
          charge: 'ch_kilo_pass_deferred_materialization',
        }),
        previous_attributes: {},
      },
    };
    const duplicateEvent: Stripe.Event = {
      ...baseStripeEvent(),
      id: 'evt_dispute_kilo_pass_deferred_duplicate',
      type: 'charge.dispute.created',
      data: {
        object: sampleStripeDispute({
          id: 'dp_kilo_pass_deferred_duplicate',
          charge: 'ch_kilo_pass_deferred_materialization',
        }),
        previous_attributes: {},
      },
    };

    await processStripePaymentEventHook(firstEvent);
    await processStripePaymentEventHook(duplicateEvent);

    await db.insert(user_affiliate_events).values({
      user_id: testUser.id,
      provider: 'impact',
      event_type: 'sale',
      dedupe_key: 'affiliate:impact:sale:in_kilo_pass_deferred_materialization',
      delivery_state: 'delivered',
      payload_json: {
        trackingId: 'impact-click-123',
        customerId: testUser.id,
        customerEmailHash: 'hashed-email',
        orderId: 'in_kilo_pass_deferred_materialization',
        eventDate: '2026-04-09T10:00:00.000Z',
        amount: 29,
        currencyCode: 'usd',
        stripeChargeId: 'ch_kilo_pass_deferred_materialization',
        impactActionId: '1000.2000.3000',
      },
      stripe_charge_id: 'ch_kilo_pass_deferred_materialization',
    });

    const { dispatchQueuedAffiliateEvents } = await import('@/lib/impact/affiliate-events');
    await dispatchQueuedAffiliateEvents();

    const pendingRows = await db.select().from(pending_impact_sale_reversals);
    const reversalEvents = await db
      .select()
      .from(user_affiliate_events)
      .where(eq(user_affiliate_events.event_type, 'sale_reversal'));

    expect(pendingRows).toHaveLength(0);
    expect(reversalEvents).toHaveLength(1);
    expect(reversalEvents[0]).toMatchObject({
      parent_event_id: expect.any(String),
      stripe_charge_id: 'ch_kilo_pass_deferred_materialization',
      dedupe_key: 'affiliate:impact:sale_reversal:ch_kilo_pass_deferred_materialization',
    });
    expect(reversalEvents[0]?.payload_json.disputeId).toBe('dp_kilo_pass_deferred_first');

    retrieveSpy.mockRestore();
  });

  test('charge.dispute.closed won resolution does not auto-restore a reversed affiliate commission', async () => {
    await cleanupDbForTest();
    testUser = await insertTestUser();

    await db.insert(user_affiliate_events).values({
      user_id: testUser.id,
      provider: 'impact',
      event_type: 'sale_reversal',
      dedupe_key: 'affiliate:impact:sale_reversal:ch_kilo_pass_won_dispute',
      delivery_state: 'delivered',
      payload_json: {
        trackingId: 'impact-click-123',
        customerId: testUser.id,
        customerEmailHash: 'hashed-email',
        orderId: 'in_kilo_pass_won_dispute',
        eventDate: '2026-04-10T10:00:00.000Z',
        amount: 29,
        currencyCode: 'usd',
        stripeChargeId: 'ch_kilo_pass_won_dispute',
        impactActionId: '1000.2000.3000',
        disputeId: 'dp_kilo_pass_won_dispute',
      },
      stripe_charge_id: 'ch_kilo_pass_won_dispute',
      impact_action_id: '1000.2000.3000',
    });

    const retrieveSpy = jest.spyOn(client.charges, 'retrieve').mockResolvedValue(
      sampleStripeChargeResponse(
        sampleStripeCharge({
          id: 'ch_kilo_pass_won_dispute',
          customer: testUser.stripe_customer_id,
        })
      )
    );

    const event: Stripe.Event = {
      ...baseStripeEvent(),
      id: 'evt_dispute_kilo_pass_won_resolution',
      type: 'charge.dispute.closed',
      data: {
        object: sampleStripeDispute({
          id: 'dp_kilo_pass_won_dispute',
          charge: 'ch_kilo_pass_won_dispute',
          status: 'won',
        }),
        previous_attributes: {},
      },
    };

    await processStripePaymentEventHook(event);

    const affiliateEvents = await db.select().from(user_affiliate_events);
    const pendingRows = await db.select().from(pending_impact_sale_reversals);

    expect(affiliateEvents).toHaveLength(1);
    expect(affiliateEvents[0]).toMatchObject({
      event_type: 'sale_reversal',
      delivery_state: 'delivered',
      dedupe_key: 'affiliate:impact:sale_reversal:ch_kilo_pass_won_dispute',
    });
    expect(pendingRows).toHaveLength(0);

    retrieveSpy.mockRestore();
  });

  test('charge.dispute.created skips unrelated invoice charge disputes', async () => {
    await cleanupDbForTest();
    testUser = await insertTestUser();

    const unrelatedInvoice = {
      id: 'in_unrelated_dispute',
      object: 'invoice',
      lines: {
        data: [{ pricing: { price_details: { price: 'price_unrelated_dispute' } } }],
      },
    } as unknown as Stripe.Invoice;
    const retrieveSpy = mockChargeInvoice(unrelatedInvoice);

    const event: Stripe.Event = {
      ...baseStripeEvent(),
      id: 'evt_dispute_unrelated_invoice',
      type: 'charge.dispute.created',
      data: {
        object: sampleStripeDispute({
          id: 'dp_unrelated_invoice',
          charge: 'ch_unrelated_invoice',
        }),
        previous_attributes: {},
      },
    };

    await processStripePaymentEventHook(event);

    const reversalEvents = await db
      .select()
      .from(user_affiliate_events)
      .where(eq(user_affiliate_events.event_type, 'sale_reversal'));
    const pendingRows = await db.select().from(pending_impact_sale_reversals);

    expect(reversalEvents).toHaveLength(0);
    expect(pendingRows).toHaveLength(0);

    retrieveSpy.mockRestore();
  });

  test('charge.dispute.created skips charge disputes without an eligible invoice', async () => {
    await cleanupDbForTest();
    testUser = await insertTestUser();

    const retrieveSpy = mockChargeInvoice(null);

    const event: Stripe.Event = {
      ...baseStripeEvent(),
      id: 'evt_dispute_without_invoice',
      type: 'charge.dispute.created',
      data: {
        object: sampleStripeDispute({
          id: 'dp_without_invoice',
          charge: 'ch_without_invoice',
        }),
        previous_attributes: {},
      },
    };

    await processStripePaymentEventHook(event);

    const reversalEvents = await db
      .select()
      .from(user_affiliate_events)
      .where(eq(user_affiliate_events.event_type, 'sale_reversal'));
    const pendingRows = await db.select().from(pending_impact_sale_reversals);

    expect(reversalEvents).toHaveLength(0);
    expect(pendingRows).toHaveLength(0);

    retrieveSpy.mockRestore();
  });

  test('charge.dispute.created propagates errors from Stripe so the webhook retries', async () => {
    await cleanupDbForTest();
    testUser = await insertTestUser();

    const retrieveSpy = jest
      .spyOn(client.charges, 'retrieve')
      .mockRejectedValue(new Error('Stripe API unavailable'));

    const event: Stripe.Event = {
      ...baseStripeEvent(),
      id: 'evt_dispute_stripe_err',
      type: 'charge.dispute.created',
      data: {
        object: sampleStripeDispute({
          id: 'dp_stripe_err',
          charge: 'ch_stripe_err',
        }),
        previous_attributes: {},
      },
    };

    await expect(processStripePaymentEventHook(event)).rejects.toThrow('Stripe API unavailable');

    const pendingRows = await db.select().from(pending_impact_sale_reversals);
    expect(pendingRows).toHaveLength(0);

    retrieveSpy.mockRestore();
  });

  describe('subscription_schedule.* (Kilo Pass scheduled changes)', () => {
    test('subscription_schedule.updated does not issue remaining base credits', async () => {
      const stripeSubscriptionId = `sub_kilo_pass_yearly_${Math.random()}`;
      const scheduleId = `sub_sched_${Math.random()}`;
      const scheduledChangeId = crypto.randomUUID();

      const startedAt = '2026-01-01T00:00:00.000Z';
      const effectiveAt = '2026-04-01T00:00:00.000Z';

      await db.insert(kilo_pass_subscriptions).values({
        kilo_user_id: testUser.id,
        provider_subscription_id: stripeSubscriptionId,
        stripe_subscription_id: stripeSubscriptionId,
        tier: KiloPassTier.Tier49,
        cadence: KiloPassCadence.Yearly,
        status: 'active',
        cancel_at_period_end: false,
        started_at: startedAt,
        ended_at: null,
        current_streak_months: 0,
        next_yearly_issue_at: '2026-02-01T00:00:00.000Z',
      });

      await db.insert(kilo_pass_scheduled_changes).values({
        id: scheduledChangeId,
        kilo_user_id: testUser.id,
        stripe_subscription_id: stripeSubscriptionId,
        from_tier: KiloPassTier.Tier49,
        from_cadence: KiloPassCadence.Yearly,
        to_tier: KiloPassTier.Tier49,
        to_cadence: KiloPassCadence.Monthly,
        stripe_schedule_id: scheduleId,
        effective_at: effectiveAt,
        status: KiloPassScheduledChangeStatus.NotStarted,
      });

      const event: Stripe.Event = {
        ...baseStripeEvent(),
        id: `evt_sched_updated_${Math.random()}`,
        type: 'subscription_schedule.updated',
        data: {
          object: {
            id: scheduleId,
            status: KiloPassScheduledChangeStatus.NotStarted,
          } as unknown as Stripe.SubscriptionSchedule,
          previous_attributes: {},
        },
      };

      await processStripePaymentEventHook(event);

      const updatedRow = await db.query.kilo_pass_scheduled_changes.findFirst({
        where: eq(kilo_pass_scheduled_changes.id, scheduledChangeId),
      });
      expect(updatedRow?.status).toBe(KiloPassScheduledChangeStatus.NotStarted);

      const syntheticInvoiceId = `kilo-pass-yearly-remaining:${scheduledChangeId}`;
      const creditTx = await db.query.credit_transactions.findFirst({
        where: eq(credit_transactions.stripe_payment_id, syntheticInvoiceId),
      });

      // `subscription_schedule.updated` should NOT issue credits. Remaining base credits are issued
      // (if applicable) by the `invoice.paid` Kilo Pass handler when a schedule change invoice is paid.
      expect(creditTx).toBeUndefined();
    });

    test('subscription_schedule.updated (status=released) soft-deletes the scheduled change row', async () => {
      const stripeSubscriptionId = `sub_kilo_pass_release_${Math.random()}`;
      const scheduleId = `sub_sched_release_${Math.random()}`;
      const scheduledChangeId = crypto.randomUUID();

      await db.insert(kilo_pass_subscriptions).values({
        kilo_user_id: testUser.id,
        provider_subscription_id: stripeSubscriptionId,
        stripe_subscription_id: stripeSubscriptionId,
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
        status: 'active',
        cancel_at_period_end: false,
        started_at: '2026-01-01T00:00:00.000Z',
        ended_at: null,
        current_streak_months: 0,
        next_yearly_issue_at: null,
      });

      await db.insert(kilo_pass_scheduled_changes).values({
        id: scheduledChangeId,
        kilo_user_id: testUser.id,
        stripe_subscription_id: stripeSubscriptionId,
        from_tier: KiloPassTier.Tier19,
        from_cadence: KiloPassCadence.Monthly,
        to_tier: KiloPassTier.Tier49,
        to_cadence: KiloPassCadence.Yearly,
        stripe_schedule_id: scheduleId,
        effective_at: '2099-02-01T00:00:00.000Z',
        status: KiloPassScheduledChangeStatus.NotStarted,
      });

      const event: Stripe.Event = {
        ...baseStripeEvent(),
        id: `evt_sched_released_${Math.random()}`,
        type: 'subscription_schedule.updated',
        data: {
          object: {
            id: scheduleId,
            status: KiloPassScheduledChangeStatus.Released,
          } as unknown as Stripe.SubscriptionSchedule,
          previous_attributes: {},
        },
      };

      await processStripePaymentEventHook(event);

      const updatedRow = await db.query.kilo_pass_scheduled_changes.findFirst({
        where: eq(kilo_pass_scheduled_changes.id, scheduledChangeId),
      });
      expect(updatedRow).toBeTruthy();
      expect(updatedRow?.status).toBe(KiloPassScheduledChangeStatus.Released);
      expect(updatedRow?.deleted_at).not.toBeNull();

      const auditLog = await db.query.kilo_pass_audit_log.findFirst({
        where: eq(kilo_pass_audit_log.stripe_event_id, event.id),
      });
      expect(auditLog?.stripe_subscription_id).toBe(stripeSubscriptionId);
      expect(auditLog?.payload_json).toEqual(
        expect.objectContaining({
          scheduleId,
          scheduledChangeId,
          scheduleStatus: KiloPassScheduledChangeStatus.Released,
          effectiveAt: '2099-02-01T00:00:00.000Z',
          unexpectedPreEffectiveRelease: true,
        })
      );
    });

    test('subscription_schedule.updated (status=canceled) soft-deletes the scheduled change row', async () => {
      const stripeSubscriptionId = `sub_kilo_pass_cancel_${Math.random()}`;
      const scheduleId = `sub_sched_cancel_${Math.random()}`;
      const scheduledChangeId = crypto.randomUUID();

      await db.insert(kilo_pass_subscriptions).values({
        kilo_user_id: testUser.id,
        provider_subscription_id: stripeSubscriptionId,
        stripe_subscription_id: stripeSubscriptionId,
        tier: KiloPassTier.Tier49,
        cadence: KiloPassCadence.Monthly,
        status: 'active',
        cancel_at_period_end: false,
        started_at: '2026-01-01T00:00:00.000Z',
        ended_at: null,
        current_streak_months: 0,
        next_yearly_issue_at: null,
      });

      await db.insert(kilo_pass_scheduled_changes).values({
        id: scheduledChangeId,
        kilo_user_id: testUser.id,
        stripe_subscription_id: stripeSubscriptionId,
        from_tier: KiloPassTier.Tier49,
        from_cadence: KiloPassCadence.Monthly,
        to_tier: KiloPassTier.Tier49,
        to_cadence: KiloPassCadence.Yearly,
        stripe_schedule_id: scheduleId,
        effective_at: '2026-02-01T00:00:00.000Z',
        status: KiloPassScheduledChangeStatus.NotStarted,
      });

      const event: Stripe.Event = {
        ...baseStripeEvent(),
        id: `evt_sched_canceled_${Math.random()}`,
        type: 'subscription_schedule.updated',
        data: {
          object: {
            id: scheduleId,
            status: KiloPassScheduledChangeStatus.Canceled,
          } as unknown as Stripe.SubscriptionSchedule,
          previous_attributes: {},
        },
      };

      await processStripePaymentEventHook(event);

      const updatedRow = await db.query.kilo_pass_scheduled_changes.findFirst({
        where: eq(kilo_pass_scheduled_changes.id, scheduledChangeId),
      });
      expect(updatedRow).toBeTruthy();
      expect(updatedRow?.status).toBe(KiloPassScheduledChangeStatus.Canceled);
      expect(updatedRow?.deleted_at).not.toBeNull();
    });

    test('subscription_schedule.updated does not regress terminal status on out-of-order events', async () => {
      const stripeSubscriptionId = `sub_kilo_pass_terminal_regress_${Math.random()}`;
      const scheduleId = `sub_sched_terminal_regress_${Math.random()}`;
      const scheduledChangeId = crypto.randomUUID();

      await db.insert(kilo_pass_subscriptions).values({
        kilo_user_id: testUser.id,
        provider_subscription_id: stripeSubscriptionId,
        stripe_subscription_id: stripeSubscriptionId,
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
        status: 'active',
        cancel_at_period_end: false,
        started_at: '2026-01-01T00:00:00.000Z',
        ended_at: null,
        current_streak_months: 0,
        next_yearly_issue_at: null,
      });

      await db.insert(kilo_pass_scheduled_changes).values({
        id: scheduledChangeId,
        kilo_user_id: testUser.id,
        stripe_subscription_id: stripeSubscriptionId,
        from_tier: KiloPassTier.Tier19,
        from_cadence: KiloPassCadence.Monthly,
        to_tier: KiloPassTier.Tier49,
        to_cadence: KiloPassCadence.Yearly,
        stripe_schedule_id: scheduleId,
        effective_at: '2026-02-01T00:00:00.000Z',
        status: KiloPassScheduledChangeStatus.NotStarted,
      });

      const releasedEvent: Stripe.Event = {
        ...baseStripeEvent(),
        id: `evt_sched_terminal_released_${Math.random()}`,
        type: 'subscription_schedule.updated',
        data: {
          object: {
            id: scheduleId,
            status: KiloPassScheduledChangeStatus.Released,
          } as unknown as Stripe.SubscriptionSchedule,
          previous_attributes: {},
        },
      };

      await processStripePaymentEventHook(releasedEvent);

      const afterReleased = await db.query.kilo_pass_scheduled_changes.findFirst({
        where: eq(kilo_pass_scheduled_changes.id, scheduledChangeId),
      });
      expect(afterReleased).toBeTruthy();
      expect(afterReleased?.status).toBe(KiloPassScheduledChangeStatus.Released);
      expect(afterReleased?.deleted_at).not.toBeNull();

      // Out-of-order retry delivery: Stripe may send older statuses after terminal ones.
      const notStartedEvent: Stripe.Event = {
        ...baseStripeEvent(),
        id: `evt_sched_terminal_not_started_${Math.random()}`,
        type: 'subscription_schedule.updated',
        data: {
          object: {
            id: scheduleId,
            status: KiloPassScheduledChangeStatus.NotStarted,
          } as unknown as Stripe.SubscriptionSchedule,
          previous_attributes: {},
        },
      };

      await processStripePaymentEventHook(notStartedEvent);

      const afterOutOfOrder = await db.query.kilo_pass_scheduled_changes.findFirst({
        where: eq(kilo_pass_scheduled_changes.id, scheduledChangeId),
      });

      expect(afterOutOfOrder).toBeTruthy();
      expect(afterOutOfOrder?.status).toBe(KiloPassScheduledChangeStatus.Released);
      expect(afterOutOfOrder?.deleted_at).toBe(afterReleased?.deleted_at);
    });

    test.each([
      ['subscription_schedule.canceled', KiloPassScheduledChangeStatus.Canceled],
      ['subscription_schedule.aborted', KiloPassScheduledChangeStatus.Canceled],
      ['subscription_schedule.released', KiloPassScheduledChangeStatus.Released],
      ['subscription_schedule.completed', KiloPassScheduledChangeStatus.Completed],
    ] as const)(
      '%s soft-deletes the scheduled change row and audits the event type',
      async (eventType, scheduleStatus) => {
        const stripeSubscriptionId = `sub_kilo_pass_lifecycle_${Math.random()}`;
        const scheduleId = `sub_sched_lifecycle_${Math.random()}`;
        const scheduledChangeId = crypto.randomUUID();

        await db.insert(kilo_pass_subscriptions).values({
          kilo_user_id: testUser.id,
          provider_subscription_id: stripeSubscriptionId,
          stripe_subscription_id: stripeSubscriptionId,
          tier: KiloPassTier.Tier19,
          cadence: KiloPassCadence.Monthly,
          status: 'active',
          cancel_at_period_end: false,
          started_at: '2026-01-01T00:00:00.000Z',
          ended_at: null,
          current_streak_months: 0,
          next_yearly_issue_at: null,
        });

        await db.insert(kilo_pass_scheduled_changes).values({
          id: scheduledChangeId,
          kilo_user_id: testUser.id,
          stripe_subscription_id: stripeSubscriptionId,
          from_tier: KiloPassTier.Tier19,
          from_cadence: KiloPassCadence.Monthly,
          to_tier: KiloPassTier.Tier49,
          to_cadence: KiloPassCadence.Yearly,
          stripe_schedule_id: scheduleId,
          effective_at: '2099-02-01T00:00:00.000Z',
          status: KiloPassScheduledChangeStatus.NotStarted,
        });

        const event: Stripe.Event = {
          ...baseStripeEvent(),
          id: `evt_sched_lifecycle_${Math.random()}`,
          type: eventType,
          data: {
            object: {
              id: scheduleId,
              status: scheduleStatus,
            } as unknown as Stripe.SubscriptionSchedule,
            previous_attributes: {},
          },
        };

        await processStripePaymentEventHook(event);

        const updatedRow = await db.query.kilo_pass_scheduled_changes.findFirst({
          where: eq(kilo_pass_scheduled_changes.id, scheduledChangeId),
        });
        expect(updatedRow).toBeTruthy();
        expect(updatedRow?.status).toBe(scheduleStatus);
        expect(updatedRow?.deleted_at).not.toBeNull();

        const auditLog = await db.query.kilo_pass_audit_log.findFirst({
          where: eq(kilo_pass_audit_log.stripe_event_id, event.id),
        });
        expect(auditLog?.payload_json).toEqual(
          expect.objectContaining({
            type: eventType,
            scheduleId,
            scheduledChangeId,
            scheduleStatus,
            softDeleted: true,
          })
        );
      }
    );
  });
});

describe('processStripePaymentEventHook bouncer credit events', () => {
  let testUser: User;

  beforeEach(async () => {
    jest.restoreAllMocks();
    await cleanupDbForTest();
    testUser = await insertTestUser();
    jest.spyOn(client.invoicePayments, 'list').mockResolvedValue({
      object: 'list',
      data: [],
      has_more: false,
      url: '/v1/invoice_payments',
      lastResponse: { headers: {}, requestId: 'req_no_invoice', statusCode: 200 },
    });
  });

  test('charge.succeeded reports a standalone charge once, with the payer and card', async () => {
    const charge = sampleStripeCharge({
      id: 'ch_bouncer_ok',
      amount: 2500,
      customer: testUser.stripe_customer_id,
      payment_intent: {
        id: 'pi_bouncer_ok',
        metadata: { type: 'not-a-known-flow' },
      } as unknown as Stripe.PaymentIntent,
      payment_method_details: {
        card: { fingerprint: 'fp_ok' },
      } as unknown as Stripe.Charge.PaymentMethodDetails,
    });
    const event = {
      ...baseStripeEvent(),
      id: 'evt_bouncer_ok',
      type: 'charge.succeeded',
      data: { object: charge },
    } as unknown as Stripe.Event;

    await processStripePaymentEventHook(event);

    const rows = await db.select().from(bouncer_credit_event_outbox);
    expect(rows).toHaveLength(1);
    expect(rows[0].event_type).toBe('charge.succeeded');
    expect(rows[0].event_id).toBe('evt_bouncer_ok');
    expect(rows[0].user_id).toBe(testUser.id);
    expect(rows[0].payload).toEqual(
      expect.objectContaining({
        type: 'charge.succeeded',
        eventId: 'evt_bouncer_ok',
        userId: testUser.id,
        cardFingerprint: 'fp_ok',
        amountCents: 2500,
      })
    );
    expect(rows[0].payload.orgId).toBeUndefined();
  });

  test.each([
    {
      kind: 'subscription',
      details: { parent: { subscription_details: { metadata: {} } } },
      reported: 0,
    },
    { kind: 'auto top-up', details: { metadata: { type: 'auto-topup' } }, reported: 0 },
    { kind: 'Checkout top-up', details: { parent: null, metadata: {} }, reported: 1 },
  ])('charge.succeeded reports $reported events for a $kind invoice', async testCase => {
    const charge = sampleStripeCharge({
      id: 'ch_bouncer_invoiced',
      amount: 2500,
      customer: testUser.stripe_customer_id,
      payment_intent: {
        id: 'pi_bouncer_invoiced',
        metadata: { type: 'not-a-known-flow' },
      } as unknown as Stripe.PaymentIntent,
    });
    jest.mocked(client.invoicePayments.list).mockResolvedValue({
      object: 'list',
      data: [
        {
          id: 'inpay_bouncer_invoiced',
          invoice: { id: 'in_bouncer_invoiced', object: 'invoice', ...testCase.details },
          status: 'paid',
          payment: { type: 'payment_intent', payment_intent: 'pi_bouncer_invoiced' },
        },
      ],
      has_more: false,
      url: '/v1/invoice_payments',
      lastResponse: { headers: {}, requestId: 'req_bouncer_invoice', statusCode: 200 },
    } as unknown as Stripe.Response<Stripe.ApiList<Stripe.InvoicePayment>>);
    const event = {
      ...baseStripeEvent(),
      id: 'evt_bouncer_invoiced',
      type: 'charge.succeeded',
      data: { object: charge },
    } as unknown as Stripe.Event;

    await processStripePaymentEventHook(event);

    const rows = await db.select().from(bouncer_credit_event_outbox);
    expect(rows).toHaveLength(testCase.reported);
  });

  test('charge.failed reports the failing payer', async () => {
    const retrieveSpy = jest
      .spyOn(client.charges, 'retrieve')
      .mockRejectedValue(new Error('unexpected retrieve'));
    const charge = sampleStripeCharge({
      id: 'ch_bouncer_failed',
      customer: testUser.stripe_customer_id,
      payment_method_details: {
        card: { fingerprint: 'fp_failed' },
      } as unknown as Stripe.Charge.PaymentMethodDetails,
    });
    const event = {
      ...baseStripeEvent(),
      id: 'evt_bouncer_failed',
      type: 'charge.failed',
      data: { object: charge },
    } as unknown as Stripe.Event;

    await processStripePaymentEventHook(event);

    const rows = await db.select().from(bouncer_credit_event_outbox);
    expect(rows).toHaveLength(1);
    expect(rows[0].event_type).toBe('charge.failed');
    expect(rows[0].event_id).toBe('charge:ch_bouncer_failed');
    expect(rows[0].user_id).toBe(testUser.id);
    // The payload is the charge itself, so no second read can add a fingerprint.
    expect(retrieveSpy).not.toHaveBeenCalled();
    expect(rows[0].payload).toEqual(
      expect.objectContaining({
        type: 'charge.failed',
        eventId: 'charge:ch_bouncer_failed',
        userId: testUser.id,
        cardFingerprint: 'fp_failed',
      })
    );
  });

  test.each([
    {
      field: 'failure_code',
      key: 'failure_code',
      overrides: { failure_code: 'authentication_required' },
    },
    {
      field: 'outcome.reason authentication_required',
      key: 'outcome_reason_authentication_required',
      overrides: {
        outcome: { reason: 'authentication_required' } as unknown as Stripe.Charge.Outcome,
      },
    },
    {
      field: 'outcome.reason authentication_failed',
      key: 'outcome_reason_authentication_failed',
      overrides: {
        outcome: { reason: 'authentication_failed' } as unknown as Stripe.Charge.Outcome,
      },
    },
  ])(
    'a charge failed by authentication ($field) is not reported as a declined card',
    async scenario => {
      const charge = sampleStripeCharge({
        id: `ch_bouncer_auth_${scenario.key}`,
        customer: testUser.stripe_customer_id,
        ...scenario.overrides,
      });
      const event = {
        ...baseStripeEvent(),
        id: `evt_bouncer_auth_charge_${scenario.key}`,
        type: 'charge.failed',
        data: { object: charge },
      } as unknown as Stripe.Event;

      await processStripePaymentEventHook(event);

      const rows = await db.select().from(bouncer_credit_event_outbox);
      expect(rows).toHaveLength(0);
    }
  );

  test('payment_intent.payment_failed reports the decline with the card read from its charge', async () => {
    const retrieveSpy = jest.spyOn(client.charges, 'retrieve').mockResolvedValue(
      sampleStripeChargeResponse(
        sampleStripeCharge({
          id: 'ch_bouncer_pi_failed',
          customer: testUser.stripe_customer_id,
          payment_method_details: {
            card: { fingerprint: 'fp_pi_failed' },
          } as unknown as Stripe.Charge.PaymentMethodDetails,
        })
      )
    );
    const event = {
      ...baseStripeEvent(),
      id: 'evt_bouncer_pi_failed',
      type: 'payment_intent.payment_failed',
      data: {
        object: {
          id: 'pi_bouncer_failed',
          object: 'payment_intent',
          customer: testUser.stripe_customer_id,
          latest_charge: 'ch_bouncer_pi_failed',
          metadata: {},
        },
      },
    } as unknown as Stripe.Event;

    await processStripePaymentEventHook(event);

    const rows = await db.select().from(bouncer_credit_event_outbox);
    expect(rows).toHaveLength(1);
    expect(rows[0].event_type).toBe('charge.failed');
    expect(rows[0].event_id).toBe('charge:ch_bouncer_pi_failed');
    expect(retrieveSpy).toHaveBeenCalledWith('ch_bouncer_pi_failed');
    expect(rows[0].payload).toEqual(
      expect.objectContaining({
        type: 'charge.failed',
        eventId: 'charge:ch_bouncer_pi_failed',
        userId: testUser.id,
        cardFingerprint: 'fp_pi_failed',
      })
    );
  });

  test('one declined charge counts once when both of its events arrive', async () => {
    jest.spyOn(client.charges, 'retrieve').mockResolvedValue(
      sampleStripeChargeResponse(
        sampleStripeCharge({
          id: 'ch_bouncer_decline_once',
          customer: testUser.stripe_customer_id,
        })
      )
    );
    const charge = sampleStripeCharge({
      id: 'ch_bouncer_decline_once',
      customer: testUser.stripe_customer_id,
    });

    await processStripePaymentEventHook({
      ...baseStripeEvent(),
      id: 'evt_bouncer_decline_pi',
      type: 'payment_intent.payment_failed',
      data: {
        object: {
          id: 'pi_bouncer_decline_once',
          object: 'payment_intent',
          customer: testUser.stripe_customer_id,
          latest_charge: 'ch_bouncer_decline_once',
          metadata: {},
        },
      },
    } as unknown as Stripe.Event);
    await processStripePaymentEventHook({
      ...baseStripeEvent(),
      id: 'evt_bouncer_decline_charge',
      type: 'charge.failed',
      data: { object: charge },
    } as unknown as Stripe.Event);

    const rows = await db.select().from(bouncer_credit_event_outbox);
    expect(rows).toHaveLength(1);
    expect(rows[0].event_id).toBe('charge:ch_bouncer_decline_once');
  });

  test('a declined payment intent with no charge keeps its own event id', async () => {
    const event = {
      ...baseStripeEvent(),
      id: 'evt_bouncer_pi_no_charge',
      type: 'payment_intent.payment_failed',
      data: {
        object: {
          id: 'pi_bouncer_no_charge',
          object: 'payment_intent',
          customer: testUser.stripe_customer_id,
          latest_charge: null,
          metadata: {},
        },
      },
    } as unknown as Stripe.Event;

    await processStripePaymentEventHook(event);

    const rows = await db.select().from(bouncer_credit_event_outbox);
    expect(rows).toHaveLength(1);
    expect(rows[0].event_id).toBe('payment_intent:pi_bouncer_no_charge');
    expect(rows[0].payload).toEqual(
      expect.objectContaining({
        type: 'charge.failed',
        eventId: 'payment_intent:pi_bouncer_no_charge',
      })
    );
    // The wire body omits an absent fingerprint; bouncer reads that as null and raises `missing_card`.
    expect(rows[0].payload.cardFingerprint ?? null).toBeNull();
  });

  test('a declined payment intent with no charge reads the card from its payment method', async () => {
    const retrieveSpy = jest.spyOn(client.paymentMethods, 'retrieve').mockResolvedValue({
      id: 'pm_bouncer_no_charge',
      card: { fingerprint: 'fp_from_payment_method' },
    } as unknown as Stripe.Response<Stripe.PaymentMethod>);
    const event = {
      ...baseStripeEvent(),
      id: 'evt_bouncer_pi_payment_method',
      type: 'payment_intent.payment_failed',
      data: {
        object: {
          id: 'pi_bouncer_payment_method',
          object: 'payment_intent',
          customer: testUser.stripe_customer_id,
          latest_charge: null,
          payment_method: 'pm_bouncer_no_charge',
          metadata: {},
        },
      },
    } as unknown as Stripe.Event;

    await processStripePaymentEventHook(event);

    const rows = await db.select().from(bouncer_credit_event_outbox);
    expect(rows).toHaveLength(1);
    expect(retrieveSpy).toHaveBeenCalledWith('pm_bouncer_no_charge');
    expect(rows[0].payload).toEqual(
      expect.objectContaining({
        type: 'charge.failed',
        eventId: 'payment_intent:pi_bouncer_payment_method',
        cardFingerprint: 'fp_from_payment_method',
      })
    );
  });

  test.each(['authentication_required', 'payment_intent_authentication_failure'])(
    'an authentication failure (%s) is not reported as a declined card',
    async code => {
      const event = {
        ...baseStripeEvent(),
        id: `evt_bouncer_auth_${code}`,
        type: 'payment_intent.payment_failed',
        data: {
          object: {
            id: `pi_bouncer_auth_${code}`,
            object: 'payment_intent',
            customer: testUser.stripe_customer_id,
            latest_charge: `ch_bouncer_auth_${code}`,
            payment_method: 'pm_bouncer_auth',
            last_payment_error: { code },
            metadata: {},
          },
        },
      } as unknown as Stripe.Event;

      await processStripePaymentEventHook(event);

      const rows = await db.select().from(bouncer_credit_event_outbox);
      expect(rows).toHaveLength(0);
    }
  );

  test('payment_intent.payment_failed is skipped when no owner resolves', async () => {
    const event = {
      ...baseStripeEvent(),
      id: 'evt_bouncer_pi_orphan',
      type: 'payment_intent.payment_failed',
      data: {
        object: {
          id: 'pi_bouncer_orphan',
          object: 'payment_intent',
          customer: 'cus_bouncer_orphan',
          latest_charge: 'ch_bouncer_orphan_pi',
          metadata: {},
        },
      },
    } as unknown as Stripe.Event;

    await processStripePaymentEventHook(event);

    const rows = await db.select().from(bouncer_credit_event_outbox);
    expect(rows).toHaveLength(0);
  });

  test('charge.failed is skipped when no owner resolves', async () => {
    const charge = sampleStripeCharge({
      id: 'ch_bouncer_orphan',
      customer: 'cus_bouncer_orphan',
    });
    const event = {
      ...baseStripeEvent(),
      id: 'evt_bouncer_orphan',
      type: 'charge.failed',
      data: { object: charge },
    } as unknown as Stripe.Event;

    await processStripePaymentEventHook(event);

    const rows = await db.select().from(bouncer_credit_event_outbox);
    expect(rows).toHaveLength(0);
  });

  test('a bouncer failure does not fail the webhook', async () => {
    // Stripe retries a failed webhook, and later work in the delivery would be skipped. The event
    // is committed to the durable outbox first, and the inline delivery is best-effort, so a
    // bouncer outage can only delay delivery (the cron drainer retries) and never fails the
    // webhook. The row is back to `pending` here after the failed inline attempt.
    const charge = sampleStripeCharge({
      id: 'ch_bouncer_down',
      customer: testUser.stripe_customer_id,
    });
    const event = {
      ...baseStripeEvent(),
      id: 'evt_bouncer_down',
      type: 'charge.failed',
      data: { object: charge },
    } as unknown as Stripe.Event;

    await expect(processStripePaymentEventHook(event)).resolves.not.toThrow();

    const rows = await db.select().from(bouncer_credit_event_outbox);
    expect(rows).toHaveLength(1);
    expect(rows[0].event_type).toBe('charge.failed');
    expect(rows[0].status).toBe('pending');
  });

  test('charge.dispute.created reports the disputed payer', async () => {
    const retrieveSpy = jest.spyOn(client.charges, 'retrieve').mockResolvedValue(
      sampleStripeChargeResponse(
        sampleStripeCharge({
          id: 'ch_bouncer_disp',
          customer: testUser.stripe_customer_id,
          payment_intent: 'pi_bouncer_disp',
          payment_method_details: {
            card: { fingerprint: 'fp_disp' },
          } as unknown as Stripe.Charge.PaymentMethodDetails,
        })
      )
    );
    const event = {
      ...baseStripeEvent(),
      id: 'evt_bouncer_disp',
      type: 'charge.dispute.created',
      data: {
        object: sampleStripeDispute({ id: 'dp_bouncer_disp', charge: 'ch_bouncer_disp' }),
        previous_attributes: {},
      },
    } as unknown as Stripe.Event;

    await processStripePaymentEventHook(event);

    const rows = await db.select().from(bouncer_credit_event_outbox);
    expect(rows).toHaveLength(1);
    expect(rows[0].event_type).toBe('charge.disputed');
    expect(rows[0].user_id).toBe(testUser.id);
    expect(rows[0].payload).toEqual(
      expect.objectContaining({
        type: 'charge.disputed',
        eventId: 'evt_bouncer_disp',
        userId: testUser.id,
        disputeId: 'dp_bouncer_disp',
        cardFingerprint: 'fp_disp',
      })
    );

    retrieveSpy.mockRestore();
  });

  test('charge.dispute.closed reports a won dispute with the disputed payer and card', async () => {
    const retrieveSpy = jest.spyOn(client.charges, 'retrieve').mockResolvedValue(
      sampleStripeChargeResponse(
        sampleStripeCharge({
          id: 'ch_bouncer_won',
          customer: testUser.stripe_customer_id,
          payment_intent: 'pi_bouncer_won',
          payment_method_details: {
            card: { fingerprint: 'fp_won' },
          } as unknown as Stripe.Charge.PaymentMethodDetails,
        })
      )
    );
    const event = {
      ...baseStripeEvent(),
      id: 'evt_bouncer_won',
      type: 'charge.dispute.closed',
      data: {
        object: sampleStripeDispute({
          id: 'dp_bouncer_won',
          charge: 'ch_bouncer_won',
          status: 'won',
        }),
        previous_attributes: {},
      },
    } as unknown as Stripe.Event;

    await processStripePaymentEventHook(event);

    const rows = await db.select().from(bouncer_credit_event_outbox);
    expect(rows).toHaveLength(1);
    expect(rows[0].event_type).toBe('charge.dispute_won');
    expect(rows[0].user_id).toBe(testUser.id);
    expect(rows[0].payload).toEqual(
      expect.objectContaining({
        type: 'charge.dispute_won',
        eventId: 'evt_bouncer_won',
        userId: testUser.id,
        disputeId: 'dp_bouncer_won',
        cardFingerprint: 'fp_won',
      })
    );

    retrieveSpy.mockRestore();
  });

  test('radar.early_fraud_warning.created reports the warned payer', async () => {
    const retrieveSpy = jest.spyOn(client.charges, 'retrieve').mockResolvedValue(
      sampleStripeChargeResponse(
        sampleStripeCharge({
          id: 'ch_bouncer_efw',
          customer: testUser.stripe_customer_id,
          payment_intent: 'pi_bouncer_efw',
          payment_method_details: {
            card: { fingerprint: 'fp_efw' },
          } as unknown as Stripe.Charge.PaymentMethodDetails,
        })
      )
    );

    await processStripePaymentEventHook(
      sampleEarlyFraudWarningEvent({
        eventId: 'evt_bouncer_efw',
        warningId: 'issfr_bouncer_efw',
        charge: 'ch_bouncer_efw',
      })
    );

    const rows = await db.select().from(bouncer_credit_event_outbox);
    expect(rows).toHaveLength(1);
    expect(rows[0].event_type).toBe('charge.early_fraud_warning');
    expect(rows[0].user_id).toBe(testUser.id);
    expect(rows[0].payload).toEqual(
      expect.objectContaining({
        type: 'charge.early_fraud_warning',
        eventId: 'evt_bouncer_efw',
        userId: testUser.id,
        cardFingerprint: 'fp_efw',
      })
    );

    retrieveSpy.mockRestore();
  });

  test('invoice.paid reports a subscription invoice once, with the charge fingerprint', async () => {
    const retrieveSpy = jest.spyOn(client.charges, 'retrieve').mockResolvedValue(
      sampleStripeChargeResponse(
        sampleStripeCharge({
          id: 'ch_bouncer_inv',
          payment_method_details: {
            card: { fingerprint: 'fp_inv' },
          } as unknown as Stripe.Charge.PaymentMethodDetails,
        })
      )
    );
    const invoice = {
      id: 'in_bouncer_paid',
      object: 'invoice',
      amount_paid: 4900,
      customer: testUser.stripe_customer_id,
      payments: sampleInvoicePayments('ch_bouncer_inv'),
      metadata: {},
      parent: {
        subscription_details: {
          metadata: {
            type: 'seats',
            kiloUserId: testUser.id,
            organizationId: '0b0b0b0b-0000-4000-8000-000000000001',
          },
        },
      },
    } as unknown as Stripe.Invoice;
    const event = {
      ...baseStripeEvent(),
      id: 'evt_bouncer_inv',
      type: 'invoice.paid',
      data: { object: invoice },
    } as unknown as Stripe.Event;

    await processStripePaymentEventHook(event);

    const rows = await db.select().from(bouncer_credit_event_outbox);
    expect(rows).toHaveLength(1);
    expect(rows[0].event_type).toBe('charge.succeeded');
    expect(rows[0].event_id).toBe('evt_bouncer_inv');
    expect(rows[0].user_id).toBe(testUser.id);
    expect(rows[0].payload).toEqual(
      expect.objectContaining({
        type: 'charge.succeeded',
        eventId: 'evt_bouncer_inv',
        userId: testUser.id,
        orgId: '0b0b0b0b-0000-4000-8000-000000000001',
        amountCents: 4900,
        cardFingerprint: 'fp_inv',
      })
    );

    retrieveSpy.mockRestore();
  });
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

  test.each([
    { label: 'grants the credits invoice.paid withheld', withheld: true },
    { label: 'grants nothing again when invoice.paid issued them', withheld: false },
  ])('charge.dispute.closed won $label', async ({ withheld }) => {
    await cleanupDbForTest();
    const testUser = await insertTestUser();
    const invoiceId = `in_won_dispute_${withheld}`;
    const invoice = personalKiloPassWebhookInvoice({
      invoiceId,
      stripeSubscriptionId: `sub_${crypto.randomUUID()}`,
      userId: testUser.id,
    });
    if (withheld) {
      await db.insert(kilo_pass_audit_log).values({
        action: KiloPassAuditLogAction.BaseCreditsIssued,
        result: KiloPassAuditLogResult.SkippedIdempotent,
        kilo_user_id: testUser.id,
        stripe_invoice_id: invoiceId,
        payload_json: { outcome: 'adverse_payment_recorded' },
      });
    }
    const provider = mockChargeInvoice(invoice, { customer: testUser.stripe_customer_id });
    const handleKiloPassInvoicePaid = jest.fn().mockResolvedValue(undefined);
    const event: Stripe.Event = {
      ...baseStripeEvent(),
      id: `evt_won_dispute_${withheld}`,
      type: 'charge.dispute.closed',
      data: {
        object: sampleStripeDispute({
          id: `dp_won_dispute_${withheld}`,
          charge: `ch_${crypto.randomUUID()}`,
          status: 'won',
        }),
        previous_attributes: {},
      },
    };

    try {
      jest.resetModules();
      jest.doMock('@kilocode/web-shared/lib/stripe-client', () => ({
        ...jest.requireActual<object>('@kilocode/web-shared/lib/stripe-client'),
        __esModule: true,
        getStripeClient: async () => client,
      }));
      jest.doMock('@/lib/kilo-pass/stripe-handlers', () => {
        const actual = jest.requireActual<typeof kiloPassStripeHandlersModule>(
          '@/lib/kilo-pass/stripe-handlers'
        );
        return { __esModule: true, ...actual, handleKiloPassInvoicePaid };
      });

      await jest.isolateModulesAsync(async () => {
        const { processStripePaymentEventHook: dispatch } = await import('@/lib/stripe');
        await dispatch(event);
      });

      expect(handleKiloPassInvoicePaid.mock.calls).toEqual(
        withheld ? [[expect.objectContaining({ eventId: event.id, invoice })]] : []
      );
    } finally {
      provider.mockRestore();
      jest.dontMock('@kilocode/web-shared/lib/stripe-client');
      jest.dontMock('@/lib/kilo-pass/stripe-handlers');
      jest.resetModules();
    }
  });

  test('routes an organization Kilo Pass invoice before the personal Kilo Pass handler', async () => {
    const handleOrganizationKiloPassInvoicePaid = jest.fn().mockResolvedValue(undefined);
    const handleKiloPassInvoicePaid = jest.fn().mockResolvedValue(undefined);
    const event = {
      ...baseStripeEvent(),
      id: 'evt_org_kilo_pass_first',
      type: 'invoice.paid',
      data: {
        object: {
          id: 'in_org_kilo_pass_first',
          object: 'invoice',
          parent: {
            subscription_details: {
              subscription: 'sub_org_kilo_pass_first',
              metadata: {
                type: 'kilo-pass-org',
                organizationId: 'org_1',
                kiloUserId: 'user_1',
                tier: 'tier_19',
                cadence: 'monthly',
              },
            },
          },
          lines: {
            data: [
              { pricing: { price_details: { price: CURRENT_KILO_PASS_TIER_19_MONTHLY_PRICE_ID } } },
            ],
          },
        } as unknown as Stripe.Invoice,
        previous_attributes: {},
      },
    } as Stripe.Event;

    try {
      jest.resetModules();
      jest.doMock('@/lib/kilo-pass-org/stripe-adapter', () => ({
        endPendingOrganizationKiloPassForTerminalInvoice: jest.fn(),
        handleOrganizationKiloPassInvoicePaid,
        handleOrganizationKiloPassPaymentAdverseForInvoice: jest.fn(),
        handleOrganizationKiloPassSubscriptionEvent: jest.fn(),
      }));
      jest.doMock('@/lib/kilo-pass/stripe-handlers', () => {
        const actual = jest.requireActual<typeof kiloPassStripeHandlersModule>(
          '@/lib/kilo-pass/stripe-handlers'
        );
        return { __esModule: true, ...actual, handleKiloPassInvoicePaid };
      });

      await jest.isolateModulesAsync(async () => {
        const { processStripePaymentEventHook: isolatedProcessStripePaymentEventHook } =
          await import('@/lib/stripe');
        await isolatedProcessStripePaymentEventHook(event);
      });

      expect(handleOrganizationKiloPassInvoicePaid).toHaveBeenCalledWith({
        invoice: event.data.object,
      });
      expect(handleKiloPassInvoicePaid).not.toHaveBeenCalled();
    } finally {
      jest.dontMock('@/lib/kilo-pass-org/stripe-adapter');
      jest.dontMock('@/lib/kilo-pass/stripe-handlers');
      jest.resetModules();
    }
  });
});
