import '@/tests/setup/mock-device-session-realtime';
import { beforeEach, describe, expect, test, jest } from '@jest/globals';

import { db, cleanupDbForTest } from '@kilocode/web-shared/lib/drizzle';
import {
  credit_transactions,
  impact_referral_conversions,
  impact_referral_reward_decisions,
  impact_referral_rewards,
  kilocode_users,
  kilo_pass_audit_log,
  kilo_pass_issuance_items,
  kilo_pass_issuances,
  kilo_pass_pause_events,
  kilo_pass_scheduled_changes,
  kilo_pass_subscriptions,
  kilo_pass_welcome_promo_payment_fingerprint_claims,
  user_affiliate_attributions,
  user_affiliate_events,
  uts_web_authority_versions,
} from '@kilocode/db/schema';
import {
  ImpactReferralBeneficiaryRole,
  ImpactReferralDecisionOutcome,
  ImpactReferralPaymentProvider,
  ImpactReferralProduct,
  ImpactReferralRewardKind,
  ImpactReferralRewardStatus,
  ImpactReferralWinningTouchType,
} from '@kilocode/db/schema-types';
import { maybeIssueKiloPassBonusFromUsageThreshold } from '@kilocode/web-shared/lib/kilo-pass/usage-triggered-bonus';
import { KiloPassAuditLogAction } from '@kilocode/web-shared/lib/kilo-pass/enums';
import { KiloPassAuditLogResult } from '@kilocode/web-shared/lib/kilo-pass/enums';
import { KiloPassIssuanceItemKind } from '@kilocode/web-shared/lib/kilo-pass/enums';
import { KiloPassIssuanceSource } from '@kilocode/web-shared/lib/kilo-pass/enums';
import { KiloPassCadence } from '@kilocode/web-shared/lib/kilo-pass/enums';
import { KiloPassScheduledChangeStatus } from '@kilocode/web-shared/lib/kilo-pass/enums';
import {
  KiloPassPaymentProvider,
  KiloPassTier,
  KiloPassWelcomePromoEligibilityReason,
  KiloPassWelcomePromoPaymentFingerprintType,
} from '@kilocode/web-shared/lib/kilo-pass/enums';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { and, eq, inArray, sql } from 'drizzle-orm';
import Stripe from 'stripe';
import type * as affiliateEventsModule from '@/lib/impact/affiliate-events';
import { randomUUID } from 'node:crypto';
import { digestCardFingerprint } from '@/lib/kilo-pass/card-fingerprint-gate';
import {
  markServiceFeeAssessmentCharged,
  prepareServiceFeeAssessmentDecision,
  upsertServiceFeeAssessment,
} from '@kilocode/web-shared/lib/service-fees/assessments';
import { createInvoiceServiceFeeAssessmentKey } from '@kilocode/web-shared/lib/service-fees/checkout';
import { SERVICE_FEE_ACTIVATION_UNIX_SECONDS } from '@kilocode/web-shared/lib/service-fees/constants';
import { createServiceFeeStores } from '@kilocode/web-shared/lib/service-fees/drizzle-store';
import { buildServiceFeeLineMetadata } from '@kilocode/web-shared/lib/service-fees/stripe-lines';
import { runKiloPassYearlyMonthlyBaseCron } from '@/lib/kilo-pass/yearly-monthly-base-cron';
import {
  ensureKiloPassStripePriceIdEnv,
  kiloPassMetadata,
  makeStripeSubscription,
} from '@/lib/kilo-pass/stripe-test-helpers';

jest.mock('@/lib/kilo-pass/posthog-tracking', () => ({
  runAfterResponse: async (work: () => Promise<void>) => {
    await work();
  },
  trackKiloPassPurchaseCompleted: jest.fn(),
}));

type PosthogTrackingMock = {
  trackKiloPassPurchaseCompleted: jest.Mock;
  runAfterResponse: (work: () => Promise<void>) => Promise<void>;
};

function getPosthogTrackingMock(): PosthogTrackingMock {
  return jest.requireMock('@/lib/kilo-pass/posthog-tracking') as PosthogTrackingMock;
}

async function getKiloPassPriceId(params: {
  tier: KiloPassTier;
  cadence: KiloPassCadence;
}): Promise<string> {
  ensureKiloPassStripePriceIdEnv();
  const { getStripePriceIdForKiloPass } =
    await import('@kilocode/web-shared/lib/kilo-pass/stripe-price-ids.server');
  return getStripePriceIdForKiloPass(params);
}

function makeStripeInvoice(params: {
  id: string;
  amount_paid_cents: number;
  period_start_seconds?: number;
  servicePeriodStartSeconds?: number;
  created_seconds?: number;
  paid_seconds?: number;
  currency?: string;
  subscriptionIdOrExpanded?: string | Stripe.Subscription | null;
  metadata?: Stripe.Metadata | null;
  priceId: string | null;
  invoicePaymentId?: string | null;
  paymentIntentId?: string;
  invoicePayment?: Stripe.InvoicePayment.Payment;
  promotionCode?: string;
  billingReason?: Stripe.Invoice['billing_reason'];
}): Stripe.Invoice {
  const subscriptionUnion = params.subscriptionIdOrExpanded ?? null;
  const metadata = params.metadata ?? null;
  const priceId = params.priceId;
  const invoicePaymentId = params.invoicePaymentId ?? null;

  // Stripe types for nested invoice payloads are fairly strict; for this unit/integration test we
  // only need the fields our handler reads.
  return {
    id: params.id,
    object: 'invoice',
    amount_paid: params.amount_paid_cents,
    billing_reason: params.billingReason ?? null,
    currency: params.currency ?? 'usd',
    livemode: false,
    period_start: params.period_start_seconds,
    created: params.created_seconds,
    status_transitions:
      typeof params.paid_seconds === 'number'
        ? ({ paid_at: params.paid_seconds } as Stripe.Invoice.StatusTransitions)
        : null,
    discounts: params.promotionCode
      ? ([
          {
            id: `di_${Math.random()}`,
            object: 'discount',
            promotion_code: {
              id: `promo_${Math.random()}`,
              object: 'promotion_code',
              code: params.promotionCode,
            },
          },
        ] as unknown as Stripe.Invoice['discounts'])
      : [],
    payments:
      invoicePaymentId === null
        ? undefined
        : ({
            object: 'list',
            has_more: false,
            url: `/v1/invoices/${params.id}/payments`,
            data: [
              {
                id: invoicePaymentId,
                object: 'invoice_payment',
                amount_paid: params.amount_paid_cents,
                amount_requested: params.amount_paid_cents,
                created: params.created_seconds ?? 1_735_689_600,
                currency: params.currency ?? 'usd',
                invoice: params.id,
                is_default: true,
                livemode: false,
                payment: params.invoicePayment ?? {
                  type: 'payment_intent',
                  payment_intent: params.paymentIntentId ?? `pi_${Math.random()}`,
                },
                status: 'paid',
                status_transitions: { canceled_at: null, paid_at: params.paid_seconds ?? null },
              } as unknown as Stripe.InvoicePayment,
            ],
          } as unknown as Stripe.ApiList<Stripe.InvoicePayment>),
    parent:
      subscriptionUnion === null && metadata === null
        ? null
        : {
            subscription_details:
              subscriptionUnion === null && metadata === null
                ? null
                : {
                    subscription: subscriptionUnion ?? undefined,
                    metadata: metadata ?? undefined,
                  },
          },
    lines: {
      object: 'list',
      has_more: false,
      url: '/v1/invoices/inv_test/lines',
      data:
        priceId === null
          ? []
          : ([
              {
                id: `il_${Math.random()}`,
                object: 'line_item',
                pricing: {
                  price_details: { price: priceId },
                },
                ...(typeof params.servicePeriodStartSeconds === 'number'
                  ? {
                      period: {
                        start: params.servicePeriodStartSeconds,
                        end: params.servicePeriodStartSeconds + 365 * 86_400,
                      },
                      parent: { subscription_item_details: { proration: false } },
                    }
                  : {}),
              },
            ] as unknown as Stripe.InvoiceLineItem[]),
    },
  } as unknown as Stripe.Invoice;
}

type SupportedFingerprintMethodType =
  | 'card'
  | 'sepa_debit'
  | 'us_bank_account'
  | 'bacs_debit'
  | 'au_becs_debit';

function makeFingerprintPaymentMethod(
  type: SupportedFingerprintMethodType,
  fingerprint: string | null
): Stripe.PaymentMethod {
  return {
    id: `pm_${type}_${fingerprint ?? 'missing'}`,
    object: 'payment_method',
    type,
    [type]: { fingerprint },
  } as unknown as Stripe.PaymentMethod;
}

function makeFingerprintPaymentIntent(
  id: string,
  type: SupportedFingerprintMethodType,
  fingerprint: string | null
): Stripe.PaymentIntent {
  return {
    id,
    object: 'payment_intent',
    payment_method: makeFingerprintPaymentMethod(type, fingerprint),
  } as unknown as Stripe.PaymentIntent;
}

function makeFingerprintCharge(
  id: string,
  type: SupportedFingerprintMethodType,
  fingerprint: string | null
): Stripe.Charge {
  return {
    id,
    object: 'charge',
    payment_method_details: {
      type,
      [type]: { fingerprint },
    },
  } as unknown as Stripe.Charge;
}

async function seedDeliveredImpactSignupEvent(userId: string, email: string): Promise<void> {
  const { recordAffiliateAttributionAndQueueParentEvent } =
    await import('@/lib/impact/affiliate-events');
  const parentEvent = await recordAffiliateAttributionAndQueueParentEvent({
    userId,
    provider: 'impact',
    trackingId: 'impact-click-123',
    customerEmail: email,
    eventDate: new Date('2026-04-09T09:50:00.000Z'),
  });

  expect(parentEvent).not.toBeNull();
  if (!parentEvent) throw new Error('Expected Impact signup event');

  await db
    .update(user_affiliate_events)
    .set({
      delivery_state: 'delivered',
      claimed_at: '2026-04-09T09:55:00.000Z',
      next_retry_at: null,
    })
    .where(eq(user_affiliate_events.id, parentEvent.id));
}

async function seedBaseIssuance(params: {
  subscriptionId: string;
  kiloUserId: string;
  issueMonth: string;
  amountUsd: number;
}): Promise<void> {
  const [creditTxn] = await db
    .insert(credit_transactions)
    .values({
      id: randomUUID(),
      kilo_user_id: params.kiloUserId,
      amount_microdollars: params.amountUsd * 1_000_000,
      is_free: false,
      description: `seed-issuance-${params.issueMonth}`,
    })
    .returning({ id: credit_transactions.id });
  if (!creditTxn) throw new Error('Failed to insert seed credit transaction');

  const [issuance] = await db
    .insert(kilo_pass_issuances)
    .values({
      kilo_pass_subscription_id: params.subscriptionId,
      issue_month: params.issueMonth,
      source: KiloPassIssuanceSource.StripeInvoice,
      stripe_invoice_id: `in_seed_${params.issueMonth}_${Math.random()}`,
    })
    .returning({ id: kilo_pass_issuances.id });
  if (!issuance) throw new Error(`Failed to insert seed issuance for ${params.issueMonth}`);

  await db.insert(kilo_pass_issuance_items).values({
    kilo_pass_issuance_id: issuance.id,
    kind: KiloPassIssuanceItemKind.Base,
    credit_transaction_id: creditTxn.id,
    amount_usd: params.amountUsd,
    bonus_percent_applied: null,
  });
}

async function seedPendingKiloPassReferralReward(params: {
  beneficiaryUserId: string;
  role: ImpactReferralBeneficiaryRole;
  sourcePaymentId: string;
}): Promise<{ rewardId: string }> {
  const otherUser = await insertTestUser({ total_microdollars_acquired: 0, microdollars_used: 0 });
  const isReferee = params.role === ImpactReferralBeneficiaryRole.Referee;
  const earnedAt = new Date(Date.now() - 86_400_000).toISOString();
  const [conversion] = await db
    .insert(impact_referral_conversions)
    .values({
      product: ImpactReferralProduct.KiloPass,
      referee_user_id: isReferee ? params.beneficiaryUserId : otherUser.id,
      referrer_user_id: isReferee ? otherUser.id : params.beneficiaryUserId,
      winning_touch_type: ImpactReferralWinningTouchType.Referral,
      payment_provider: ImpactReferralPaymentProvider.Stripe,
      source_payment_id: params.sourcePaymentId,
      qualified: true,
      converted_at: earnedAt,
    })
    .returning({ id: impact_referral_conversions.id });
  if (!conversion) throw new Error('Failed to create impact_referral_conversion');

  const rewardFields = {
    product: ImpactReferralProduct.KiloPass,
    conversion_id: conversion.id,
    beneficiary_user_id: params.beneficiaryUserId,
    beneficiary_role: params.role,
    reward_kind: ImpactReferralRewardKind.KiloPassBonus,
    reward_percent: 0.5,
    source_tier: KiloPassTier.Tier19,
    reward_amount_usd: 9.5,
  };
  const [decision] = await db
    .insert(impact_referral_reward_decisions)
    .values({ ...rewardFields, outcome: ImpactReferralDecisionOutcome.Granted })
    .returning({ id: impact_referral_reward_decisions.id });
  if (!decision) throw new Error('Failed to create impact_referral_reward_decision');

  const [reward] = await db
    .insert(impact_referral_rewards)
    .values({
      ...rewardFields,
      decision_id: decision.id,
      months_granted: 0,
      status: ImpactReferralRewardStatus.Pending,
      earned_at: earnedAt,
      expires_at: new Date(Date.now() + 365 * 86_400_000).toISOString(),
    })
    .returning({ id: impact_referral_rewards.id });
  if (!reward) throw new Error('Failed to create impact_referral_reward');
  return { rewardId: reward.id };
}

async function persistPersonalKiloPassAssessment(params: {
  invoiceId: string;
  kiloUserId: string;
  eligibleSubtotalMinor: number;
  chargedFeeMinor: number;
}): Promise<string> {
  const store = createServiceFeeStores().assessments;
  const assessmentKey = createInvoiceServiceFeeAssessmentKey(params.invoiceId);
  const decision = await prepareServiceFeeAssessmentDecision({
    assessmentKey,
    flow: 'personal_kilo_pass',
    currency: 'usd',
    eligibilityCreatedAt: new Date(SERVICE_FEE_ACTIVATION_UNIX_SECONDS * 1000),
    eligibleSubtotalMinor: params.eligibleSubtotalMinor,
    kiloUserId: params.kiloUserId,
    stripeCustomerId: 'cus_kilo_pass_test',
  });
  const record = await upsertServiceFeeAssessment({
    store,
    decision,
    stripeIds: {
      stripeCustomerId: 'cus_kilo_pass_test',
      stripeInvoiceId: params.invoiceId,
      stripeInvoiceFeeLineItemId: `il_fee_${params.invoiceId}`,
    },
  });
  if (decision.outcome === 'pending') {
    await markServiceFeeAssessmentCharged({
      store,
      assessmentKey: record.assessmentKey,
      chargedFeeMinor: params.chargedFeeMinor,
      stripeIds: {
        stripeInvoiceFeeLineItemId: `il_fee_${params.invoiceId}`,
      },
    });
  }
  return assessmentKey;
}

function attachSettledKiloPassLines(
  invoice: Stripe.Invoice,
  params: {
    priceId: string;
    assessmentKey: string;
    productMinor: number;
    feeMinor: number;
    listProductMinor?: number;
    listFeeMinor?: number;
  }
): Stripe.Invoice {
  const listProductMinor = params.listProductMinor ?? params.productMinor;
  const listFeeMinor = params.listFeeMinor ?? params.feeMinor;
  invoice.status = 'paid';
  invoice.lines = {
    object: 'list',
    has_more: false,
    url: `/v1/invoices/${invoice.id}/lines`,
    data: [
      {
        id: `il_pass_${invoice.id}`,
        object: 'line_item',
        amount: listProductMinor,
        currency: invoice.currency ?? 'usd',
        description: 'Kilo Pass',
        discountable: true,
        discount_amounts: null,
        discounts: [],
        invoice: invoice.id,
        livemode: false,
        metadata: {},
        parent: null,
        period: { start: 1, end: 2 },
        pretax_credit_amounts:
          listProductMinor === params.productMinor
            ? null
            : [
                {
                  amount: listProductMinor - params.productMinor,
                  type: 'discount',
                  discount: 'di_test',
                },
              ],
        pricing: {
          type: 'price_details',
          unit_amount_decimal: Stripe.Decimal.from(listProductMinor),
          price_details: { price: params.priceId, product: 'prod_kilo_pass' },
        },
        quantity: 1,
        quantity_decimal: Stripe.Decimal.from(1),
        subtotal: listProductMinor,
        subscription: null,
        taxes: null,
      } as Stripe.InvoiceLineItem,
      {
        id: `il_fee_${invoice.id}`,
        object: 'line_item',
        amount: listFeeMinor,
        currency: invoice.currency ?? 'usd',
        description: 'Service fee (5%)',
        discountable: false,
        discount_amounts: null,
        discounts: [],
        invoice: invoice.id,
        livemode: false,
        metadata: buildServiceFeeLineMetadata(params.assessmentKey),
        parent: null,
        period: { start: 1, end: 2 },
        pretax_credit_amounts:
          listFeeMinor === params.feeMinor
            ? null
            : [
                {
                  amount: listFeeMinor - params.feeMinor,
                  type: 'discount',
                  discount: 'di_test',
                },
              ],
        pricing: null,
        quantity: 1,
        quantity_decimal: Stripe.Decimal.from(1),
        subtotal: listFeeMinor,
        subscription: null,
        taxes: null,
      } as Stripe.InvoiceLineItem,
    ],
  };
  return invoice;
}

function makeInvoicesListMock(params: {
  yearlyPeriodStartSeconds: number;
  yearlyPeriodEndSeconds: number;
  tier?: KiloPassTier;
  leadingLines?: Stripe.InvoiceLineItem[];
  hasMore?: boolean;
}) {
  ensureKiloPassStripePriceIdEnv();
  const priceId =
    process.env[
      `STRIPE_KILO_PASS_${(params.tier ?? KiloPassTier.Tier19).toUpperCase()}_YEARLY_PRICE_ID`
    ];
  if (!priceId) throw new Error('Missing yearly invoice fixture price');
  const productLine = {
    metadata: {},
    pricing: { price_details: { price: priceId } },
    parent: {
      type: 'subscription_item_details',
      subscription_item_details: { proration: false },
    },
    period: {
      start: params.yearlyPeriodStartSeconds,
      end: params.yearlyPeriodEndSeconds,
    },
  } as Stripe.InvoiceLineItem;
  return jest.fn(async () => ({
    data: [
      {
        id: `in_mock_yearly_${Math.random()}`,
        lines: {
          has_more: params.hasMore ?? false,
          data: params.hasMore
            ? (params.leadingLines ?? [])
            : [...(params.leadingLines ?? []), productLine],
        },
      },
    ],
  }));
}

beforeEach(async () => {
  ensureKiloPassStripePriceIdEnv();
  getPosthogTrackingMock().trackKiloPassPurchaseCompleted.mockClear();
  await cleanupDbForTest();
});

describe('handleKiloPassInvoicePaid', () => {
  test('settles a routine paid invoice while the authority fence is active', async () => {
    // Load the handler after beforeEach has installed the fixture price IDs.
    const { handleKiloPassInvoicePaid } =
      await import('@/lib/kilo-pass/stripe-handlers-invoice-paid');
    const user = await insertTestUser();
    const subscriptionId = `sub_routine_${randomUUID()}`;
    const invoiceId = `in_routine_${randomUUID()}`;
    const metadata = kiloPassMetadata({
      kiloUserId: user.id,
      tier: KiloPassTier.Tier19,
      cadence: KiloPassCadence.Yearly,
    });
    const subscription = makeStripeSubscription({
      id: subscriptionId,
      start_date_seconds: 1_735_689_600,
      metadata,
    });
    const priceId = await getKiloPassPriceId({
      tier: KiloPassTier.Tier19,
      cadence: KiloPassCadence.Yearly,
    });
    const flags = jest.replaceProperty(process, 'env', {
      ...process.env,
      UTS_BROWSER_SESSIONS: 'on',
      UTS_WEB_AUTHORITY_HOLD: 'on',
    });
    const renewalId = randomUUID();
    try {
      await db.execute(sql`
        INSERT INTO web_uts_authority.uts_web_authority_sender_fences (renewal_id, held_until)
        VALUES (${renewalId}::uuid, clock_timestamp() + interval '10 seconds')
      `);
      await handleKiloPassInvoicePaid({
        eventId: `evt_routine_${randomUUID()}`,
        invoice: makeStripeInvoice({
          id: invoiceId,
          amount_paid_cents: 22_800,
          created_seconds: 1_735_689_600,
          priceId,
          subscriptionIdOrExpanded: subscriptionId,
          metadata,
          billingReason: 'subscription_cycle',
        }),
        stripe: {
          subscriptions: { retrieve: jest.fn(async () => subscription) },
        } as unknown as Stripe,
      });
      const { rows } = await db.execute<{ live: boolean }>(sql`
        SELECT held_until > clock_timestamp() AS live
        FROM web_uts_authority.uts_web_authority_sender_fences WHERE renewal_id = ${renewalId}::uuid
      `);
      expect(rows).toEqual([{ live: true }]);
      await expect(
        db.query.kilo_pass_issuances.findFirst({
          where: eq(kilo_pass_issuances.stripe_invoice_id, invoiceId),
        })
      ).resolves.toMatchObject({ source: KiloPassIssuanceSource.StripeInvoice });
    } finally {
      flags.restore();
      await db.execute(sql`
        DELETE FROM web_uts_authority.uts_web_authority_sender_fences
        WHERE renewal_id = ${renewalId}::uuid
      `);
    }
  }, 15_000);

  describe('kilo_pass_purchase_completed tracking', () => {
    test('first invoice.paid emits one track call with stripe properties', async () => {
      const trackingMock = getPosthogTrackingMock();
      const { handleKiloPassInvoicePaid } =
        await import('@/lib/kilo-pass/stripe-handlers-invoice-paid');

      const user = await insertTestUser({ total_microdollars_acquired: 0, microdollars_used: 0 });
      const stripeSubId = `sub_track_first_${Math.random()}`;
      const invoiceId = `inv_track_first_${Math.random()}`;
      const meta = kiloPassMetadata({
        kiloUserId: user.id,
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
      });
      const subscription = makeStripeSubscription({
        id: stripeSubId,
        start_date_seconds: 1_735_689_600,
        metadata: meta,
      });
      const priceId = await getKiloPassPriceId({
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
      });

      await handleKiloPassInvoicePaid({
        eventId: `evt_track_first_${Math.random()}`,
        invoice: makeStripeInvoice({
          id: invoiceId,
          amount_paid_cents: 1900,
          created_seconds: 1_735_689_600,
          priceId,
          subscriptionIdOrExpanded: stripeSubId,
          metadata: meta,
          billingReason: 'subscription_create',
        }),
        stripe: {
          subscriptions: { retrieve: jest.fn(async () => subscription) },
        } as unknown as Stripe,
      });

      expect(trackingMock.trackKiloPassPurchaseCompleted).toHaveBeenCalledTimes(1);
      expect(trackingMock.trackKiloPassPurchaseCompleted).toHaveBeenCalledWith({
        channel: 'stripe',
        distinctId: user.google_user_email,
        userId: user.id,
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
        purchaseKind: 'initial',
        stripeInvoiceId: invoiceId,
        amountPaidUsd: 19,
        currency: 'usd',
        livemode: false,
      });
    });

    test('sequentially redelivered webhook does not track again', async () => {
      const trackingMock = getPosthogTrackingMock();
      const { handleKiloPassInvoicePaid } =
        await import('@/lib/kilo-pass/stripe-handlers-invoice-paid');

      const user = await insertTestUser({ total_microdollars_acquired: 0, microdollars_used: 0 });
      const stripeSubId = `sub_track_redeliver_${Math.random()}`;
      const invoiceId = `inv_track_redeliver_${Math.random()}`;
      const meta = kiloPassMetadata({
        kiloUserId: user.id,
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
      });
      const subscription = makeStripeSubscription({
        id: stripeSubId,
        start_date_seconds: 1_735_689_600,
        metadata: meta,
      });
      const priceId = await getKiloPassPriceId({
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
      });
      const invoice = makeStripeInvoice({
        id: invoiceId,
        amount_paid_cents: 1900,
        created_seconds: 1_735_689_600,
        priceId,
        subscriptionIdOrExpanded: stripeSubId,
        metadata: meta,
        billingReason: 'subscription_create',
      });
      const stripe = {
        subscriptions: { retrieve: jest.fn(async () => subscription) },
      } as unknown as Stripe;

      await handleKiloPassInvoicePaid({
        eventId: `evt_track_redeliver_a_${Math.random()}`,
        invoice,
        stripe,
      });
      expect(trackingMock.trackKiloPassPurchaseCompleted).toHaveBeenCalledTimes(1);

      trackingMock.trackKiloPassPurchaseCompleted.mockClear();
      await handleKiloPassInvoicePaid({
        eventId: `evt_track_redeliver_b_${Math.random()}`,
        invoice,
        stripe,
      });
      expect(trackingMock.trackKiloPassPurchaseCompleted).toHaveBeenCalledTimes(0);
    });

    test('second paid invoice in the same issue month still emits once', async () => {
      const trackingMock = getPosthogTrackingMock();
      const { handleKiloPassInvoicePaid } =
        await import('@/lib/kilo-pass/stripe-handlers-invoice-paid');

      const user = await insertTestUser({ total_microdollars_acquired: 0, microdollars_used: 0 });
      const stripeSubId = `sub_track_same_month_${Math.random()}`;
      const meta = kiloPassMetadata({
        kiloUserId: user.id,
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
      });
      const subscription = makeStripeSubscription({
        id: stripeSubId,
        start_date_seconds: 1_735_689_600,
        metadata: meta,
      });
      const priceId = await getKiloPassPriceId({
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
      });
      const stripe = {
        subscriptions: { retrieve: jest.fn(async () => subscription) },
      } as unknown as Stripe;

      await handleKiloPassInvoicePaid({
        eventId: `evt_track_same_month_a_${Math.random()}`,
        invoice: makeStripeInvoice({
          id: `inv_track_same_month_a_${Math.random()}`,
          amount_paid_cents: 1900,
          created_seconds: 1_735_689_600,
          priceId,
          subscriptionIdOrExpanded: stripeSubId,
          metadata: meta,
          billingReason: 'subscription_create',
        }),
        stripe,
      });
      expect(trackingMock.trackKiloPassPurchaseCompleted).toHaveBeenCalledTimes(1);

      trackingMock.trackKiloPassPurchaseCompleted.mockClear();
      const secondInvoiceId = `inv_track_same_month_b_${Math.random()}`;
      await handleKiloPassInvoicePaid({
        eventId: `evt_track_same_month_b_${Math.random()}`,
        invoice: makeStripeInvoice({
          id: secondInvoiceId,
          amount_paid_cents: 3000,
          created_seconds: 1_735_689_600,
          priceId,
          subscriptionIdOrExpanded: stripeSubId,
          metadata: meta,
          billingReason: 'subscription_update',
        }),
        stripe,
      });

      expect(trackingMock.trackKiloPassPurchaseCompleted).toHaveBeenCalledTimes(1);
      expect(trackingMock.trackKiloPassPurchaseCompleted).toHaveBeenCalledWith(
        expect.objectContaining({
          stripeInvoiceId: secondInvoiceId,
          purchaseKind: 'upgrade',
          amountPaidUsd: 30,
        })
      );
    });

    test('$0 invoice still emits once', async () => {
      const trackingMock = getPosthogTrackingMock();
      const { handleKiloPassInvoicePaid } =
        await import('@/lib/kilo-pass/stripe-handlers-invoice-paid');

      const user = await insertTestUser({ total_microdollars_acquired: 0, microdollars_used: 0 });
      const stripeSubId = `sub_track_zero_${Math.random()}`;
      const invoiceId = `inv_track_zero_${Math.random()}`;
      const meta = kiloPassMetadata({
        kiloUserId: user.id,
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
      });
      const subscription = makeStripeSubscription({
        id: stripeSubId,
        start_date_seconds: 1_735_689_600,
        metadata: meta,
      });
      const priceId = await getKiloPassPriceId({
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
      });

      await handleKiloPassInvoicePaid({
        eventId: `evt_track_zero_${Math.random()}`,
        invoice: makeStripeInvoice({
          id: invoiceId,
          amount_paid_cents: 0,
          created_seconds: 1_735_689_600,
          priceId,
          subscriptionIdOrExpanded: stripeSubId,
          metadata: meta,
          billingReason: 'subscription_create',
        }),
        stripe: {
          subscriptions: { retrieve: jest.fn(async () => subscription) },
        } as unknown as Stripe,
      });

      expect(trackingMock.trackKiloPassPurchaseCompleted).toHaveBeenCalledTimes(1);
      expect(trackingMock.trackKiloPassPurchaseCompleted).toHaveBeenCalledWith(
        expect.objectContaining({
          stripeInvoiceId: invoiceId,
          amountPaidUsd: 0,
          purchaseKind: 'initial',
        })
      );
    });

    test('blocked duplicate-card purchase does not track', async () => {
      const trackingMock = getPosthogTrackingMock();
      const { handleKiloPassInvoicePaid } =
        await import('@/lib/kilo-pass/stripe-handlers-invoice-paid');

      const user = await insertTestUser({ total_microdollars_acquired: 0, microdollars_used: 0 });
      const firstClaimant = await insertTestUser();
      const fingerprint = `fp_track_blocked_${Math.random()}`;
      const winnerSubId = `sub_track_winner_${Math.random()}`;
      const winnerInvoiceId = `in_track_winner_${Math.random()}`;
      const [firstClaimantSubscription] = await db
        .insert(kilo_pass_subscriptions)
        .values({
          kilo_user_id: firstClaimant.id,
          payment_provider: KiloPassPaymentProvider.Stripe,
          provider_subscription_id: winnerSubId,
          stripe_subscription_id: winnerSubId,
          tier: KiloPassTier.Tier19,
          cadence: KiloPassCadence.Monthly,
          status: 'active',
        })
        .returning({ id: kilo_pass_subscriptions.id });
      await db.insert(kilo_pass_issuances).values({
        kilo_pass_subscription_id: firstClaimantSubscription.id,
        issue_month: '2026-06-01',
        source: KiloPassIssuanceSource.StripeInvoice,
        stripe_invoice_id: winnerInvoiceId,
      });
      await db.insert(kilo_pass_welcome_promo_payment_fingerprint_claims).values({
        stripe_payment_method_type: KiloPassWelcomePromoPaymentFingerprintType.Card,
        stripe_fingerprint: fingerprint,
        source_stripe_invoice_id: winnerInvoiceId,
      });

      const stripeSubscriptionId = `sub_track_blocked_${Math.random()}`;
      const stripeInvoiceId = `in_track_blocked_${Math.random()}`;
      const metadata = kiloPassMetadata({
        kiloUserId: user.id,
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
      });
      const priceId = await getKiloPassPriceId({
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
      });

      await handleKiloPassInvoicePaid({
        eventId: `evt_track_blocked_${Math.random()}`,
        invoice: makeStripeInvoice({
          id: stripeInvoiceId,
          amount_paid_cents: 1900,
          created_seconds: 1_780_272_000,
          paid_seconds: 1_780_272_000,
          priceId,
          subscriptionIdOrExpanded: stripeSubscriptionId,
          metadata,
          invoicePaymentId: `inpay_track_blocked_${Math.random()}`,
          invoicePayment: {
            type: 'charge',
            charge: makeFingerprintCharge(`ch_track_blocked_${Math.random()}`, 'card', fingerprint),
          },
          billingReason: 'subscription_create',
        }),
        stripe: {
          subscriptions: {
            retrieve: jest.fn(async () =>
              makeStripeSubscription({
                id: stripeSubscriptionId,
                start_date_seconds: 1_780_272_000,
                metadata,
              })
            ),
            cancel: jest.fn(async () => ({ id: stripeSubscriptionId })),
          },
          refunds: { create: jest.fn(async () => ({ id: 're_track_blocked' })) },
        } as unknown as Stripe,
      });

      expect(trackingMock.trackKiloPassPurchaseCompleted).toHaveBeenCalledTimes(0);
    });

    test('billing_reason subscription_create with pre-existing subscription row maps to initial', async () => {
      const trackingMock = getPosthogTrackingMock();
      const { handleKiloPassInvoicePaid } =
        await import('@/lib/kilo-pass/stripe-handlers-invoice-paid');

      const user = await insertTestUser({ total_microdollars_acquired: 0, microdollars_used: 0 });
      const stripeSubId = `sub_track_preexist_${Math.random()}`;
      const meta = kiloPassMetadata({
        kiloUserId: user.id,
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
      });
      await db.insert(kilo_pass_subscriptions).values({
        kilo_user_id: user.id,
        payment_provider: KiloPassPaymentProvider.Stripe,
        provider_subscription_id: stripeSubId,
        stripe_subscription_id: stripeSubId,
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
        status: 'active',
        started_at: '2026-01-01T00:00:00.000Z',
      });
      const subscription = makeStripeSubscription({
        id: stripeSubId,
        start_date_seconds: 1_735_689_600,
        metadata: meta,
      });
      const priceId = await getKiloPassPriceId({
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
      });

      await handleKiloPassInvoicePaid({
        eventId: `evt_track_preexist_${Math.random()}`,
        invoice: makeStripeInvoice({
          id: `inv_track_preexist_${Math.random()}`,
          amount_paid_cents: 1900,
          created_seconds: 1_735_689_600,
          priceId,
          subscriptionIdOrExpanded: stripeSubId,
          metadata: meta,
          billingReason: 'subscription_create',
        }),
        stripe: {
          subscriptions: { retrieve: jest.fn(async () => subscription) },
        } as unknown as Stripe,
      });

      expect(trackingMock.trackKiloPassPurchaseCompleted).toHaveBeenCalledTimes(1);
      expect(trackingMock.trackKiloPassPurchaseCompleted).toHaveBeenCalledWith(
        expect.objectContaining({ purchaseKind: 'initial' })
      );
    });

    test('null billing_reason maps to unknown and still emits', async () => {
      const trackingMock = getPosthogTrackingMock();
      const { handleKiloPassInvoicePaid } =
        await import('@/lib/kilo-pass/stripe-handlers-invoice-paid');

      const user = await insertTestUser({ total_microdollars_acquired: 0, microdollars_used: 0 });
      const stripeSubId = `sub_track_unknown_${Math.random()}`;
      const meta = kiloPassMetadata({
        kiloUserId: user.id,
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
      });
      const subscription = makeStripeSubscription({
        id: stripeSubId,
        start_date_seconds: 1_735_689_600,
        metadata: meta,
      });
      const priceId = await getKiloPassPriceId({
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
      });

      await handleKiloPassInvoicePaid({
        eventId: `evt_track_unknown_${Math.random()}`,
        invoice: makeStripeInvoice({
          id: `inv_track_unknown_${Math.random()}`,
          amount_paid_cents: 1900,
          created_seconds: 1_735_689_600,
          priceId,
          subscriptionIdOrExpanded: stripeSubId,
          metadata: meta,
          billingReason: null,
        }),
        stripe: {
          subscriptions: { retrieve: jest.fn(async () => subscription) },
        } as unknown as Stripe,
      });

      expect(trackingMock.trackKiloPassPurchaseCompleted).toHaveBeenCalledTimes(1);
      expect(trackingMock.trackKiloPassPurchaseCompleted).toHaveBeenCalledWith(
        expect.objectContaining({ purchaseKind: 'unknown' })
      );
    });
  });

  test('returns early when invoice does not look like Kilo Pass (no DB side effects)', async () => {
    const { handleKiloPassInvoicePaid } =
      await import('@/lib/kilo-pass/stripe-handlers-invoice-paid');

    const retrieve = jest.fn();
    const stripe = {
      subscriptions: {
        retrieve,
      },
    };

    const invoice = makeStripeInvoice({
      id: `inv_non_kilo_${Math.random()}`,
      amount_paid_cents: 1900,
      created_seconds: 1_735_689_600,
      priceId: null,
      subscriptionIdOrExpanded: null,
      metadata: null,
    });

    await handleKiloPassInvoicePaid({
      eventId: 'evt_test_1',
      invoice,
      stripe: stripe as unknown as Stripe,
    });

    expect(retrieve).not.toHaveBeenCalled();

    const subs = await db.select({ id: kilo_pass_subscriptions.id }).from(kilo_pass_subscriptions);
    expect(subs).toHaveLength(0);
  });

  test('throws when Kilo Pass invoice has no subscription reference', async () => {
    const { handleKiloPassInvoicePaid } =
      await import('@/lib/kilo-pass/stripe-handlers-invoice-paid');

    const priceId = await getKiloPassPriceId({
      tier: KiloPassTier.Tier19,
      cadence: KiloPassCadence.Monthly,
    });
    const invoice = makeStripeInvoice({
      id: `inv_missing_sub_${Math.random()}`,
      amount_paid_cents: 1900,
      created_seconds: 1_735_689_600,
      priceId,
      subscriptionIdOrExpanded: null,
      metadata: null,
    });

    const retrieve = jest.fn();
    const stripe = {
      subscriptions: {
        retrieve,
      },
    };

    await expect(
      handleKiloPassInvoicePaid({
        eventId: 'evt_test_2',
        invoice,
        stripe: stripe as unknown as Stripe,
      })
    ).rejects.toThrow('Kilo Pass invoice has no subscription reference');

    expect(retrieve).not.toHaveBeenCalled();
  });

  test('positive initial exact-card purchase stores first claim and shares settlement resolution', async () => {
    const { handleKiloPassInvoicePaid } =
      await import('@/lib/kilo-pass/stripe-handlers-invoice-paid');
    const user = await insertTestUser({ total_microdollars_acquired: 0, microdollars_used: 0 });
    const stripeSubscriptionId = `sub_accepted_${Math.random()}`;
    const stripeInvoiceId = `in_accepted_${Math.random()}`;
    const paymentIntentId = `pi_accepted_${Math.random()}`;
    const fingerprint = `fp_accepted_${Math.random()}`;
    const metadata = kiloPassMetadata({
      kiloUserId: user.id,
      tier: KiloPassTier.Tier19,
      cadence: KiloPassCadence.Monthly,
    });
    const paymentIntentRetrieve = jest.fn(async (id: string, _options?: { expand?: string[] }) =>
      makeFingerprintPaymentIntent(id, 'card', fingerprint)
    );
    const priceId = await getKiloPassPriceId({
      tier: KiloPassTier.Tier19,
      cadence: KiloPassCadence.Monthly,
    });

    await handleKiloPassInvoicePaid({
      eventId: 'evt_accepted_initial',
      invoice: makeStripeInvoice({
        id: stripeInvoiceId,
        amount_paid_cents: 1900,
        created_seconds: 1_780_272_000,
        paid_seconds: 1_780_272_000,
        priceId,
        subscriptionIdOrExpanded: stripeSubscriptionId,
        metadata,
        invoicePaymentId: `inpay_${Math.random()}`,
        paymentIntentId,
        billingReason: 'subscription_create',
      }),
      stripe: {
        subscriptions: {
          retrieve: jest.fn(async () =>
            makeStripeSubscription({
              id: stripeSubscriptionId,
              start_date_seconds: 1_780_272_000,
              metadata,
            })
          ),
        },
        paymentIntents: { retrieve: paymentIntentRetrieve },
      } as unknown as Stripe,
    });

    const claim = await db.query.kilo_pass_welcome_promo_payment_fingerprint_claims.findFirst({
      where: eq(kilo_pass_welcome_promo_payment_fingerprint_claims.stripe_fingerprint, fingerprint),
    });
    expect(claim?.source_stripe_invoice_id).toBe(stripeInvoiceId);
    expect(
      paymentIntentRetrieve.mock.calls.filter(call => call[1]?.expand?.includes('payment_method'))
    ).toHaveLength(1);
  });

  test.each([
    ['monthly', KiloPassCadence.Monthly],
    ['yearly', KiloPassCadence.Yearly],
  ])(
    'duplicate initial %s purchase blocks before credits, referrals, and affiliate processing',
    async (_label, cadence) => {
      const { handleKiloPassInvoicePaid } =
        await import('@/lib/kilo-pass/stripe-handlers-invoice-paid');
      const user = await insertTestUser({ total_microdollars_acquired: 0, microdollars_used: 0 });
      const firstClaimant = await insertTestUser();
      const fingerprint = `fp_blocked_${Math.random()}`;
      const [firstClaimantSubscription] = await db
        .insert(kilo_pass_subscriptions)
        .values({
          kilo_user_id: firstClaimant.id,
          payment_provider: KiloPassPaymentProvider.Stripe,
          provider_subscription_id: 'sub_existing_winner',
          stripe_subscription_id: 'sub_existing_winner',
          tier: KiloPassTier.Tier19,
          cadence: KiloPassCadence.Monthly,
          status: 'active',
        })
        .returning({ id: kilo_pass_subscriptions.id });
      await db.insert(kilo_pass_issuances).values({
        kilo_pass_subscription_id: firstClaimantSubscription.id,
        issue_month: '2026-06-01',
        source: KiloPassIssuanceSource.StripeInvoice,
        stripe_invoice_id: 'in_existing_winner',
      });
      await db.insert(kilo_pass_welcome_promo_payment_fingerprint_claims).values({
        stripe_payment_method_type: KiloPassWelcomePromoPaymentFingerprintType.Card,
        stripe_fingerprint: fingerprint,
        source_stripe_invoice_id: 'in_existing_winner',
      });
      const stripeSubscriptionId = `sub_blocked_${Math.random()}`;
      const stripeInvoiceId = `in_blocked_${Math.random()}`;
      const metadata = kiloPassMetadata({
        kiloUserId: user.id,
        tier: KiloPassTier.Tier19,
        cadence,
      });
      const cancel = jest.fn(async (...args: unknown[]) => {
        void args;
        return { id: stripeSubscriptionId };
      });
      const refund = jest.fn(async (...args: unknown[]) => {
        void args;
        return { id: 're_blocked' };
      });
      const priceId = await getKiloPassPriceId({
        tier: KiloPassTier.Tier19,
        cadence,
      });

      await handleKiloPassInvoicePaid({
        eventId: 'evt_blocked_initial',
        invoice: makeStripeInvoice({
          id: stripeInvoiceId,
          amount_paid_cents: 1900,
          created_seconds: 1_780_272_000,
          paid_seconds: 1_780_272_000,
          priceId,
          subscriptionIdOrExpanded: stripeSubscriptionId,
          metadata,
          invoicePaymentId: 'inpay_blocked',
          invoicePayment: {
            type: 'charge',
            charge: makeFingerprintCharge('ch_blocked', 'card', fingerprint),
          },
          billingReason: 'subscription_create',
        }),
        stripe: {
          subscriptions: {
            retrieve: jest.fn(async () =>
              makeStripeSubscription({
                id: stripeSubscriptionId,
                start_date_seconds: 1_780_272_000,
                metadata,
              })
            ),
            cancel,
          },
          refunds: { create: refund },
        } as unknown as Stripe,
      });

      expect(cancel).toHaveBeenCalled();
      expect(refund).toHaveBeenCalledWith(
        expect.objectContaining({ charge: 'ch_blocked', reason: 'duplicate' }),
        expect.objectContaining({
          idempotencyKey: `kilo-pass-duplicate-card-refund:${stripeInvoiceId}`,
        })
      );
      expect(
        await db.query.kilo_pass_issuances.findFirst({
          where: eq(kilo_pass_issuances.stripe_invoice_id, stripeInvoiceId),
        })
      ).toBeUndefined();
      expect(
        await db.query.credit_transactions.findFirst({
          where: eq(credit_transactions.kilo_user_id, user.id),
        })
      ).toBeUndefined();
      const subscription = await db.query.kilo_pass_subscriptions.findFirst({
        where: eq(kilo_pass_subscriptions.stripe_subscription_id, stripeSubscriptionId),
      });
      expect(subscription?.status).toBe('canceled');
      const blockedUser = await db.query.kilocode_users.findFirst({
        where: eq(kilocode_users.id, user.id),
      });
      expect(blockedUser?.blocked_reason).toBe('kilo_pass_duplicate_card');
      const audit = await db.query.kilo_pass_audit_log.findFirst({
        where: and(
          eq(kilo_pass_audit_log.stripe_invoice_id, stripeInvoiceId),
          eq(kilo_pass_audit_log.action, KiloPassAuditLogAction.DuplicateCardSubscriptionCanceled)
        ),
      });
      expect(audit?.payload_json).toMatchObject({
        fingerprintDigest: digestCardFingerprint(fingerprint),
        firstClaimSourceStripeInvoiceId: 'in_existing_winner',
        matchedKiloUserId: firstClaimant.id,
        matchedStripeSubscriptionId: 'sub_existing_winner',
      });
      expect(JSON.stringify(audit?.payload_json)).not.toContain(fingerprint);
    }
  );

  test('duplicate-card cancellation commits the invoice decision when a copy-off target is hold-enrolled', async () => {
    const { handleKiloPassInvoicePaid } =
      await import('@/lib/kilo-pass/stripe-handlers-invoice-paid');
    const user = await insertTestUser();
    const subscriptionId = `sub_copyoff_held_${randomUUID()}`;
    const invoiceId = `in_copyoff_held_${randomUUID()}`;
    const eventId = `evt_copyoff_held_${randomUUID()}`;
    const metadata = kiloPassMetadata({
      kiloUserId: user.id,
      tier: KiloPassTier.Tier19,
      cadence: KiloPassCadence.Monthly,
    });
    await db.insert(uts_web_authority_versions).values({
      stream: 'user',
      subject: user.id,
      source_version: 40,
      hold_required: true,
    });
    await db.insert(kilo_pass_subscriptions).values({
      kilo_user_id: user.id,
      payment_provider: KiloPassPaymentProvider.Stripe,
      provider_subscription_id: subscriptionId,
      stripe_subscription_id: subscriptionId,
      tier: KiloPassTier.Tier19,
      cadence: KiloPassCadence.Monthly,
      status: 'active',
    });
    await db.insert(kilo_pass_audit_log).values({
      action: KiloPassAuditLogAction.DuplicateCardSubscriptionCanceled,
      result: KiloPassAuditLogResult.SkippedIdempotent,
      kilo_user_id: user.id,
      stripe_event_id: `evt_prior_block_${randomUUID()}`,
      stripe_invoice_id: invoiceId,
      stripe_subscription_id: subscriptionId,
      payload_json: { outcome: 'duplicate_card_blocked' },
    });
    const priceId = await getKiloPassPriceId({
      tier: KiloPassTier.Tier19,
      cadence: KiloPassCadence.Monthly,
    });
    const flags = jest.replaceProperty(process, 'env', {
      ...process.env,
      VERCEL: '1' as const,
      VERCEL_ENV: 'preview',
      VERCEL_TARGET_ENV: 'preview',
    });
    try {
      await expect(
        handleKiloPassInvoicePaid({
          eventId,
          invoice: makeStripeInvoice({
            id: invoiceId,
            amount_paid_cents: 1900,
            created_seconds: 1_780_272_000,
            priceId,
            subscriptionIdOrExpanded: subscriptionId,
            metadata,
            billingReason: 'subscription_create',
          }),
          stripe: {
            subscriptions: {
              retrieve: jest.fn(async () =>
                makeStripeSubscription({
                  id: subscriptionId,
                  start_date_seconds: 1_780_272_000,
                  metadata,
                })
              ),
              cancel: jest.fn(),
            },
          } as unknown as Stripe,
        })
      ).rejects.toThrow('Could not confirm the authority change');
      await expect(
        db.query.kilo_pass_subscriptions.findFirst({
          where: eq(kilo_pass_subscriptions.stripe_subscription_id, subscriptionId),
        })
      ).resolves.toMatchObject({ status: 'canceled' });
      await expect(
        db.query.kilo_pass_audit_log.findFirst({
          where: and(
            eq(kilo_pass_audit_log.stripe_event_id, eventId),
            eq(kilo_pass_audit_log.action, KiloPassAuditLogAction.DuplicateCardSubscriptionCanceled)
          ),
        })
      ).resolves.toBeDefined();
      const after = await db.query.kilocode_users.findFirst({
        where: eq(kilocode_users.id, user.id),
      });
      expect(after?.blocked_reason).toBeNull();
    } finally {
      flags.restore();
      await db
        .delete(uts_web_authority_versions)
        .where(eq(uts_web_authority_versions.subject, user.id));
    }
  });

  test('duplicate-card cancellation closes an existing open pause event', async () => {
    const { handleKiloPassInvoicePaid } =
      await import('@/lib/kilo-pass/stripe-handlers-invoice-paid');
    const user = await insertTestUser({ total_microdollars_acquired: 0, microdollars_used: 0 });
    const firstClaimant = await insertTestUser();
    const fingerprint = `fp_paused_blocked_${Math.random()}`;
    const [firstClaimantSubscription] = await db
      .insert(kilo_pass_subscriptions)
      .values({
        kilo_user_id: firstClaimant.id,
        payment_provider: KiloPassPaymentProvider.Stripe,
        provider_subscription_id: 'sub_existing_winner',
        stripe_subscription_id: 'sub_existing_winner',
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
        status: 'active',
      })
      .returning({ id: kilo_pass_subscriptions.id });
    await db.insert(kilo_pass_issuances).values({
      kilo_pass_subscription_id: firstClaimantSubscription.id,
      issue_month: '2026-06-01',
      source: KiloPassIssuanceSource.StripeInvoice,
      stripe_invoice_id: 'in_existing_winner',
    });
    await db.insert(kilo_pass_welcome_promo_payment_fingerprint_claims).values({
      stripe_payment_method_type: KiloPassWelcomePromoPaymentFingerprintType.Card,
      stripe_fingerprint: fingerprint,
      source_stripe_invoice_id: 'in_existing_winner',
    });
    const stripeSubscriptionId = `sub_paused_blocked_${Math.random()}`;
    const stripeInvoiceId = `in_paused_blocked_${Math.random()}`;
    const [pausedSubscription] = await db
      .insert(kilo_pass_subscriptions)
      .values({
        kilo_user_id: user.id,
        payment_provider: KiloPassPaymentProvider.Stripe,
        provider_subscription_id: stripeSubscriptionId,
        stripe_subscription_id: stripeSubscriptionId,
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
        status: 'active',
      })
      .returning({ id: kilo_pass_subscriptions.id });
    await db.insert(kilo_pass_pause_events).values({
      kilo_pass_subscription_id: pausedSubscription.id,
      paused_at: '2026-06-01T00:00:00.000Z',
      resumes_at: null,
    });
    const metadata = kiloPassMetadata({
      kiloUserId: user.id,
      tier: KiloPassTier.Tier19,
      cadence: KiloPassCadence.Monthly,
    });
    const priceId = await getKiloPassPriceId({
      tier: KiloPassTier.Tier19,
      cadence: KiloPassCadence.Monthly,
    });

    await handleKiloPassInvoicePaid({
      eventId: 'evt_paused_blocked_initial',
      invoice: makeStripeInvoice({
        id: stripeInvoiceId,
        amount_paid_cents: 1900,
        created_seconds: 1_780_272_000,
        paid_seconds: 1_780_272_000,
        priceId,
        subscriptionIdOrExpanded: stripeSubscriptionId,
        metadata,
        invoicePaymentId: 'inpay_paused_blocked',
        invoicePayment: {
          type: 'charge',
          charge: makeFingerprintCharge('ch_paused_blocked', 'card', fingerprint),
        },
        billingReason: 'subscription_create',
      }),
      stripe: {
        subscriptions: {
          retrieve: jest.fn(async () =>
            makeStripeSubscription({
              id: stripeSubscriptionId,
              start_date_seconds: 1_780_272_000,
              metadata,
            })
          ),
          cancel: jest.fn(async () => ({ id: stripeSubscriptionId })),
        },
        refunds: { create: jest.fn(async () => ({ id: 're_paused_blocked' })) },
      } as unknown as Stripe,
    });

    const subscription = await db.query.kilo_pass_subscriptions.findFirst({
      where: eq(kilo_pass_subscriptions.id, pausedSubscription.id),
    });
    expect(subscription?.status).toBe('canceled');
    const pauseEvents = await db
      .select({ resumedAt: kilo_pass_pause_events.resumed_at })
      .from(kilo_pass_pause_events)
      .where(eq(kilo_pass_pause_events.kilo_pass_subscription_id, pausedSubscription.id));
    expect(pauseEvents).toHaveLength(1);
    expect(pauseEvents[0]?.resumedAt).not.toBeNull();
    expect(new Date(pauseEvents[0]!.resumedAt!).toISOString()).toBe(
      new Date(subscription!.ended_at!).toISOString()
    );
  });

  test('duplicate-card cancellation rolls back when the selector-off account block fails', async () => {
    // Load the handler after beforeEach has installed the fixture price IDs.
    const { handleKiloPassInvoicePaid } =
      await import('@/lib/kilo-pass/stripe-handlers-invoice-paid');
    const user = await insertTestUser();
    const subscriptionId = `sub_atomic_${randomUUID()}`;
    const invoiceId = `in_atomic_${randomUUID()}`;
    const eventId = `evt_atomic_${randomUUID()}`;
    const metadata = kiloPassMetadata({
      kiloUserId: user.id,
      tier: KiloPassTier.Tier19,
      cadence: KiloPassCadence.Monthly,
    });
    await db.insert(kilo_pass_subscriptions).values({
      kilo_user_id: user.id,
      payment_provider: KiloPassPaymentProvider.Stripe,
      provider_subscription_id: subscriptionId,
      stripe_subscription_id: subscriptionId,
      tier: KiloPassTier.Tier19,
      cadence: KiloPassCadence.Monthly,
      status: 'active',
    });
    await db.insert(kilo_pass_audit_log).values({
      action: KiloPassAuditLogAction.DuplicateCardSubscriptionCanceled,
      result: KiloPassAuditLogResult.SkippedIdempotent,
      kilo_user_id: user.id,
      stripe_event_id: `evt_prior_block_${randomUUID()}`,
      stripe_invoice_id: invoiceId,
      stripe_subscription_id: subscriptionId,
      payload_json: { outcome: 'duplicate_card_blocked' },
    });
    const priceId = await getKiloPassPriceId({
      tier: KiloPassTier.Tier19,
      cadence: KiloPassCadence.Monthly,
    });
    const flags = jest.replaceProperty(process, 'env', {
      ...process.env,
      VERCEL: '1' as const,
      VERCEL_ENV: 'preview',
      VERCEL_TARGET_ENV: 'preview',
    });
    const cancel = jest.fn();
    try {
      await db.execute(sql`
        ALTER TABLE ${kilocode_users} ADD CONSTRAINT fixture_reject_duplicate_card_block
        CHECK (blocked_reason IS DISTINCT FROM 'kilo_pass_duplicate_card') NOT VALID
      `);
      await expect(
        handleKiloPassInvoicePaid({
          eventId,
          invoice: makeStripeInvoice({
            id: invoiceId,
            amount_paid_cents: 1900,
            created_seconds: 1_780_272_000,
            priceId,
            subscriptionIdOrExpanded: subscriptionId,
            metadata,
            billingReason: 'subscription_create',
          }),
          stripe: {
            subscriptions: {
              retrieve: jest.fn(async () =>
                makeStripeSubscription({
                  id: subscriptionId,
                  start_date_seconds: 1_780_272_000,
                  metadata,
                })
              ),
              cancel,
            },
          } as unknown as Stripe,
        })
      ).rejects.toMatchObject({ cause: { constraint: 'fixture_reject_duplicate_card_block' } });
      await expect(
        db.query.kilo_pass_subscriptions.findFirst({
          where: eq(kilo_pass_subscriptions.stripe_subscription_id, subscriptionId),
        })
      ).resolves.toMatchObject({ status: 'active', ended_at: null });
      await expect(
        db.query.kilo_pass_audit_log.findFirst({
          where: and(
            eq(kilo_pass_audit_log.stripe_event_id, eventId),
            eq(kilo_pass_audit_log.action, KiloPassAuditLogAction.DuplicateCardSubscriptionCanceled)
          ),
        })
      ).resolves.toBeUndefined();
      expect(cancel).not.toHaveBeenCalled();
    } finally {
      flags.restore();
      await db.execute(sql`
        ALTER TABLE ${kilocode_users} DROP CONSTRAINT IF EXISTS fixture_reject_duplicate_card_block
      `);
    }
  });

  test('duplicate-card replay retries refund when cancellation audit exists without refund audit', async () => {
    const { handleKiloPassInvoicePaid } =
      await import('@/lib/kilo-pass/stripe-handlers-invoice-paid');
    const user = await insertTestUser({ total_microdollars_acquired: 0, microdollars_used: 0 });
    const stripeSubscriptionId = `sub_refund_retry_${Math.random()}`;
    const stripeInvoiceId = `in_refund_retry_${Math.random()}`;
    const metadata = kiloPassMetadata({
      kiloUserId: user.id,
      tier: KiloPassTier.Tier19,
      cadence: KiloPassCadence.Monthly,
    });
    await db.insert(kilo_pass_audit_log).values([
      {
        action: KiloPassAuditLogAction.DuplicateCardSubscriptionCanceled,
        result: KiloPassAuditLogResult.SkippedIdempotent,
        kilo_user_id: user.id,
        stripe_event_id: 'evt_existing_block',
        stripe_invoice_id: stripeInvoiceId,
        stripe_subscription_id: stripeSubscriptionId,
        payload_json: {
          outcome: 'duplicate_card_blocked',
          fingerprintDigest: 'd'.repeat(64),
          firstClaimSourceStripeInvoiceId: 'in_existing_winner',
          firstClaimedAt: '2026-06-05T12:00:00.000Z',
          matchedKiloUserId: 'first_claimant',
          matchedStripeSubscriptionId: 'sub_existing_winner',
        },
      },
      {
        action: KiloPassAuditLogAction.DuplicateCardSubscriptionCanceled,
        result: KiloPassAuditLogResult.Success,
        kilo_user_id: user.id,
        stripe_event_id: 'evt_existing_cancel',
        stripe_invoice_id: stripeInvoiceId,
        stripe_subscription_id: stripeSubscriptionId,
        payload_json: {
          outcome: 'subscription_cancellation',
          canceledStripeSubscriptionId: stripeSubscriptionId,
        },
      },
    ]);
    const cancel = jest.fn();
    const refund = jest.fn(async (...args: unknown[]) => {
      void args;
      return { id: 're_refund_retry' };
    });
    const priceId = await getKiloPassPriceId({
      tier: KiloPassTier.Tier19,
      cadence: KiloPassCadence.Monthly,
    });

    await handleKiloPassInvoicePaid({
      eventId: 'evt_refund_retry',
      invoice: makeStripeInvoice({
        id: stripeInvoiceId,
        amount_paid_cents: 1900,
        created_seconds: 1_780_272_000,
        paid_seconds: 1_780_272_000,
        priceId,
        subscriptionIdOrExpanded: stripeSubscriptionId,
        metadata,
        invoicePaymentId: 'inpay_refund_retry',
        invoicePayment: {
          type: 'charge',
          charge: makeFingerprintCharge('ch_refund_retry', 'card', 'fp_refund_retry'),
        },
        billingReason: 'subscription_create',
      }),
      stripe: {
        subscriptions: {
          retrieve: jest.fn(async () =>
            makeStripeSubscription({
              id: stripeSubscriptionId,
              start_date_seconds: 1_780_272_000,
              metadata,
            })
          ),
          cancel,
        },
        refunds: { create: refund },
      } as unknown as Stripe,
    });

    expect(cancel).not.toHaveBeenCalled();
    expect(refund).toHaveBeenCalledWith(
      expect.objectContaining({ charge: 'ch_refund_retry', reason: 'duplicate' }),
      expect.objectContaining({
        idempotencyKey: `kilo-pass-duplicate-card-refund:${stripeInvoiceId}`,
      })
    );
    const auditRows = await db
      .select({ payload: kilo_pass_audit_log.payload_json })
      .from(kilo_pass_audit_log)
      .where(eq(kilo_pass_audit_log.stripe_invoice_id, stripeInvoiceId));
    expect(
      auditRows.some(
        row => row.payload.outcome === 'refund' && row.payload.stripeRefundId === 're_refund_retry'
      )
    ).toBe(true);
  });

  test('committed fail-open initial purchase cannot be retroactively reclassified on replay', async () => {
    const { handleKiloPassInvoicePaid } =
      await import('@/lib/kilo-pass/stripe-handlers-invoice-paid');
    const user = await insertTestUser({ total_microdollars_acquired: 0, microdollars_used: 0 });
    const stripeSubscriptionId = `sub_fail_open_replay_${Math.random()}`;
    const stripeInvoiceId = `in_fail_open_replay_${Math.random()}`;
    const paymentIntentId = `pi_fail_open_replay_${Math.random()}`;
    const fingerprint = `fp_fail_open_replay_${Math.random()}`;
    const metadata = kiloPassMetadata({
      kiloUserId: user.id,
      tier: KiloPassTier.Tier19,
      cadence: KiloPassCadence.Monthly,
    });
    const subscription = makeStripeSubscription({
      id: stripeSubscriptionId,
      start_date_seconds: 1_780_272_000,
      metadata,
    });
    const invoice = makeStripeInvoice({
      id: stripeInvoiceId,
      amount_paid_cents: 1900,
      created_seconds: 1_780_272_000,
      paid_seconds: 1_780_272_000,
      priceId: await getKiloPassPriceId({
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
      }),
      subscriptionIdOrExpanded: stripeSubscriptionId,
      metadata,
      invoicePaymentId: 'inpay_fail_open_replay',
      paymentIntentId,
      billingReason: 'subscription_create',
    });

    await handleKiloPassInvoicePaid({
      eventId: 'evt_fail_open_first',
      invoice,
      stripe: {
        subscriptions: { retrieve: jest.fn(async () => subscription) },
        paymentIntents: {
          retrieve: jest.fn(async () => Promise.reject(new Error('lookup failed'))),
        },
      } as unknown as Stripe,
    });
    await handleKiloPassInvoicePaid({
      eventId: 'evt_fail_open_replay',
      invoice,
      stripe: {
        subscriptions: { retrieve: jest.fn(async () => subscription) },
        paymentIntents: {
          retrieve: jest.fn(async () =>
            makeFingerprintPaymentIntent(paymentIntentId, 'card', fingerprint)
          ),
        },
      } as unknown as Stripe,
    });

    expect(
      await db.query.kilo_pass_issuances.findFirst({
        where: eq(kilo_pass_issuances.stripe_invoice_id, stripeInvoiceId),
      })
    ).toBeTruthy();
    expect(
      await db.query.kilo_pass_welcome_promo_payment_fingerprint_claims.findFirst({
        where: eq(
          kilo_pass_welcome_promo_payment_fingerprint_claims.stripe_fingerprint,
          fingerprint
        ),
      })
    ).toMatchObject({ source_stripe_invoice_id: stripeInvoiceId });
  });

  test('monthly: attributed paid invoice queues Impact sale from settled invoice facts', async () => {
    const { handleKiloPassInvoicePaid } =
      await import('@/lib/kilo-pass/stripe-handlers-invoice-paid');

    const user = await insertTestUser({ total_microdollars_acquired: 0, microdollars_used: 0 });
    await seedDeliveredImpactSignupEvent(user.id, user.google_user_email);

    const stripeSubId = `sub_affiliate_${Math.random()}`;
    const meta = kiloPassMetadata({
      kiloUserId: user.id,
      tier: KiloPassTier.Tier19,
      cadence: KiloPassCadence.Monthly,
    });
    const subscription = makeStripeSubscription({
      id: stripeSubId,
      start_date_seconds: 1_767_225_600,
      metadata: meta,
    });
    const stripe = {
      subscriptions: {
        retrieve: jest.fn(async () => subscription),
      },
    };
    const priceId = await getKiloPassPriceId({
      tier: KiloPassTier.Tier19,
      cadence: KiloPassCadence.Monthly,
    });
    const invoiceId = `inv_affiliate_${Math.random()}`;
    const invoice = makeStripeInvoice({
      id: invoiceId,
      amount_paid_cents: 1234,
      currency: 'eur',
      period_start_seconds: 1_767_225_600,
      created_seconds: 1_767_225_600,
      paid_seconds: 1_767_830_400,
      priceId,
      subscriptionIdOrExpanded: stripeSubId,
      metadata: meta,
    });

    await handleKiloPassInvoicePaid({
      eventId: 'evt_affiliate_sale',
      invoice,
      stripe: stripe as unknown as Stripe,
    });

    const events = await db
      .select()
      .from(user_affiliate_events)
      .where(eq(user_affiliate_events.user_id, user.id));
    expect(events.map(event => event.event_type).sort()).toEqual(['sale', 'signup']);

    const saleEvent = events.find(event => event.event_type === 'sale');
    expect(saleEvent).toEqual(
      expect.objectContaining({
        delivery_state: 'queued',
        dedupe_key: `affiliate:impact:sale:${invoiceId}`,
        payload_json: expect.objectContaining({
          orderId: invoiceId,
          amount: 12.34,
          currencyCode: 'eur',
          eventDate: '2026-01-08T00:00:00.000Z',
          itemCategory: 'kilo-pass-tier-19-monthly',
          itemName: 'Kilo Pass Tier 19 Monthly',
          itemSku: priceId,
        }),
      })
    );
  });

  test('monthly: discounted settlement reports product amount and excludes the service fee', async () => {
    const trackingMock = getPosthogTrackingMock();
    const { handleKiloPassInvoicePaid } =
      await import('@/lib/kilo-pass/stripe-handlers-invoice-paid');
    const user = await insertTestUser({ total_microdollars_acquired: 0, microdollars_used: 0 });
    await seedDeliveredImpactSignupEvent(user.id, user.google_user_email);
    const stripeSubId = `sub_affiliate_discount_${Math.random()}`;
    const meta = kiloPassMetadata({
      kiloUserId: user.id,
      tier: KiloPassTier.Tier49,
      cadence: KiloPassCadence.Monthly,
    });
    const subscription = makeStripeSubscription({
      id: stripeSubId,
      start_date_seconds: SERVICE_FEE_ACTIVATION_UNIX_SECONDS,
      metadata: meta,
    });
    const priceId = await getKiloPassPriceId({
      tier: KiloPassTier.Tier49,
      cadence: KiloPassCadence.Monthly,
    });
    const invoiceId = `inv_affiliate_discount_${Math.random()}`;
    const assessmentKey = await persistPersonalKiloPassAssessment({
      invoiceId,
      kiloUserId: user.id,
      eligibleSubtotalMinor: 4_900,
      chargedFeeMinor: 245,
    });
    const invoice = attachSettledKiloPassLines(
      makeStripeInvoice({
        id: invoiceId,
        amount_paid_cents: 4_116,
        currency: 'usd',
        period_start_seconds: SERVICE_FEE_ACTIVATION_UNIX_SECONDS,
        created_seconds: SERVICE_FEE_ACTIVATION_UNIX_SECONDS,
        paid_seconds: SERVICE_FEE_ACTIVATION_UNIX_SECONDS + 10,
        priceId,
        subscriptionIdOrExpanded: stripeSubId,
        metadata: meta,
        billingReason: 'subscription_cycle',
      }),
      {
        priceId,
        assessmentKey,
        productMinor: 3_920,
        feeMinor: 196,
        listProductMinor: 4_900,
        listFeeMinor: 245,
      }
    );

    await handleKiloPassInvoicePaid({
      eventId: 'evt_affiliate_discount',
      invoice,
      stripe: {
        subscriptions: {
          retrieve: jest.fn(async () => subscription),
        },
      } as unknown as Stripe,
    });

    expect(trackingMock.trackKiloPassPurchaseCompleted).toHaveBeenCalledWith(
      expect.objectContaining({
        amountPaidUsd: 39.2,
        stripeInvoiceId: invoiceId,
      })
    );
    const events = await db
      .select()
      .from(user_affiliate_events)
      .where(eq(user_affiliate_events.user_id, user.id));
    const saleEvent = events.find(event => event.event_type === 'sale');
    expect(saleEvent).toEqual(
      expect.objectContaining({
        payload_json: expect.objectContaining({
          orderId: invoiceId,
          amount: 39.2,
          currencyCode: 'usd',
          itemCategory: 'kilo-pass-tier-49-monthly',
        }),
      })
    );
    expect(saleEvent?.payload_json.amount).not.toBe(41.16);
  });

  test('product analytics fallback never uses a fee-inclusive gross amount', async () => {
    const trackingMock = getPosthogTrackingMock();
    const { handleKiloPassInvoicePaid } =
      await import('@/lib/kilo-pass/stripe-handlers-invoice-paid');
    const user = await insertTestUser({ total_microdollars_acquired: 0, microdollars_used: 0 });
    await seedDeliveredImpactSignupEvent(user.id, user.google_user_email);
    const stripeSubId = `sub_affiliate_gross_${Math.random()}`;
    const meta = kiloPassMetadata({
      kiloUserId: user.id,
      tier: KiloPassTier.Tier49,
      cadence: KiloPassCadence.Monthly,
    });
    const subscription = makeStripeSubscription({
      id: stripeSubId,
      start_date_seconds: SERVICE_FEE_ACTIVATION_UNIX_SECONDS,
      metadata: meta,
    });
    const priceId = await getKiloPassPriceId({
      tier: KiloPassTier.Tier49,
      cadence: KiloPassCadence.Monthly,
    });
    const invoiceId = `inv_affiliate_gross_${Math.random()}`;
    const invoice = attachSettledKiloPassLines(
      makeStripeInvoice({
        id: invoiceId,
        amount_paid_cents: 5_145,
        currency: 'usd',
        period_start_seconds: SERVICE_FEE_ACTIVATION_UNIX_SECONDS,
        created_seconds: SERVICE_FEE_ACTIVATION_UNIX_SECONDS,
        paid_seconds: SERVICE_FEE_ACTIVATION_UNIX_SECONDS + 10,
        priceId,
        subscriptionIdOrExpanded: stripeSubId,
        metadata: meta,
        billingReason: 'subscription_cycle',
      }),
      {
        priceId,
        assessmentKey: createInvoiceServiceFeeAssessmentKey(invoiceId),
        productMinor: 4_900,
        feeMinor: 245,
      }
    );

    await handleKiloPassInvoicePaid({
      eventId: 'evt_affiliate_gross',
      invoice,
      stripe: {
        subscriptions: {
          retrieve: jest.fn(async () => subscription),
        },
      } as unknown as Stripe,
    });

    expect(trackingMock.trackKiloPassPurchaseCompleted).toHaveBeenCalledWith(
      expect.objectContaining({
        amountPaidUsd: 49,
        stripeInvoiceId: invoiceId,
      })
    );
    const events = await db
      .select()
      .from(user_affiliate_events)
      .where(eq(user_affiliate_events.user_id, user.id));
    const saleEvent = events.find(event => event.event_type === 'sale');
    expect(saleEvent?.payload_json.amount).toBe(49);
    expect(saleEvent?.payload_json.amount).not.toBe(51.45);
  });

  test('monthly: 100% discount settles zero product and suppresses affiliate sale', async () => {
    const trackingMock = getPosthogTrackingMock();
    const { handleKiloPassInvoicePaid } =
      await import('@/lib/kilo-pass/stripe-handlers-invoice-paid');
    const user = await insertTestUser({ total_microdollars_acquired: 0, microdollars_used: 0 });
    await seedDeliveredImpactSignupEvent(user.id, user.google_user_email);
    const stripeSubId = `sub_affiliate_free_${Math.random()}`;
    const meta = kiloPassMetadata({
      kiloUserId: user.id,
      tier: KiloPassTier.Tier49,
      cadence: KiloPassCadence.Monthly,
    });
    const subscription = makeStripeSubscription({
      id: stripeSubId,
      start_date_seconds: SERVICE_FEE_ACTIVATION_UNIX_SECONDS,
      metadata: meta,
    });
    const priceId = await getKiloPassPriceId({
      tier: KiloPassTier.Tier49,
      cadence: KiloPassCadence.Monthly,
    });
    const invoiceId = `inv_affiliate_free_${Math.random()}`;
    const assessmentKey = await persistPersonalKiloPassAssessment({
      invoiceId,
      kiloUserId: user.id,
      eligibleSubtotalMinor: 4_900,
      chargedFeeMinor: 0,
    });
    const invoice = attachSettledKiloPassLines(
      makeStripeInvoice({
        id: invoiceId,
        amount_paid_cents: 0,
        currency: 'usd',
        period_start_seconds: SERVICE_FEE_ACTIVATION_UNIX_SECONDS,
        created_seconds: SERVICE_FEE_ACTIVATION_UNIX_SECONDS,
        paid_seconds: SERVICE_FEE_ACTIVATION_UNIX_SECONDS + 10,
        priceId,
        subscriptionIdOrExpanded: stripeSubId,
        metadata: meta,
        billingReason: 'subscription_cycle',
      }),
      {
        priceId,
        assessmentKey,
        productMinor: 0,
        feeMinor: 0,
        listProductMinor: 4_900,
        listFeeMinor: 245,
      }
    );

    await handleKiloPassInvoicePaid({
      eventId: 'evt_affiliate_free',
      invoice,
      stripe: {
        subscriptions: {
          retrieve: jest.fn(async () => subscription),
        },
      } as unknown as Stripe,
    });

    expect(trackingMock.trackKiloPassPurchaseCompleted).toHaveBeenCalledWith(
      expect.objectContaining({
        amountPaidUsd: 0,
        stripeInvoiceId: invoiceId,
      })
    );
    const saleEvents = await db
      .select()
      .from(user_affiliate_events)
      .where(
        and(
          eq(user_affiliate_events.user_id, user.id),
          eq(user_affiliate_events.event_type, 'sale')
        )
      );
    expect(saleEvents).toHaveLength(0);
  });

  test('monthly: referral conversion processor suppresses affiliate SALE when referral wins', async () => {
    const processPersonalKiloPassStripePaidConversion = jest.fn(async (_params: unknown) => ({
      shouldEnqueueAffiliateSale: false,
      winningTouchType: 'referral',
      conversionId: 'conversion_referral_winner',
      disqualificationReason: null,
    }));

    try {
      jest.resetModules();
      jest.doMock('@/lib/impact/kilo-pass-referrals', () => ({
        __esModule: true,
        processPersonalKiloPassStripePaidConversion,
      }));

      const { handleKiloPassInvoicePaid } =
        await import('@/lib/kilo-pass/stripe-handlers-invoice-paid');
      const user = await insertTestUser({ total_microdollars_acquired: 0, microdollars_used: 0 });
      await seedDeliveredImpactSignupEvent(user.id, user.google_user_email);
      const stripeSubId = `sub_referral_suppresses_affiliate_${Math.random()}`;
      const meta = kiloPassMetadata({
        kiloUserId: user.id,
        tier: KiloPassTier.Tier49,
        cadence: KiloPassCadence.Monthly,
      });
      const subscription = makeStripeSubscription({
        id: stripeSubId,
        start_date_seconds: 1_767_225_600,
        metadata: meta,
      });
      const priceId = await getKiloPassPriceId({
        tier: KiloPassTier.Tier49,
        cadence: KiloPassCadence.Monthly,
      });
      const invoiceId = `inv_referral_suppresses_affiliate_${Math.random()}`;

      await handleKiloPassInvoicePaid({
        eventId: 'evt_referral_suppresses_affiliate',
        invoice: makeStripeInvoice({
          id: invoiceId,
          amount_paid_cents: 4900,
          period_start_seconds: 1_767_225_600,
          created_seconds: 1_767_225_600,
          paid_seconds: 1_767_225_660,
          priceId,
          subscriptionIdOrExpanded: stripeSubId,
          metadata: meta,
        }),
        stripe: {
          subscriptions: {
            retrieve: jest.fn(async () => subscription),
          },
        } as unknown as Stripe,
      });

      expect(processPersonalKiloPassStripePaidConversion).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: user.id,
          sourcePaymentId: invoiceId,
          amount: 49,
          itemCategory: 'kilo-pass-tier-49-monthly',
          sourceTier: KiloPassTier.Tier49,
          cadence: KiloPassCadence.Monthly,
          welcomePromoEligibilityReason: KiloPassWelcomePromoEligibilityReason.SettlementUnresolved,
        })
      );
      const saleEvents = await db
        .select()
        .from(user_affiliate_events)
        .where(
          and(
            eq(user_affiliate_events.user_id, user.id),
            eq(user_affiliate_events.event_type, 'sale')
          )
        );
      expect(saleEvents).toHaveLength(0);
    } finally {
      jest.dontMock('@/lib/impact/kilo-pass-referrals');
      jest.resetModules();
    }
  });

  test('monthly: sale fallback occurrence time preserves recoverable Stripe charge identity', async () => {
    const observedBeforeHandling = Date.now();
    const { handleKiloPassInvoicePaid } =
      await import('@/lib/kilo-pass/stripe-handlers-invoice-paid');
    const user = await insertTestUser({ total_microdollars_acquired: 0, microdollars_used: 0 });
    await seedDeliveredImpactSignupEvent(user.id, user.google_user_email);
    const stripeSubId = `sub_affiliate_charge_${Math.random()}`;
    const meta = kiloPassMetadata({
      kiloUserId: user.id,
      tier: KiloPassTier.Tier19,
      cadence: KiloPassCadence.Monthly,
    });
    const subscription = makeStripeSubscription({
      id: stripeSubId,
      start_date_seconds: 1_767_225_600,
      metadata: meta,
    });
    const priceId = await getKiloPassPriceId({
      tier: KiloPassTier.Tier19,
      cadence: KiloPassCadence.Monthly,
    });
    const invoiceId = `inv_affiliate_charge_${Math.random()}`;
    const invoice = makeStripeInvoice({
      id: invoiceId,
      amount_paid_cents: 1900,
      period_start_seconds: 1_767_225_600,
      created_seconds: 1_767_225_600,
      priceId,
      subscriptionIdOrExpanded: stripeSubId,
      metadata: meta,
      invoicePaymentId: 'inpay_affiliate_charge',
    });
    const stripe = {
      subscriptions: {
        retrieve: jest.fn(async () => subscription),
      },
      paymentIntents: {
        retrieve: jest.fn(async () => ({ latest_charge: 'ch_kilo_pass_sale' })),
      },
    };

    await handleKiloPassInvoicePaid({
      eventId: 'evt_affiliate_charge',
      invoice,
      stripe: stripe as unknown as Stripe,
    });
    const observedAfterHandling = Date.now();

    const events = await db
      .select()
      .from(user_affiliate_events)
      .where(eq(user_affiliate_events.user_id, user.id));
    const saleEvent = events.find(event => event.event_type === 'sale');
    expect(saleEvent).toEqual(
      expect.objectContaining({
        stripe_charge_id: 'ch_kilo_pass_sale',
        payload_json: expect.objectContaining({
          stripeChargeId: 'ch_kilo_pass_sale',
        }),
      })
    );
    const fallbackEventDate = Date.parse(saleEvent?.payload_json.eventDate ?? '');
    expect(fallbackEventDate).toBeGreaterThanOrEqual(observedBeforeHandling);
    expect(fallbackEventDate).toBeLessThanOrEqual(observedAfterHandling);
  });

  test('monthly: metadata-resolved paid invoice reports an eligible sale without synthesized SKU', async () => {
    const { handleKiloPassInvoicePaid } =
      await import('@/lib/kilo-pass/stripe-handlers-invoice-paid');
    const user = await insertTestUser({ total_microdollars_acquired: 0, microdollars_used: 0 });
    await seedDeliveredImpactSignupEvent(user.id, user.google_user_email);
    const stripeSubId = `sub_affiliate_sku_less_${Math.random()}`;
    const meta = kiloPassMetadata({
      kiloUserId: user.id,
      tier: KiloPassTier.Tier199,
      cadence: KiloPassCadence.Monthly,
    });
    const subscription = makeStripeSubscription({
      id: stripeSubId,
      start_date_seconds: 1_767_225_600,
      metadata: meta,
    });
    const stripe = {
      subscriptions: {
        retrieve: jest.fn(async () => subscription),
      },
    };
    const invoiceId = `inv_affiliate_sku_less_${Math.random()}`;
    const invoice = makeStripeInvoice({
      id: invoiceId,
      amount_paid_cents: 19900,
      period_start_seconds: 1_767_225_600,
      created_seconds: 1_767_225_600,
      paid_seconds: 1_767_225_660,
      priceId: null,
      subscriptionIdOrExpanded: stripeSubId,
      metadata: meta,
    });

    await handleKiloPassInvoicePaid({
      eventId: 'evt_affiliate_sku_less',
      invoice,
      stripe: stripe as unknown as Stripe,
    });

    const events = await db
      .select()
      .from(user_affiliate_events)
      .where(eq(user_affiliate_events.user_id, user.id));
    const saleEvent = events.find(event => event.event_type === 'sale');
    expect(saleEvent?.payload_json).toEqual(
      expect.objectContaining({
        itemCategory: 'kilo-pass-tier-199-monthly',
        itemName: 'Kilo Pass Tier 199 Monthly',
        itemSku: null,
      })
    );
  });

  test.each([
    {
      tier: KiloPassTier.Tier19,
      cadence: KiloPassCadence.Monthly,
      itemCategory: 'kilo-pass-tier-19-monthly',
      itemName: 'Kilo Pass Tier 19 Monthly',
    },
    {
      tier: KiloPassTier.Tier19,
      cadence: KiloPassCadence.Yearly,
      itemCategory: 'kilo-pass-tier-19-yearly',
      itemName: 'Kilo Pass Tier 19 Yearly',
    },
    {
      tier: KiloPassTier.Tier49,
      cadence: KiloPassCadence.Monthly,
      itemCategory: 'kilo-pass-tier-49-monthly',
      itemName: 'Kilo Pass Tier 49 Monthly',
    },
    {
      tier: KiloPassTier.Tier49,
      cadence: KiloPassCadence.Yearly,
      itemCategory: 'kilo-pass-tier-49-yearly',
      itemName: 'Kilo Pass Tier 49 Yearly',
    },
    {
      tier: KiloPassTier.Tier199,
      cadence: KiloPassCadence.Monthly,
      itemCategory: 'kilo-pass-tier-199-monthly',
      itemName: 'Kilo Pass Tier 199 Monthly',
    },
    {
      tier: KiloPassTier.Tier199,
      cadence: KiloPassCadence.Yearly,
      itemCategory: 'kilo-pass-tier-199-yearly',
      itemName: 'Kilo Pass Tier 199 Yearly',
    },
  ])('reports exact $itemCategory category/name classification', async classification => {
    const { handleKiloPassInvoicePaid } =
      await import('@/lib/kilo-pass/stripe-handlers-invoice-paid');
    const user = await insertTestUser({ total_microdollars_acquired: 0, microdollars_used: 0 });
    await seedDeliveredImpactSignupEvent(user.id, user.google_user_email);
    const stripeSubId = `sub_affiliate_classification_${classification.cadence}_${Math.random()}`;
    const meta = kiloPassMetadata({
      kiloUserId: user.id,
      tier: classification.tier,
      cadence: classification.cadence,
    });
    const subscription = makeStripeSubscription({
      id: stripeSubId,
      start_date_seconds: 1_767_225_600,
      metadata: meta,
    });
    const priceId = await getKiloPassPriceId({
      tier: classification.tier,
      cadence: classification.cadence,
    });
    const invoice = makeStripeInvoice({
      id: `inv_affiliate_classification_${classification.cadence}_${Math.random()}`,
      amount_paid_cents: 1900,
      period_start_seconds: 1_767_225_600,
      created_seconds: 1_767_225_600,
      paid_seconds: 1_767_225_660,
      priceId,
      subscriptionIdOrExpanded: stripeSubId,
      metadata: meta,
    });
    const stripe = {
      subscriptions: {
        retrieve: jest.fn(async () => subscription),
      },
    };

    await handleKiloPassInvoicePaid({
      eventId: `evt_affiliate_classification_${classification.cadence}`,
      invoice,
      stripe: stripe as unknown as Stripe,
    });

    const events = await db
      .select()
      .from(user_affiliate_events)
      .where(eq(user_affiliate_events.user_id, user.id));
    const saleEvent = events.find(event => event.event_type === 'sale');
    expect(saleEvent?.payload_json).toEqual(
      expect.objectContaining({
        itemCategory: classification.itemCategory,
        itemName: classification.itemName,
        itemSku: priceId,
      })
    );
  });

  test('monthly: sale eligibility excludes non-attributed, zero-paid, and unresolved metadata invoices', async () => {
    const { handleKiloPassInvoicePaid } =
      await import('@/lib/kilo-pass/stripe-handlers-invoice-paid');
    const priceId = await getKiloPassPriceId({
      tier: KiloPassTier.Tier19,
      cadence: KiloPassCadence.Monthly,
    });

    const nonAttributedUser = await insertTestUser({
      total_microdollars_acquired: 0,
      microdollars_used: 0,
    });
    const nonAttributedSubscriptionId = `sub_non_attributed_${Math.random()}`;
    const nonAttributedMetadata = kiloPassMetadata({
      kiloUserId: nonAttributedUser.id,
      tier: KiloPassTier.Tier19,
      cadence: KiloPassCadence.Monthly,
    });
    await handleKiloPassInvoicePaid({
      eventId: 'evt_non_attributed_sale_exclusion',
      invoice: makeStripeInvoice({
        id: `inv_non_attributed_${Math.random()}`,
        amount_paid_cents: 1900,
        period_start_seconds: 1_767_225_600,
        created_seconds: 1_767_225_600,
        priceId,
        subscriptionIdOrExpanded: nonAttributedSubscriptionId,
        metadata: nonAttributedMetadata,
      }),
      stripe: {
        subscriptions: {
          retrieve: jest.fn(async () =>
            makeStripeSubscription({
              id: nonAttributedSubscriptionId,
              start_date_seconds: 1_767_225_600,
              metadata: nonAttributedMetadata,
            })
          ),
        },
      } as unknown as Stripe,
    });

    const zeroPaidUser = await insertTestUser({
      total_microdollars_acquired: 0,
      microdollars_used: 0,
    });
    await seedDeliveredImpactSignupEvent(zeroPaidUser.id, zeroPaidUser.google_user_email);
    const zeroPaidSubscriptionId = `sub_zero_paid_${Math.random()}`;
    const zeroPaidMetadata = kiloPassMetadata({
      kiloUserId: zeroPaidUser.id,
      tier: KiloPassTier.Tier19,
      cadence: KiloPassCadence.Monthly,
    });
    await handleKiloPassInvoicePaid({
      eventId: 'evt_zero_paid_sale_exclusion',
      invoice: makeStripeInvoice({
        id: `inv_zero_paid_${Math.random()}`,
        amount_paid_cents: 0,
        period_start_seconds: 1_767_225_600,
        created_seconds: 1_767_225_600,
        priceId,
        subscriptionIdOrExpanded: zeroPaidSubscriptionId,
        metadata: zeroPaidMetadata,
      }),
      stripe: {
        subscriptions: {
          retrieve: jest.fn(async () =>
            makeStripeSubscription({
              id: zeroPaidSubscriptionId,
              start_date_seconds: 1_767_225_600,
              metadata: zeroPaidMetadata,
            })
          ),
        },
      } as unknown as Stripe,
    });

    const unresolvedUser = await insertTestUser({
      total_microdollars_acquired: 0,
      microdollars_used: 0,
    });
    await seedDeliveredImpactSignupEvent(unresolvedUser.id, unresolvedUser.google_user_email);
    await handleKiloPassInvoicePaid({
      eventId: 'evt_unresolved_sale_exclusion',
      invoice: makeStripeInvoice({
        id: `inv_unresolved_${Math.random()}`,
        amount_paid_cents: 1900,
        period_start_seconds: 1_767_225_600,
        created_seconds: 1_767_225_600,
        priceId: null,
        subscriptionIdOrExpanded: `sub_unresolved_${Math.random()}`,
        metadata: {
          type: 'kilo-pass',
          kiloUserId: unresolvedUser.id,
          tier: 'tier_unknown',
          cadence: KiloPassCadence.Monthly,
        },
      }),
      stripe: {
        subscriptions: {
          retrieve: jest.fn(),
        },
      } as unknown as Stripe,
    });

    const excludedEvents = await db
      .select()
      .from(user_affiliate_events)
      .where(
        and(
          eq(user_affiliate_events.event_type, 'sale'),
          eq(user_affiliate_events.provider, 'impact')
        )
      );
    expect(excludedEvents).toHaveLength(0);
  });

  test('monthly: stored attribution without Click ID still queues eligible sale', async () => {
    const { handleKiloPassInvoicePaid } =
      await import('@/lib/kilo-pass/stripe-handlers-invoice-paid');
    const user = await insertTestUser({ total_microdollars_acquired: 0, microdollars_used: 0 });
    await db.insert(user_affiliate_attributions).values({
      user_id: user.id,
      provider: 'impact',
      tracking_id: '',
    });
    const stripeSubId = `sub_blank_click_${Math.random()}`;
    const meta = kiloPassMetadata({
      kiloUserId: user.id,
      tier: KiloPassTier.Tier19,
      cadence: KiloPassCadence.Monthly,
    });
    const subscription = makeStripeSubscription({
      id: stripeSubId,
      start_date_seconds: 1_767_225_600,
      metadata: meta,
    });
    const priceId = await getKiloPassPriceId({
      tier: KiloPassTier.Tier19,
      cadence: KiloPassCadence.Monthly,
    });

    await handleKiloPassInvoicePaid({
      eventId: 'evt_blank_click_sale',
      invoice: makeStripeInvoice({
        id: `inv_blank_click_${Math.random()}`,
        amount_paid_cents: 1900,
        period_start_seconds: 1_767_225_600,
        created_seconds: 1_767_225_600,
        priceId,
        subscriptionIdOrExpanded: stripeSubId,
        metadata: meta,
      }),
      stripe: {
        subscriptions: {
          retrieve: jest.fn(async () => subscription),
        },
      } as unknown as Stripe,
    });

    const events = await db
      .select()
      .from(user_affiliate_events)
      .where(eq(user_affiliate_events.user_id, user.id));
    const saleEvent = events.find(event => event.event_type === 'sale');
    expect(saleEvent?.payload_json.trackingId).toBe('');
  });

  test('monthly: expanded applied promotion code persists on eligible Impact sale', async () => {
    const { handleKiloPassInvoicePaid } =
      await import('@/lib/kilo-pass/stripe-handlers-invoice-paid');
    const user = await insertTestUser({ total_microdollars_acquired: 0, microdollars_used: 0 });
    await seedDeliveredImpactSignupEvent(user.id, user.google_user_email);
    const stripeSubId = `sub_promo_code_${Math.random()}`;
    const meta = kiloPassMetadata({
      kiloUserId: user.id,
      tier: KiloPassTier.Tier49,
      cadence: KiloPassCadence.Yearly,
    });
    const subscription = makeStripeSubscription({
      id: stripeSubId,
      start_date_seconds: 1_767_225_600,
      metadata: meta,
    });
    const priceId = await getKiloPassPriceId({
      tier: KiloPassTier.Tier49,
      cadence: KiloPassCadence.Yearly,
    });

    await handleKiloPassInvoicePaid({
      eventId: 'evt_kilo_pass_promo_code',
      invoice: makeStripeInvoice({
        id: `inv_promo_code_${Math.random()}`,
        amount_paid_cents: 4900 * 12,
        period_start_seconds: 1_767_225_600,
        created_seconds: 1_767_225_600,
        paid_seconds: 1_767_225_660,
        priceId,
        subscriptionIdOrExpanded: stripeSubId,
        metadata: meta,
        promotionCode: 'PASS49YEAR',
      }),
      stripe: {
        subscriptions: {
          retrieve: jest.fn(async () => subscription),
        },
      } as unknown as Stripe,
    });

    const events = await db
      .select()
      .from(user_affiliate_events)
      .where(eq(user_affiliate_events.user_id, user.id));
    const saleEvent = events.find(event => event.event_type === 'sale');
    expect(saleEvent?.payload_json.promoCode).toBe('PASS49YEAR');
  });

  test('monthly: affiliate enqueue failure does not roll back invoice settlement', async () => {
    const enqueueAffiliateEventForUser = jest.fn(async () => {
      throw new Error('affiliate queue unavailable');
    });

    try {
      jest.resetModules();
      jest.doMock('@/lib/impact/affiliate-events', () => {
        const actual = jest.requireActual<typeof affiliateEventsModule>(
          '@/lib/impact/affiliate-events'
        );
        return {
          __esModule: true,
          ...actual,
          enqueueAffiliateEventForUser,
        };
      });

      const user = await insertTestUser({ total_microdollars_acquired: 0, microdollars_used: 0 });
      await seedDeliveredImpactSignupEvent(user.id, user.google_user_email);
      const stripeSubId = `sub_enqueue_failure_${Math.random()}`;
      const meta = kiloPassMetadata({
        kiloUserId: user.id,
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
      });
      const subscription = makeStripeSubscription({
        id: stripeSubId,
        start_date_seconds: 1_767_225_600,
        metadata: meta,
      });
      const priceId = await getKiloPassPriceId({
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
      });
      const invoiceId = `inv_enqueue_failure_${Math.random()}`;

      await jest.isolateModulesAsync(async () => {
        const { handleKiloPassInvoicePaid } =
          await import('@/lib/kilo-pass/stripe-handlers-invoice-paid');
        await expect(
          handleKiloPassInvoicePaid({
            eventId: 'evt_enqueue_failure',
            invoice: makeStripeInvoice({
              id: invoiceId,
              amount_paid_cents: 1900,
              period_start_seconds: 1_767_225_600,
              created_seconds: 1_767_225_600,
              priceId,
              subscriptionIdOrExpanded: stripeSubId,
              metadata: meta,
            }),
            stripe: {
              subscriptions: {
                retrieve: jest.fn(async () => subscription),
              },
            } as unknown as Stripe,
          })
        ).resolves.toBeUndefined();
      });

      expect(enqueueAffiliateEventForUser).toHaveBeenCalledTimes(1);
      const issuance = await db.query.kilo_pass_issuances.findFirst({
        where: eq(kilo_pass_issuances.stripe_invoice_id, invoiceId),
      });
      expect(issuance).toBeTruthy();
    } finally {
      jest.dontMock('@/lib/impact/affiliate-events');
      jest.resetModules();
    }
  });

  test('monthly: attributed renewal duplicate handling keeps one Impact sale for the invoice', async () => {
    const { handleKiloPassInvoicePaid } =
      await import('@/lib/kilo-pass/stripe-handlers-invoice-paid');

    const user = await insertTestUser({ total_microdollars_acquired: 0, microdollars_used: 0 });
    await seedDeliveredImpactSignupEvent(user.id, user.google_user_email);
    const stripeSubId = `sub_affiliate_renewal_${Math.random()}`;
    const meta = kiloPassMetadata({
      kiloUserId: user.id,
      tier: KiloPassTier.Tier49,
      cadence: KiloPassCadence.Monthly,
    });
    const subscription = makeStripeSubscription({
      id: stripeSubId,
      start_date_seconds: 1_764_633_600,
      metadata: meta,
    });
    const [subscriptionRow] = await db
      .insert(kilo_pass_subscriptions)
      .values({
        kilo_user_id: user.id,
        provider_subscription_id: stripeSubId,
        stripe_subscription_id: stripeSubId,
        tier: KiloPassTier.Tier49,
        cadence: KiloPassCadence.Monthly,
        status: 'active',
        started_at: '2025-12-01T00:00:00.000Z',
        ended_at: null,
        current_streak_months: 1,
      })
      .returning({ id: kilo_pass_subscriptions.id });
    if (!subscriptionRow) throw new Error('Expected seeded Kilo Pass subscription');
    await seedBaseIssuance({
      subscriptionId: subscriptionRow.id,
      kiloUserId: user.id,
      issueMonth: '2025-12-01',
      amountUsd: 49,
    });

    const priceId = await getKiloPassPriceId({
      tier: KiloPassTier.Tier49,
      cadence: KiloPassCadence.Monthly,
    });
    const invoiceId = `inv_affiliate_renewal_${Math.random()}`;
    const invoice = makeStripeInvoice({
      id: invoiceId,
      amount_paid_cents: 4900,
      period_start_seconds: 1_767_225_600,
      created_seconds: 1_767_225_600,
      paid_seconds: 1_767_225_660,
      priceId,
      subscriptionIdOrExpanded: stripeSubId,
      metadata: meta,
    });
    const stripe = {
      subscriptions: {
        retrieve: jest.fn(async () => subscription),
      },
    };

    await Promise.all([
      handleKiloPassInvoicePaid({
        eventId: 'evt_affiliate_renewal_a',
        invoice,
        stripe: stripe as unknown as Stripe,
      }),
      handleKiloPassInvoicePaid({
        eventId: 'evt_affiliate_renewal_b',
        invoice,
        stripe: stripe as unknown as Stripe,
      }),
    ]);
    await handleKiloPassInvoicePaid({
      eventId: 'evt_affiliate_renewal_replay',
      invoice,
      stripe: stripe as unknown as Stripe,
    });

    const events = await db
      .select()
      .from(user_affiliate_events)
      .where(eq(user_affiliate_events.user_id, user.id));
    const sales = events.filter(event => event.event_type === 'sale');
    expect(sales).toHaveLength(1);
    expect(sales[0]?.dedupe_key).toBe(`affiliate:impact:sale:${invoiceId}`);
    expect(sales[0]?.payload_json.itemCategory).toBe('kilo-pass-tier-49-monthly');
  });

  test('monthly: first invoice creates subscription, issuance, base credits; sets streak=1', async () => {
    const { handleKiloPassInvoicePaid } =
      await import('@/lib/kilo-pass/stripe-handlers-invoice-paid');

    const user = await insertTestUser({
      total_microdollars_acquired: 7_000_000,
      microdollars_used: 7_000_000,
    });
    const stripeSubId = `sub_${Math.random()}`;

    const meta = kiloPassMetadata({
      kiloUserId: user.id,
      tier: KiloPassTier.Tier19,
      cadence: KiloPassCadence.Monthly,
    });

    const subscription = makeStripeSubscription({
      id: stripeSubId,
      start_date_seconds: 1_735_689_600,
      metadata: meta,
    });

    const retrieve = jest.fn(async () => subscription);
    const stripe = {
      subscriptions: {
        retrieve,
      },
    };

    const invoiceId = `inv_monthly_first_${Math.random()}`;
    const invoicePaymentId = `inpay_${Math.random()}`;
    const priceId = await getKiloPassPriceId({
      tier: KiloPassTier.Tier19,
      cadence: KiloPassCadence.Monthly,
    });
    const invoice = makeStripeInvoice({
      id: invoiceId,
      // Intentionally not equal to the tier-config amount (e.g. taxes/discounts/proration).
      // The handler should still use tier-config pricing for threshold updates.
      amount_paid_cents: 1234,
      period_start_seconds: 1_767_225_600, // 2026-01-01T00:00:00Z
      created_seconds: 1_767_225_600,
      priceId,
      subscriptionIdOrExpanded: stripeSubId,
      metadata: meta,
      invoicePaymentId,
    });

    await handleKiloPassInvoicePaid({
      eventId: 'evt_test_3',
      invoice,
      stripe: stripe as unknown as Stripe,
    });

    const userRow = await db.query.kilocode_users.findFirst({
      where: eq(kilocode_users.id, user.id),
    });
    expect(userRow?.kilo_pass_threshold).toBe(7_000_000 + 1_900 * 10_000);

    const subRow = await db.query.kilo_pass_subscriptions.findFirst({
      where: eq(kilo_pass_subscriptions.stripe_subscription_id, stripeSubId),
    });
    expect(subRow).toBeTruthy();
    expect(subRow?.kilo_user_id).toBe(user.id);
    expect(subRow?.tier).toBe(KiloPassTier.Tier19);
    expect(subRow?.cadence).toBe(KiloPassCadence.Monthly);
    expect(subRow?.status).toBe('active');
    expect(subRow?.current_streak_months).toBe(1);

    const issuance = await db.query.kilo_pass_issuances.findFirst({
      where: and(
        eq(kilo_pass_issuances.kilo_pass_subscription_id, subRow?.id ?? ''),
        eq(kilo_pass_issuances.stripe_invoice_id, invoiceId)
      ),
    });
    expect(issuance).toBeTruthy();
    expect(issuance?.initial_welcome_promo_eligibility_reason).toBe(
      KiloPassWelcomePromoEligibilityReason.SettlementUnresolved
    );

    const items = await db
      .select({
        kind: kilo_pass_issuance_items.kind,
        creditTransactionId: kilo_pass_issuance_items.credit_transaction_id,
      })
      .from(kilo_pass_issuance_items)
      .where(eq(kilo_pass_issuance_items.kilo_pass_issuance_id, issuance?.id ?? ''));

    const itemKinds = items.map(i => i.kind).sort();
    expect(itemKinds).toEqual([KiloPassIssuanceItemKind.Base]);

    const creditRows = await db
      .select({
        id: credit_transactions.id,
        isFree: credit_transactions.is_free,
        amountMicrodollars: credit_transactions.amount_microdollars,
        stripePaymentId: credit_transactions.stripe_payment_id,
      })
      .from(credit_transactions)
      .where(
        and(
          eq(credit_transactions.kilo_user_id, user.id),
          eq(credit_transactions.description, 'Kilo Pass base credits (tier_19, monthly)')
        )
      );

    expect(creditRows).toHaveLength(1);
    expect(creditRows[0]?.isFree).toBe(false);
    expect(creditRows[0]?.amountMicrodollars).toBe(19_000_000);
    // We treat the Stripe invoice ID as the canonical paid-credit idempotency key.
    expect(creditRows[0]?.stripePaymentId).toBe(invoiceId);

    const auditActions = await db
      .select({ action: kilo_pass_audit_log.action })
      .from(kilo_pass_audit_log)
      .where(eq(kilo_pass_audit_log.stripe_invoice_id, invoiceId));

    expect(auditActions.map(a => a.action)).toEqual(
      expect.arrayContaining([
        KiloPassAuditLogAction.StripeWebhookReceived,
        KiloPassAuditLogAction.KiloPassInvoicePaidHandled,
        KiloPassAuditLogAction.BaseCreditsIssued,
      ])
    );
  });

  test('monthly: reused settled SEPA fingerprint records ineligible welcome promo decision', async () => {
    const { handleKiloPassInvoicePaid } =
      await import('@/lib/kilo-pass/stripe-handlers-invoice-paid');
    const firstUser = await insertTestUser({
      total_microdollars_acquired: 0,
      microdollars_used: 0,
    });
    const secondUser = await insertTestUser({
      total_microdollars_acquired: 0,
      microdollars_used: 0,
    });
    const priceId = await getKiloPassPriceId({
      tier: KiloPassTier.Tier19,
      cadence: KiloPassCadence.Monthly,
    });
    const fingerprint = `fp_${Math.random()}`;

    async function settleInitialMonthlyInvoice(userId: string, suffix: string): Promise<string> {
      const stripeSubscriptionId = `sub_${suffix}_${Math.random()}`;
      const paymentIntentId = `pi_${suffix}_${Math.random()}`;
      const invoiceId = `inv_${suffix}_${Math.random()}`;
      const metadata = kiloPassMetadata({
        kiloUserId: userId,
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
      });
      const stripe = {
        subscriptions: {
          retrieve: jest.fn(async () =>
            makeStripeSubscription({
              id: stripeSubscriptionId,
              start_date_seconds: 1_767_225_600,
              metadata,
            })
          ),
        },
        paymentIntents: {
          retrieve: jest.fn(async () =>
            makeFingerprintPaymentIntent(paymentIntentId, 'sepa_debit', fingerprint)
          ),
        },
      };
      const invoice = makeStripeInvoice({
        id: invoiceId,
        amount_paid_cents: 1900,
        created_seconds: 1_767_225_600,
        priceId,
        subscriptionIdOrExpanded: stripeSubscriptionId,
        metadata,
        invoicePaymentId: `inpay_${suffix}`,
        paymentIntentId,
      });

      await handleKiloPassInvoicePaid({
        eventId: `evt_${suffix}`,
        invoice,
        stripe: stripe as unknown as Stripe,
      });
      return invoiceId;
    }

    const firstInvoiceId = await settleInitialMonthlyInvoice(firstUser.id, 'first_sepa_claim');
    const secondInvoiceId = await settleInitialMonthlyInvoice(secondUser.id, 'reused_sepa');

    const claim = await db.query.kilo_pass_welcome_promo_payment_fingerprint_claims.findFirst({
      where: eq(kilo_pass_welcome_promo_payment_fingerprint_claims.stripe_fingerprint, fingerprint),
    });
    expect(claim?.source_stripe_invoice_id).toBe(firstInvoiceId);

    const firstIssuance = await db.query.kilo_pass_issuances.findFirst({
      where: eq(kilo_pass_issuances.stripe_invoice_id, firstInvoiceId),
    });
    expect(firstIssuance?.initial_welcome_promo_eligibility_reason).toBe(
      KiloPassWelcomePromoEligibilityReason.FirstPaymentFingerprintClaim
    );

    const secondIssuance = await db.query.kilo_pass_issuances.findFirst({
      where: eq(kilo_pass_issuances.stripe_invoice_id, secondInvoiceId),
    });
    expect(secondIssuance?.initial_welcome_promo_eligibility_reason).toBe(
      KiloPassWelcomePromoEligibilityReason.FingerprintPreviouslyClaimed
    );
  });

  test('monthly: settled direct charge card payment creates a fingerprint claim', async () => {
    const { handleKiloPassInvoicePaid } =
      await import('@/lib/kilo-pass/stripe-handlers-invoice-paid');
    const user = await insertTestUser({ total_microdollars_acquired: 0, microdollars_used: 0 });
    const stripeSubscriptionId = `sub_charge_fingerprint_${Math.random()}`;
    const fingerprint = `fp_charge_${Math.random()}`;
    const metadata = kiloPassMetadata({
      kiloUserId: user.id,
      tier: KiloPassTier.Tier19,
      cadence: KiloPassCadence.Monthly,
    });
    const invoiceId = `inv_charge_fingerprint_${Math.random()}`;
    const priceId = await getKiloPassPriceId({
      tier: KiloPassTier.Tier19,
      cadence: KiloPassCadence.Monthly,
    });

    await handleKiloPassInvoicePaid({
      eventId: 'evt_charge_fingerprint',
      invoice: makeStripeInvoice({
        id: invoiceId,
        amount_paid_cents: 1900,
        created_seconds: 1_767_225_600,
        priceId,
        subscriptionIdOrExpanded: stripeSubscriptionId,
        metadata,
        invoicePaymentId: 'inpay_charge_fingerprint',
        invoicePayment: {
          type: 'charge',
          charge: makeFingerprintCharge('ch_fingerprint', 'card', fingerprint),
        },
      }),
      stripe: {
        subscriptions: {
          retrieve: jest.fn(async () =>
            makeStripeSubscription({
              id: stripeSubscriptionId,
              start_date_seconds: 1_767_225_600,
              metadata,
            })
          ),
        },
      } as unknown as Stripe,
    });

    const claim = await db.query.kilo_pass_welcome_promo_payment_fingerprint_claims.findFirst({
      where: eq(kilo_pass_welcome_promo_payment_fingerprint_claims.stripe_fingerprint, fingerprint),
    });
    expect(claim?.source_stripe_invoice_id).toBe(invoiceId);
  });

  test('monthly: zero-value initial invoice blocks introductory promo without claiming later paid instrument', async () => {
    const { handleKiloPassInvoicePaid } =
      await import('@/lib/kilo-pass/stripe-handlers-invoice-paid');
    const user = await insertTestUser({ total_microdollars_acquired: 0, microdollars_used: 0 });
    const stripeSubscriptionId = `sub_zero_then_paid_${Math.random()}`;
    const fingerprint = `fp_zero_then_paid_${Math.random()}`;
    const metadata = kiloPassMetadata({
      kiloUserId: user.id,
      tier: KiloPassTier.Tier19,
      cadence: KiloPassCadence.Monthly,
    });
    const priceId = await getKiloPassPriceId({
      tier: KiloPassTier.Tier19,
      cadence: KiloPassCadence.Monthly,
    });
    const stripe = {
      subscriptions: {
        retrieve: jest.fn(async () =>
          makeStripeSubscription({
            id: stripeSubscriptionId,
            start_date_seconds: 1_767_225_600,
            metadata,
          })
        ),
      },
      paymentIntents: {
        retrieve: jest.fn(async (id: string) =>
          makeFingerprintPaymentIntent(id, 'us_bank_account', fingerprint)
        ),
      },
    } as unknown as Stripe;

    await handleKiloPassInvoicePaid({
      eventId: 'evt_zero_initial',
      invoice: makeStripeInvoice({
        id: 'inv_zero_initial',
        amount_paid_cents: 0,
        created_seconds: 1_767_225_600,
        priceId,
        subscriptionIdOrExpanded: stripeSubscriptionId,
        metadata,
        billingReason: 'subscription_create',
      }),
      stripe,
    });

    const initialIssuance = await db.query.kilo_pass_issuances.findFirst({
      where: eq(kilo_pass_issuances.stripe_invoice_id, 'inv_zero_initial'),
    });
    expect(initialIssuance?.initial_welcome_promo_eligibility_reason).toBe(
      KiloPassWelcomePromoEligibilityReason.NoPositiveSettlement
    );
    expect(
      await db.query.kilo_pass_welcome_promo_payment_fingerprint_claims.findFirst({
        where: eq(
          kilo_pass_welcome_promo_payment_fingerprint_claims.stripe_fingerprint,
          fingerprint
        ),
      })
    ).toBeUndefined();

    await handleKiloPassInvoicePaid({
      eventId: 'evt_paid_after_zero',
      invoice: makeStripeInvoice({
        id: 'inv_paid_after_zero',
        amount_paid_cents: 1900,
        created_seconds: 1_769_904_000,
        priceId,
        subscriptionIdOrExpanded: stripeSubscriptionId,
        metadata,
        invoicePaymentId: 'inpay_paid_after_zero',
        paymentIntentId: 'pi_paid_after_zero',
        billingReason: 'subscription_cycle',
      }),
      stripe,
    });

    const claim = await db.query.kilo_pass_welcome_promo_payment_fingerprint_claims.findFirst({
      where: eq(kilo_pass_welcome_promo_payment_fingerprint_claims.stripe_fingerprint, fingerprint),
    });
    expect(claim?.source_stripe_invoice_id).toBe('inv_paid_after_zero');
    const preservedInitialIssuance = await db.query.kilo_pass_issuances.findFirst({
      where: eq(kilo_pass_issuances.stripe_invoice_id, 'inv_zero_initial'),
    });
    expect(preservedInitialIssuance?.initial_welcome_promo_eligibility_reason).toBe(
      KiloPassWelcomePromoEligibilityReason.NoPositiveSettlement
    );
  });

  test('monthly: retry of first invoice is idempotent (does not double-issue base credits)', async () => {
    const { handleKiloPassInvoicePaid } =
      await import('@/lib/kilo-pass/stripe-handlers-invoice-paid');

    const user = await insertTestUser({ total_microdollars_acquired: 0, microdollars_used: 0 });
    const stripeSubId = `sub_${Math.random()}`;
    const invoiceId = `inv_retry_${Math.random()}`;

    const meta = kiloPassMetadata({
      kiloUserId: user.id,
      tier: KiloPassTier.Tier19,
      cadence: KiloPassCadence.Monthly,
    });
    const subscription = makeStripeSubscription({
      id: stripeSubId,
      start_date_seconds: 1_735_689_600,
      metadata: meta,
    });

    const retrieve = jest.fn(async () => subscription);
    const stripe = {
      subscriptions: {
        retrieve,
      },
    };

    const priceId = await getKiloPassPriceId({
      tier: KiloPassTier.Tier19,
      cadence: KiloPassCadence.Monthly,
    });
    const invoice = makeStripeInvoice({
      id: invoiceId,
      amount_paid_cents: 1900,
      created_seconds: 1_735_689_600,
      priceId,
      subscriptionIdOrExpanded: stripeSubId,
      metadata: meta,
    });

    await handleKiloPassInvoicePaid({
      eventId: 'evt_test_4a',
      invoice,
      stripe: stripe as unknown as Stripe,
    });
    await handleKiloPassInvoicePaid({
      eventId: 'evt_test_4b',
      invoice,
      stripe: stripe as unknown as Stripe,
    });

    const issuance = await db.query.kilo_pass_issuances.findFirst({
      where: eq(kilo_pass_issuances.stripe_invoice_id, invoiceId),
    });
    expect(issuance).toBeTruthy();

    const replayedSubscription = await db.query.kilo_pass_subscriptions.findFirst({
      where: eq(kilo_pass_subscriptions.stripe_subscription_id, stripeSubId),
    });
    expect(
      replayedSubscription?.started_at
        ? new Date(replayedSubscription.started_at).toISOString()
        : null
    ).toBe(new Date(subscription.start_date * 1000).toISOString());

    const kinds = await db
      .select({ kind: kilo_pass_issuance_items.kind })
      .from(kilo_pass_issuance_items)
      .where(eq(kilo_pass_issuance_items.kilo_pass_issuance_id, issuance?.id ?? ''));
    expect(kinds.map(k => k.kind).sort()).toEqual([KiloPassIssuanceItemKind.Base]);
  });

  test.each(['2026-10-08T23:59:59.999Z', '2026-10-09T00:00:00.000Z'])(
    'monthly: renewal and replay preserve subscription start %s and count consecutive months',
    async startedAt => {
      const { handleKiloPassInvoicePaid } =
        await import('@/lib/kilo-pass/stripe-handlers-invoice-paid');

      const user = await insertTestUser({ total_microdollars_acquired: 0, microdollars_used: 0 });
      const stripeSubId = `sub_${Math.random()}`;
      const meta = kiloPassMetadata({
        kiloUserId: user.id,
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
      });
      const subscription = makeStripeSubscription({
        id: stripeSubId,
        start_date_seconds: Math.floor(new Date(startedAt).valueOf() / 1000),
        metadata: meta,
      });

      const retrieve = jest.fn(async () => subscription);
      const stripe = {
        subscriptions: {
          retrieve,
        },
      };

      // Seed an earlier month issuance for this subscription so the handler computes a 2-month streak.
      // We can't insert issuances before the subscription exists, so insert a minimal subscription row first.
      const inserted = await db
        .insert(kilo_pass_subscriptions)
        .values({
          kilo_user_id: user.id,
          provider_subscription_id: stripeSubId,
          stripe_subscription_id: stripeSubId,
          tier: KiloPassTier.Tier19,
          cadence: KiloPassCadence.Monthly,
          status: 'active',
          started_at: startedAt,
          ended_at: null,
          current_streak_months: 1,
        })
        .returning({ subscriptionId: kilo_pass_subscriptions.id });

      const subscriptionId = inserted[0]?.subscriptionId;
      expect(subscriptionId).toBeTruthy();
      if (!subscriptionId) throw new Error('Failed to insert kilo_pass_subscriptions row');

      await db.insert(kilo_pass_issuances).values({
        kilo_pass_subscription_id: subscriptionId,
        issue_month: '2026-10-01',
        source: KiloPassIssuanceSource.Cron,
        stripe_invoice_id: null,
      });

      const priceId = await getKiloPassPriceId({
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
      });
      const invoiceId = `inv_streak_${Math.random()}`;
      const invoice = makeStripeInvoice({
        id: invoiceId,
        amount_paid_cents: 1900,
        period_start_seconds: Date.parse('2026-11-01T00:00:00Z') / 1000,
        created_seconds: Date.parse('2026-11-01T00:00:00Z') / 1000,
        priceId,
        subscriptionIdOrExpanded: stripeSubId,
        metadata: meta,
      });

      await handleKiloPassInvoicePaid({
        eventId: 'evt_test_5',
        invoice,
        stripe: stripe as unknown as Stripe,
      });
      await handleKiloPassInvoicePaid({
        eventId: 'evt_test_5_replay',
        invoice,
        stripe: stripe as unknown as Stripe,
      });

      const updatedSub = await db.query.kilo_pass_subscriptions.findFirst({
        where: eq(kilo_pass_subscriptions.id, subscriptionId),
      });
      expect(updatedSub?.current_streak_months).toBe(2);
      expect(updatedSub?.started_at ? new Date(updatedSub.started_at).toISOString() : null).toBe(
        new Date(startedAt).toISOString()
      );

      const issuance = await db.query.kilo_pass_issuances.findFirst({
        where: eq(kilo_pass_issuances.stripe_invoice_id, invoiceId),
      });
      expect(issuance).toBeTruthy();

      const issuanceItemKinds = await db
        .select({ kind: kilo_pass_issuance_items.kind })
        .from(kilo_pass_issuance_items)
        .where(eq(kilo_pass_issuance_items.kilo_pass_issuance_id, issuance?.id ?? ''));
      expect(issuanceItemKinds.map(i => i.kind).sort()).toEqual([KiloPassIssuanceItemKind.Base]);
    }
  );

  test('monthly: replaying invoice.paid for an ended subscription keeps streak at 0', async () => {
    const { handleKiloPassInvoicePaid } =
      await import('@/lib/kilo-pass/stripe-handlers-invoice-paid');

    const user = await insertTestUser({ total_microdollars_acquired: 0, microdollars_used: 0 });
    const stripeSubId = `sub_ended_replay_${Math.random()}`;
    const meta = kiloPassMetadata({
      kiloUserId: user.id,
      tier: KiloPassTier.Tier19,
      cadence: KiloPassCadence.Monthly,
    });
    const inserted = await db
      .insert(kilo_pass_subscriptions)
      .values({
        kilo_user_id: user.id,
        provider_subscription_id: stripeSubId,
        stripe_subscription_id: stripeSubId,
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
        status: 'canceled',
        started_at: '2026-01-01T00:00:00.000Z',
        ended_at: '2026-10-15T00:00:00.000Z',
        current_streak_months: 3,
      })
      .returning({ subscriptionId: kilo_pass_subscriptions.id });
    const subscriptionId = inserted[0]?.subscriptionId;
    if (!subscriptionId) throw new Error('Failed to insert kilo_pass_subscriptions row');

    await db.insert(kilo_pass_issuances).values({
      kilo_pass_subscription_id: subscriptionId,
      issue_month: '2026-10-01',
      source: KiloPassIssuanceSource.Cron,
      stripe_invoice_id: null,
    });

    const subscription = makeStripeSubscription({
      id: stripeSubId,
      start_date_seconds: Date.parse('2026-01-01T00:00:00Z') / 1000,
      status: 'canceled',
      ended_at_seconds: Date.parse('2026-10-15T00:00:00Z') / 1000,
      metadata: meta,
    });
    const stripe = { subscriptions: { retrieve: jest.fn(async () => subscription) } };
    const priceId = await getKiloPassPriceId({
      tier: KiloPassTier.Tier19,
      cadence: KiloPassCadence.Monthly,
    });
    const invoice = makeStripeInvoice({
      id: `inv_ended_replay_${Math.random()}`,
      amount_paid_cents: 1900,
      period_start_seconds: Date.parse('2026-11-01T00:00:00Z') / 1000,
      created_seconds: Date.parse('2026-11-01T00:00:00Z') / 1000,
      priceId,
      subscriptionIdOrExpanded: stripeSubId,
      metadata: meta,
    });

    await handleKiloPassInvoicePaid({
      eventId: `evt_ended_replay_a_${Math.random()}`,
      invoice,
      stripe: stripe as unknown as Stripe,
    });
    await handleKiloPassInvoicePaid({
      eventId: `evt_ended_replay_b_${Math.random()}`,
      invoice,
      stripe: stripe as unknown as Stripe,
    });

    const updatedSub = await db.query.kilo_pass_subscriptions.findFirst({
      where: eq(kilo_pass_subscriptions.id, subscriptionId),
    });
    expect(updatedSub?.current_streak_months).toBe(0);
  });

  test.each([
    {
      label: 'referee starting at the cutoff',
      startedAt: '2026-10-09T00:00:00.000Z',
      role: ImpactReferralBeneficiaryRole.Referee,
      returning: false,
      monthTwoGetsReferral: false,
    },
    {
      label: 'referrer starting at the cutoff',
      startedAt: '2026-10-09T00:00:00.000Z',
      role: ImpactReferralBeneficiaryRole.Referrer,
      returning: false,
      monthTwoGetsReferral: false,
    },
    {
      label: 'referee starting before the cutoff',
      startedAt: '2026-10-08T23:59:59.000Z',
      role: ImpactReferralBeneficiaryRole.Referee,
      returning: false,
      monthTwoGetsReferral: true,
    },
    {
      label: 'returning referrer starting at the cutoff',
      startedAt: '2026-10-09T00:00:00.000Z',
      role: ImpactReferralBeneficiaryRole.Referrer,
      returning: true,
      monthTwoGetsReferral: true,
    },
  ])(
    'monthly: $label applies a pending referral reward in month two=$monthTwoGetsReferral',
    async ({ startedAt, role, returning, monthTwoGetsReferral }) => {
      const { handleKiloPassInvoicePaid } =
        await import('@/lib/kilo-pass/stripe-handlers-invoice-paid');

      const user = await insertTestUser({ total_microdollars_acquired: 0, microdollars_used: 0 });
      if (returning) {
        const priorSubscriptionId = `sub_prior_${Math.random()}`;
        await db.insert(kilo_pass_subscriptions).values({
          kilo_user_id: user.id,
          provider_subscription_id: priorSubscriptionId,
          stripe_subscription_id: priorSubscriptionId,
          tier: KiloPassTier.Tier19,
          cadence: KiloPassCadence.Monthly,
          status: 'canceled',
          started_at: '2025-01-01T00:00:00.000Z',
          ended_at: '2025-02-01T00:00:00.000Z',
        });
      }

      const stripeSubId = `sub_referral_welcome_${Math.random()}`;
      const meta = kiloPassMetadata({
        kiloUserId: user.id,
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
      });
      const subscription = makeStripeSubscription({
        id: stripeSubId,
        start_date_seconds: Math.floor(Date.parse(startedAt) / 1000),
        metadata: meta,
      });
      const stripe = {
        subscriptions: { retrieve: jest.fn(async () => subscription) },
      } as unknown as Stripe;

      const [subscriptionRow] = await db
        .insert(kilo_pass_subscriptions)
        .values({
          kilo_user_id: user.id,
          provider_subscription_id: stripeSubId,
          stripe_subscription_id: stripeSubId,
          tier: KiloPassTier.Tier19,
          cadence: KiloPassCadence.Monthly,
          status: 'active',
          started_at: startedAt,
          current_streak_months: 1,
        })
        .returning({ id: kilo_pass_subscriptions.id });
      if (!subscriptionRow) throw new Error('Failed to insert kilo_pass_subscriptions row');

      const monthOneInvoiceId = `inv_referral_welcome_m1_${Math.random()}`;
      await db.insert(kilo_pass_issuances).values({
        kilo_pass_subscription_id: subscriptionRow.id,
        issue_month: '2026-10-01',
        source: KiloPassIssuanceSource.StripeInvoice,
        stripe_invoice_id: monthOneInvoiceId,
        initial_welcome_promo_eligibility_reason:
          KiloPassWelcomePromoEligibilityReason.FirstPaymentFingerprintClaim,
      });
      const reward = await seedPendingKiloPassReferralReward({
        beneficiaryUserId: user.id,
        role,
        sourcePaymentId:
          role === ImpactReferralBeneficiaryRole.Referee
            ? monthOneInvoiceId
            : `inv_referee_${Math.random()}`,
      });

      const priceId = await getKiloPassPriceId({
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
      });
      const payMonth = async (periodStartIso: string): Promise<string> => {
        const invoiceId = `inv_referral_welcome_${Math.random()}`;
        await handleKiloPassInvoicePaid({
          eventId: `evt_${invoiceId}`,
          invoice: makeStripeInvoice({
            id: invoiceId,
            amount_paid_cents: 1900,
            period_start_seconds: Date.parse(periodStartIso) / 1000,
            created_seconds: Date.parse(periodStartIso) / 1000,
            priceId,
            subscriptionIdOrExpanded: stripeSubId,
            metadata: meta,
          }),
          stripe,
        });
        return invoiceId;
      };
      const getBonusLikeItems = async (invoiceId: string) =>
        await db
          .select({
            kind: kilo_pass_issuance_items.kind,
            bonusPercentApplied: kilo_pass_issuance_items.bonus_percent_applied,
          })
          .from(kilo_pass_issuance_items)
          .innerJoin(
            kilo_pass_issuances,
            eq(kilo_pass_issuances.id, kilo_pass_issuance_items.kilo_pass_issuance_id)
          )
          .where(
            and(
              eq(kilo_pass_issuances.stripe_invoice_id, invoiceId),
              inArray(kilo_pass_issuance_items.kind, [
                KiloPassIssuanceItemKind.Bonus,
                KiloPassIssuanceItemKind.ReferralBonus,
              ])
            )
          );
      const getRewardStatus = async () =>
        (
          await db.query.impact_referral_rewards.findFirst({
            where: eq(impact_referral_rewards.id, reward.rewardId),
          })
        )?.status;

      const monthTwoInvoiceId = await payMonth('2026-11-09T00:00:00.000Z');
      if (monthTwoGetsReferral) {
        expect(await getBonusLikeItems(monthTwoInvoiceId)).toEqual([
          { kind: KiloPassIssuanceItemKind.ReferralBonus, bonusPercentApplied: 0.5 },
        ]);
        expect(await getRewardStatus()).toBe(ImpactReferralRewardStatus.Applied);
        return;
      }

      expect(await getBonusLikeItems(monthTwoInvoiceId)).toEqual([]);
      expect(await getRewardStatus()).toBe(ImpactReferralRewardStatus.Pending);

      await db
        .update(kilocode_users)
        .set({ microdollars_used: 1_000_000_000 })
        .where(eq(kilocode_users.id, user.id));
      await maybeIssueKiloPassBonusFromUsageThreshold({
        kiloUserId: user.id,
        nowIso: '2026-11-10T00:00:00.000Z',
      });
      expect(await getBonusLikeItems(monthTwoInvoiceId)).toEqual([
        { kind: KiloPassIssuanceItemKind.Bonus, bonusPercentApplied: 0.5 },
      ]);

      const monthThreeInvoiceId = await payMonth('2026-12-09T00:00:00.000Z');
      expect(await getBonusLikeItems(monthThreeInvoiceId)).toEqual([
        { kind: KiloPassIssuanceItemKind.ReferralBonus, bonusPercentApplied: 0.5 },
      ]);
      expect(await getRewardStatus()).toBe(ImpactReferralRewardStatus.Applied);
    }
  );

  test('yearly: first invoice issues base credits (bonus is issued later on usage); retry is idempotent', async () => {
    const { handleKiloPassInvoicePaid } =
      await import('@/lib/kilo-pass/stripe-handlers-invoice-paid');

    const user = await insertTestUser({
      total_microdollars_acquired: 3_000_000,
      microdollars_used: 3_000_000,
    });
    const stripeSubId = `sub_${Math.random()}`;

    const meta = kiloPassMetadata({
      kiloUserId: user.id,
      tier: KiloPassTier.Tier49,
      cadence: KiloPassCadence.Yearly,
    });
    const subscription = makeStripeSubscription({
      id: stripeSubId,
      start_date_seconds: 1_767_225_600,
      metadata: meta,
    });

    const retrieve = jest.fn(async () => subscription);
    const stripe = {
      subscriptions: {
        retrieve,
      },
    };

    const priceId = await getKiloPassPriceId({
      tier: KiloPassTier.Tier49,
      cadence: KiloPassCadence.Yearly,
    });
    const invoiceId = `inv_yearly_${Math.random()}`;
    const invoicePaymentId = `inpay_${Math.random()}`;
    const fingerprint = `fp_yearly_${Math.random()}`;
    const invoice = makeStripeInvoice({
      id: invoiceId,
      // Intentionally not equal to the tier-config amount (e.g. taxes/discounts/proration).
      // The handler should still use tier-config pricing for threshold updates.
      amount_paid_cents: 1234,
      period_start_seconds: 1_767_225_600, // 2026-01-01T00:00:00Z
      created_seconds: 1_767_225_600,
      paid_seconds: 1_767_830_400, // 2026-01-08T00:00:00Z
      priceId,
      subscriptionIdOrExpanded: stripeSubId,
      metadata: meta,
      invoicePaymentId,
      invoicePayment: {
        type: 'charge',
        charge: makeFingerprintCharge('ch_yearly', 'card', fingerprint),
      },
      billingReason: 'subscription_create',
    });

    await handleKiloPassInvoicePaid({
      eventId: 'evt_test_7',
      invoice,
      stripe: stripe as unknown as Stripe,
    });

    // Simulate webhook retry: should not double-issue base or bonus.
    await handleKiloPassInvoicePaid({
      eventId: 'evt_test_7_retry',
      invoice,
      stripe: stripe as unknown as Stripe,
    });

    const claim = await db.query.kilo_pass_welcome_promo_payment_fingerprint_claims.findFirst({
      where: eq(kilo_pass_welcome_promo_payment_fingerprint_claims.stripe_fingerprint, fingerprint),
    });
    expect(claim?.source_stripe_invoice_id).toBe(invoiceId);

    const userRow = await db.query.kilocode_users.findFirst({
      where: eq(kilocode_users.id, user.id),
    });
    expect(userRow?.kilo_pass_threshold).toBe(3_000_000 + 4_900 * 10_000);

    const subRow = await db.query.kilo_pass_subscriptions.findFirst({
      where: eq(kilo_pass_subscriptions.stripe_subscription_id, stripeSubId),
    });
    expect(subRow).toBeTruthy();
    expect(subRow?.cadence).toBe(KiloPassCadence.Yearly);
    expect(subRow?.status).toBe('active');

    const nextYearlyIssueAt = subRow?.next_yearly_issue_at;
    expect(nextYearlyIssueAt).toBeTruthy();
    if (!nextYearlyIssueAt) throw new Error('Expected next_yearly_issue_at to be set');
    expect(new Date(nextYearlyIssueAt).toISOString()).toBe('2026-02-01T00:00:00.000Z');

    const issuance = await db.query.kilo_pass_issuances.findFirst({
      where: eq(kilo_pass_issuances.stripe_invoice_id, invoiceId),
    });
    expect(issuance).toBeTruthy();
    expect(issuance?.initial_welcome_promo_eligibility_reason).toBeNull();

    const kinds = await db
      .select({ kind: kilo_pass_issuance_items.kind })
      .from(kilo_pass_issuance_items)
      .where(eq(kilo_pass_issuance_items.kilo_pass_issuance_id, issuance?.id ?? ''));

    expect(kinds.map(k => k.kind).sort()).toEqual([KiloPassIssuanceItemKind.Base]);

    const baseTx = await db
      .select({
        isFree: credit_transactions.is_free,
        amountMicrodollars: credit_transactions.amount_microdollars,
        stripePaymentId: credit_transactions.stripe_payment_id,
      })
      .from(credit_transactions)
      .where(
        and(
          eq(credit_transactions.kilo_user_id, user.id),
          eq(credit_transactions.description, 'Kilo Pass base credits (tier_49, yearly)')
        )
      );
    expect(baseTx).toHaveLength(1);
    expect(baseTx[0]?.isFree).toBe(false);
    expect(baseTx[0]?.amountMicrodollars).toBe(49_000_000);
    // We treat the Stripe invoice ID as the canonical paid-credit idempotency key.
    expect(baseTx[0]?.stripePaymentId).toBe(invoiceId);
  });

  test('yearly: Dec 31 service period paid Jan 1 schedules next base grant in Jan and next annual renewal does not collide', async () => {
    const { handleKiloPassInvoicePaid } =
      await import('@/lib/kilo-pass/stripe-handlers-invoice-paid');

    const user = await insertTestUser({
      total_microdollars_acquired: 0,
      microdollars_used: 0,
    });
    const stripeSubId = `sub_${Math.random()}`;

    const meta = kiloPassMetadata({
      kiloUserId: user.id,
      tier: KiloPassTier.Tier49,
      cadence: KiloPassCadence.Yearly,
    });
    const subscription = makeStripeSubscription({
      id: stripeSubId,
      start_date_seconds: Date.parse('2025-12-31T00:00:00.000Z') / 1000,
      metadata: meta,
    });
    const retrieve = jest.fn(async () => subscription);
    const stripe = { subscriptions: { retrieve } };
    const priceId = await getKiloPassPriceId({
      tier: KiloPassTier.Tier49,
      cadence: KiloPassCadence.Yearly,
    });

    const initialPeriodStartSeconds = Date.parse('2025-12-31T00:00:00.000Z') / 1000;
    const initialInvoiceId = `inv_yearly_new_year_${Math.random()}`;
    const initialInvoice = makeStripeInvoice({
      id: initialInvoiceId,
      amount_paid_cents: 58_800,
      period_start_seconds: initialPeriodStartSeconds,
      servicePeriodStartSeconds: initialPeriodStartSeconds,
      created_seconds: initialPeriodStartSeconds,
      paid_seconds: Date.parse('2026-01-01T00:00:00.000Z') / 1000,
      priceId,
      subscriptionIdOrExpanded: stripeSubId,
      metadata: meta,
      invoicePaymentId: `inpay_${Math.random()}`,
      invoicePayment: {
        type: 'charge',
        charge: makeFingerprintCharge(`ch_${Math.random()}`, 'card', `fp_${Math.random()}`),
      },
      billingReason: 'subscription_create',
    });

    await handleKiloPassInvoicePaid({
      eventId: `evt_yearly_new_year_${Math.random()}`,
      invoice: initialInvoice,
      stripe: stripe as unknown as Stripe,
    });

    const afterInitial = await db.query.kilo_pass_subscriptions.findFirst({
      where: eq(kilo_pass_subscriptions.stripe_subscription_id, stripeSubId),
    });
    expect(afterInitial?.next_yearly_issue_at).toBeTruthy();
    if (!afterInitial?.next_yearly_issue_at) {
      throw new Error('Expected next_yearly_issue_at to be set after initial invoice');
    }
    expect(new Date(afterInitial.next_yearly_issue_at).toISOString()).toBe(
      '2026-01-31T00:00:00.000Z'
    );

    const initialIssuance = await db.query.kilo_pass_issuances.findFirst({
      where: eq(kilo_pass_issuances.stripe_invoice_id, initialInvoiceId),
    });
    expect(initialIssuance?.issue_month).toBe('2025-12-01');

    // Cron catch-up fills Jan–Nov 2026 and skips the capped Dec 2026 header, leaving
    // December free for the next annual renewal's invoice issuance.
    await runKiloPassYearlyMonthlyBaseCron(db, {
      now: new Date('2026-12-31T00:00:00.000Z'),
    });

    const cronDecemberIssuance = await db.query.kilo_pass_issuances.findFirst({
      where: and(
        eq(kilo_pass_issuances.kilo_pass_subscription_id, afterInitial.id),
        eq(kilo_pass_issuances.issue_month, '2026-12-01')
      ),
    });
    expect(cronDecemberIssuance).toBeUndefined();

    const renewalPeriodStartSeconds = Date.parse('2026-12-31T00:00:00.000Z') / 1000;
    const renewalInvoiceId = `inv_yearly_renewal_${Math.random()}`;
    const renewalInvoice = makeStripeInvoice({
      id: renewalInvoiceId,
      amount_paid_cents: 58_800,
      period_start_seconds: renewalPeriodStartSeconds,
      servicePeriodStartSeconds: renewalPeriodStartSeconds,
      created_seconds: renewalPeriodStartSeconds,
      paid_seconds: Date.parse('2027-01-01T00:00:00.000Z') / 1000,
      priceId,
      subscriptionIdOrExpanded: stripeSubId,
      metadata: meta,
      billingReason: 'subscription_cycle',
    });

    await handleKiloPassInvoicePaid({
      eventId: `evt_yearly_renewal_${Math.random()}`,
      invoice: renewalInvoice,
      stripe: stripe as unknown as Stripe,
    });

    const renewalIssuance = await db.query.kilo_pass_issuances.findFirst({
      where: eq(kilo_pass_issuances.stripe_invoice_id, renewalInvoiceId),
    });
    expect(renewalIssuance?.issue_month).toBe('2026-12-01');

    const renewalBaseTx = await db.query.credit_transactions.findFirst({
      where: eq(credit_transactions.stripe_payment_id, renewalInvoiceId),
    });
    expect(renewalBaseTx?.amount_microdollars).toBe(49_000_000);

    const afterRenewal = await db.query.kilo_pass_subscriptions.findFirst({
      where: eq(kilo_pass_subscriptions.stripe_subscription_id, stripeSubId),
    });
    expect(afterRenewal?.next_yearly_issue_at).toBeTruthy();
    if (!afterRenewal?.next_yearly_issue_at) {
      throw new Error('Expected next_yearly_issue_at to be set after renewal invoice');
    }
    expect(new Date(afterRenewal.next_yearly_issue_at).toISOString()).toBe(
      '2027-01-31T00:00:00.000Z'
    );
  });

  test.each(['none', 'fee', 'proration', 'monthly', 'wrong-tier', 'paginated'] as const)(
    'yearly: tier upgrade finds the annual product after %s lines and releases the schedule',
    async leadingKind => {
      const { handleKiloPassInvoicePaid } =
        await import('@/lib/kilo-pass/stripe-handlers-invoice-paid');

      const user = await insertTestUser({ total_microdollars_acquired: 0, microdollars_used: 0 });

      const stripeSubId = `sub_${Math.random()}`;
      const stripeScheduleId = `sched_${Math.random()}`;
      const scheduledChangeId = randomUUID();

      const startedAt = '2024-01-01T00:00:00.000Z';
      // Yearly cycle #2 started Jan 2025. By Apr 2025 (effectiveAt), 3 months of
      // credits were issued (Jan, Feb, Mar). Remaining should be 12 - 3 = 9.
      const effectiveAt = '2025-04-01T00:00:00.000Z';

      const [sub] = await db
        .insert(kilo_pass_subscriptions)
        .values({
          kilo_user_id: user.id,
          provider_subscription_id: stripeSubId,
          stripe_subscription_id: stripeSubId,
          tier: KiloPassTier.Tier19,
          cadence: KiloPassCadence.Yearly,
          status: 'active',
          cancel_at_period_end: false,
          started_at: startedAt,
          ended_at: null,
          current_streak_months: 0,
          next_yearly_issue_at: '2025-04-01T00:00:00.000Z',
        })
        .returning({ id: kilo_pass_subscriptions.id });
      if (!sub) throw new Error('Failed to insert subscription');

      // Seed 3 monthly issuances in the current yearly cycle (Jan, Feb, Mar 2025)
      for (const month of ['2025-01-01', '2025-02-01', '2025-03-01']) {
        await seedBaseIssuance({
          subscriptionId: sub.id,
          kiloUserId: user.id,
          issueMonth: month,
          amountUsd: 19,
        });
      }

      await db.insert(kilo_pass_scheduled_changes).values({
        id: scheduledChangeId,
        kilo_user_id: user.id,
        stripe_subscription_id: stripeSubId,
        from_tier: KiloPassTier.Tier19,
        from_cadence: KiloPassCadence.Yearly,
        to_tier: KiloPassTier.Tier49,
        to_cadence: KiloPassCadence.Yearly,
        stripe_schedule_id: stripeScheduleId,
        effective_at: effectiveAt,
        status: KiloPassScheduledChangeStatus.NotStarted,
      });

      const meta = kiloPassMetadata({
        kiloUserId: user.id,
        tier: KiloPassTier.Tier49,
        cadence: KiloPassCadence.Yearly,
        kiloPassScheduledChangeId: scheduledChangeId,
      });

      const subscription = makeStripeSubscription({
        id: stripeSubId,
        start_date_seconds: 1_704_067_200, // 2024-01-01T00:00:00Z
        metadata: meta,
      });

      const retrieve = jest.fn(async () => subscription);
      const release = jest.fn(async (_scheduleId: string) => ({}));
      const leadingPriceId = await getKiloPassPriceId({
        tier: leadingKind === 'wrong-tier' ? KiloPassTier.Tier49 : KiloPassTier.Tier19,
        cadence: leadingKind === 'monthly' ? KiloPassCadence.Monthly : KiloPassCadence.Yearly,
      });
      const isFee = leadingKind === 'fee' || leadingKind === 'paginated';
      const leadingLines =
        leadingKind === 'none'
          ? []
          : [
              {
                metadata: isFee ? buildServiceFeeLineMetadata('annual-upgrade-fee') : {},
                pricing: { price_details: { price: isFee ? 'price_service_fee' : leadingPriceId } },
                parent: isFee
                  ? null
                  : {
                      type: 'subscription_item_details',
                      subscription_item_details: { proration: leadingKind === 'proration' },
                    },
                period: isFee
                  ? { start: 1_735_689_600, end: 1_735_776_000 }
                  : { start: 1_733_011_200, end: 1_764_547_200 },
              } as Stripe.InvoiceLineItem,
            ];
      const invoiceListParams = {
        yearlyPeriodStartSeconds: 1_735_689_600,
        yearlyPeriodEndSeconds: 1_767_225_600,
        leadingLines,
      };
      const list = makeInvoicesListMock({
        ...invoiceListParams,
        hasMore: leadingKind === 'paginated',
      });
      const allLines = makeInvoicesListMock(invoiceListParams);
      const stripe = {
        subscriptions: {
          retrieve,
        },
        subscriptionSchedules: {
          release,
        },
        invoices: {
          list,
          listLineItems: jest.fn(async function* () {
            const page = await allLines();
            yield* page.data[0].lines.data;
          }),
        },
      };

      const priceId = await getKiloPassPriceId({
        tier: KiloPassTier.Tier49,
        cadence: KiloPassCadence.Yearly,
      });

      const invoiceId = `inv_yearly_upgrade_${Math.random()}`;
      const invoice = makeStripeInvoice({
        id: invoiceId,
        amount_paid_cents: 49_00 * 12,
        period_start_seconds: 1_743_465_600, // 2025-04-01T00:00:00Z
        created_seconds: 1_743_465_600,
        paid_seconds: 1_743_552_000, // 2025-04-02T00:00:00Z
        priceId,
        subscriptionIdOrExpanded: stripeSubId,
        metadata: meta,
      });

      await handleKiloPassInvoicePaid({
        eventId: 'evt_test_yearly_upgrade',
        invoice,
        stripe: stripe as unknown as Stripe,
      });

      expect(release).toHaveBeenCalledWith(stripeScheduleId);

      const scheduledChangeRow = await db.query.kilo_pass_scheduled_changes.findFirst({
        where: eq(kilo_pass_scheduled_changes.id, scheduledChangeId),
      });
      expect(scheduledChangeRow).toBeTruthy();
      expect(scheduledChangeRow?.status).toBe(KiloPassScheduledChangeStatus.Released);
      expect(scheduledChangeRow?.deleted_at).not.toBeNull();

      const syntheticInvoiceId = `kilo-pass-yearly-remaining:${scheduledChangeId}`;
      const remainingTx = await db.query.credit_transactions.findFirst({
        where: eq(credit_transactions.stripe_payment_id, syntheticInvoiceId),
      });
      expect(remainingTx).toBeTruthy();
      expect(remainingTx?.amount_microdollars).toBe(171_000_000);

      const remainingAuditLog = await db.query.kilo_pass_audit_log.findFirst({
        where: eq(kilo_pass_audit_log.stripe_invoice_id, syntheticInvoiceId),
      });
      expect(remainingAuditLog?.action).toBe(KiloPassAuditLogAction.IssueYearlyRemainingCredits);
      expect(remainingAuditLog?.stripe_event_id).toBe('evt_test_yearly_upgrade');
      expect(remainingAuditLog?.payload_json).toEqual(
        expect.objectContaining({
          triggeringStripeInvoiceId: invoiceId,
          remainingMonths: 9,
        })
      );
    }
  );

  test('yearly: upgrade invoice appearing in invoices.list does not match as the billing cycle invoice (regression #1274)', async () => {
    // Stripe returns invoices newest-first from invoices.list. When a yearly
    // upgrade invoice is paid, Stripe may return it in the list alongside the
    // original yearly invoice. The upgrade invoice's period also contains the
    // effective date, so without filtering it out, the code would incorrectly
    // use the upgrade invoice's period to compute months elapsed — yielding 0
    // months used and over-issuing remaining credits.
    const { handleKiloPassInvoicePaid } =
      await import('@/lib/kilo-pass/stripe-handlers-invoice-paid');

    const user = await insertTestUser({ total_microdollars_acquired: 0, microdollars_used: 0 });

    const stripeSubId = `sub_${Math.random()}`;
    const stripeScheduleId = `sched_${Math.random()}`;
    const scheduledChangeId = randomUUID();

    const startedAt = '2024-01-01T00:00:00.000Z';
    const effectiveAt = '2025-04-01T00:00:00.000Z';

    const [sub] = await db
      .insert(kilo_pass_subscriptions)
      .values({
        kilo_user_id: user.id,
        provider_subscription_id: stripeSubId,
        stripe_subscription_id: stripeSubId,
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Yearly,
        status: 'active',
        cancel_at_period_end: false,
        started_at: startedAt,
        ended_at: null,
        current_streak_months: 0,
        next_yearly_issue_at: '2025-04-01T00:00:00.000Z',
      })
      .returning({ id: kilo_pass_subscriptions.id });
    if (!sub) throw new Error('Failed to insert subscription');

    for (const month of ['2025-01-01', '2025-02-01', '2025-03-01']) {
      await seedBaseIssuance({
        subscriptionId: sub.id,
        kiloUserId: user.id,
        issueMonth: month,
        amountUsd: 19,
      });
    }

    await db.insert(kilo_pass_scheduled_changes).values({
      id: scheduledChangeId,
      kilo_user_id: user.id,
      stripe_subscription_id: stripeSubId,
      from_tier: KiloPassTier.Tier19,
      from_cadence: KiloPassCadence.Yearly,
      to_tier: KiloPassTier.Tier49,
      to_cadence: KiloPassCadence.Yearly,
      stripe_schedule_id: stripeScheduleId,
      effective_at: effectiveAt,
      status: KiloPassScheduledChangeStatus.NotStarted,
    });

    const meta = kiloPassMetadata({
      kiloUserId: user.id,
      tier: KiloPassTier.Tier49,
      cadence: KiloPassCadence.Yearly,
      kiloPassScheduledChangeId: scheduledChangeId,
    });

    const subscription = makeStripeSubscription({
      id: stripeSubId,
      start_date_seconds: 1_704_067_200, // 2024-01-01T00:00:00Z
      metadata: meta,
    });

    const invoiceId = `inv_yearly_upgrade_regression_${Math.random()}`;

    // Simulate real Stripe behavior: invoices.list returns the upgrade invoice
    // (newest) BEFORE the original yearly invoice. Both periods contain the
    // effective date.
    const upgradeInvoicePeriodStart = 1_743_465_600; // 2025-04-01 (upgrade start)
    const upgradeInvoicePeriodEnd = 1_775_001_600; // 2026-04-01
    const originalYearlyPeriodStart = 1_735_689_600; // 2025-01-01
    const originalYearlyPeriodEnd = 1_767_225_600; // 2026-01-01

    const list = jest.fn(async () => ({
      data: [
        // Newest first — the upgrade invoice itself
        {
          id: invoiceId,
          lines: {
            data: [
              {
                period: {
                  start: upgradeInvoicePeriodStart,
                  end: upgradeInvoicePeriodEnd,
                },
              },
            ],
          },
        },
        // Original yearly invoice
        {
          id: `in_original_yearly_${Math.random()}`,
          lines: {
            data: [
              {
                metadata: {},
                pricing: {
                  price_details: { price: process.env.STRIPE_KILO_PASS_TIER_19_YEARLY_PRICE_ID },
                },
                parent: {
                  type: 'subscription_item_details',
                  subscription_item_details: { proration: false },
                },
                period: {
                  start: originalYearlyPeriodStart,
                  end: originalYearlyPeriodEnd,
                },
              },
            ],
          },
        },
      ],
    }));

    const retrieve = jest.fn(async () => subscription);
    const release = jest.fn(async (_scheduleId: string) => ({}));
    const stripe = {
      subscriptions: { retrieve },
      subscriptionSchedules: { release },
      invoices: { list },
    };

    const priceId = await getKiloPassPriceId({
      tier: KiloPassTier.Tier49,
      cadence: KiloPassCadence.Yearly,
    });

    const invoice = makeStripeInvoice({
      id: invoiceId,
      amount_paid_cents: 49_00 * 12,
      period_start_seconds: upgradeInvoicePeriodStart,
      created_seconds: upgradeInvoicePeriodStart,
      paid_seconds: upgradeInvoicePeriodStart + 3600,
      priceId,
      subscriptionIdOrExpanded: stripeSubId,
      metadata: meta,
    });

    await handleKiloPassInvoicePaid({
      eventId: 'evt_test_yearly_upgrade_regression_1274',
      invoice,
      stripe: stripe as unknown as Stripe,
    });

    const syntheticInvoiceId = `kilo-pass-yearly-remaining:${scheduledChangeId}`;
    const remainingTx = await db.query.credit_transactions.findFirst({
      where: eq(credit_transactions.stripe_payment_id, syntheticInvoiceId),
    });
    expect(remainingTx).toBeTruthy();
    // 3 months used (Jan, Feb, Mar). 9 remaining × $19 = $171.
    // Without the fix, the upgrade invoice would match first, yielding 0 months
    // elapsed and 12 remaining × $19 = $228 (wrong).
    expect(remainingTx?.amount_microdollars).toBe(171_000_000);

    const remainingAuditLog = await db.query.kilo_pass_audit_log.findFirst({
      where: eq(kilo_pass_audit_log.stripe_invoice_id, syntheticInvoiceId),
    });
    expect(remainingAuditLog?.payload_json).toEqual(
      expect.objectContaining({
        remainingMonths: 9,
      })
    );
  });

  test('yearly: remaining credits use invoice billing period, not started_at, after a prior cadence change', async () => {
    // Scenario: subscription started monthly on Mar 1, switched to yearly on Apr 1
    // (billing_cycle_anchor: phase_start reset the billing cycle). Then user uptiers
    // on May 1 — only 1 month into the yearly cycle. The handler should issue 11
    // remaining months, not fewer (which would happen if it used started_at to compute
    // months elapsed).
    const { handleKiloPassInvoicePaid } =
      await import('@/lib/kilo-pass/stripe-handlers-invoice-paid');

    const user = await insertTestUser({ total_microdollars_acquired: 0, microdollars_used: 0 });

    const stripeSubId = `sub_${Math.random()}`;
    const stripeScheduleId = `sched_${Math.random()}`;
    const scheduledChangeId = randomUUID();

    // started_at is the ORIGINAL subscription start (when it was monthly).
    // The yearly billing cycle actually started Apr 1 (after cadence change with
    // billing_cycle_anchor: phase_start).
    const startedAt = '2025-03-01T00:00:00.000Z';
    const effectiveAt = '2025-05-01T00:00:00.000Z';
    // The yearly billing period runs Apr 1 2025 → Apr 1 2026.
    const yearlyBillingPeriodStartSeconds = 1_743_465_600; // 2025-04-01T00:00:00Z
    const yearlyBillingPeriodEndSeconds = 1_775_001_600; // 2026-04-01T00:00:00Z

    const [sub] = await db
      .insert(kilo_pass_subscriptions)
      .values({
        kilo_user_id: user.id,
        provider_subscription_id: stripeSubId,
        stripe_subscription_id: stripeSubId,
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Yearly,
        status: 'active',
        cancel_at_period_end: false,
        started_at: startedAt,
        ended_at: null,
        current_streak_months: 0,
        next_yearly_issue_at: '2025-05-01T00:00:00.000Z',
      })
      .returning({ id: kilo_pass_subscriptions.id });
    if (!sub) throw new Error('Failed to insert subscription');

    // Seed 1 monthly issuance in the current yearly cycle (Apr 2025)
    await seedBaseIssuance({
      subscriptionId: sub.id,
      kiloUserId: user.id,
      issueMonth: '2025-04-01',
      amountUsd: 19,
    });

    await db.insert(kilo_pass_scheduled_changes).values({
      id: scheduledChangeId,
      kilo_user_id: user.id,
      stripe_subscription_id: stripeSubId,
      from_tier: KiloPassTier.Tier19,
      from_cadence: KiloPassCadence.Yearly,
      to_tier: KiloPassTier.Tier49,
      to_cadence: KiloPassCadence.Yearly,
      stripe_schedule_id: stripeScheduleId,
      effective_at: effectiveAt,
      status: KiloPassScheduledChangeStatus.NotStarted,
    });

    const meta = kiloPassMetadata({
      kiloUserId: user.id,
      tier: KiloPassTier.Tier49,
      cadence: KiloPassCadence.Yearly,
      kiloPassScheduledChangeId: scheduledChangeId,
    });

    const subscription = makeStripeSubscription({
      id: stripeSubId,
      start_date_seconds: 1_740_787_200, // 2025-03-01T00:00:00Z (original start)
      metadata: meta,
    });

    const retrieve = jest.fn(async () => subscription);
    const release = jest.fn(async (_scheduleId: string) => ({}));
    // Yearly cycle started Apr 1 2025 (after cadence change from monthly).
    const list = makeInvoicesListMock({
      yearlyPeriodStartSeconds: yearlyBillingPeriodStartSeconds,
      yearlyPeriodEndSeconds: yearlyBillingPeriodEndSeconds,
    });
    const stripe = {
      subscriptions: { retrieve },
      subscriptionSchedules: { release },
      invoices: { list },
    };

    const priceId = await getKiloPassPriceId({
      tier: KiloPassTier.Tier49,
      cadence: KiloPassCadence.Yearly,
    });

    const invoiceId = `inv_yearly_upgrade_after_cadence_change_${Math.random()}`;
    const invoice = makeStripeInvoice({
      id: invoiceId,
      amount_paid_cents: 49_00 * 12,
      period_start_seconds: yearlyBillingPeriodEndSeconds, // Stripe sets period_start to the new period
      created_seconds: 1_746_057_600, // 2025-05-01T00:00:00Z
      paid_seconds: 1_746_057_600,
      priceId,
      subscriptionIdOrExpanded: stripeSubId,
      metadata: meta,
    });

    await handleKiloPassInvoicePaid({
      eventId: 'evt_test_yearly_upgrade_after_cadence_change',
      invoice,
      stripe: stripe as unknown as Stripe,
    });

    const syntheticInvoiceId = `kilo-pass-yearly-remaining:${scheduledChangeId}`;
    const remainingTx = await db.query.credit_transactions.findFirst({
      where: eq(credit_transactions.stripe_payment_id, syntheticInvoiceId),
    });
    expect(remainingTx).toBeTruthy();
    // Only 1 month was used (Apr). 11 remaining × $19 = $209.
    expect(remainingTx?.amount_microdollars).toBe(209_000_000);

    const remainingAuditLog = await db.query.kilo_pass_audit_log.findFirst({
      where: eq(kilo_pass_audit_log.stripe_invoice_id, syntheticInvoiceId),
    });
    expect(remainingAuditLog?.payload_json).toEqual(
      expect.objectContaining({
        remainingMonths: 11,
      })
    );
  });

  test('yearly: prior monthly issuances outside the 12-month window do not inflate remaining credits', async () => {
    // Scenario: user subscribes monthly for 2 months (Jan–Feb 2025), cancels,
    // comes back 4 months later and subscribes yearly (Jul 2025). After 2 months
    // of yearly credits (Jul, Aug), they uptier in Sep 2025.
    // The old monthly issuances (Jan, Feb) should NOT count — only the 2 yearly
    // issuances matter. Remaining = 12 - 2 = 10.
    const { handleKiloPassInvoicePaid } =
      await import('@/lib/kilo-pass/stripe-handlers-invoice-paid');

    const user = await insertTestUser({ total_microdollars_acquired: 0, microdollars_used: 0 });

    const stripeSubId = `sub_${Math.random()}`;
    const stripeScheduleId = `sched_${Math.random()}`;
    const scheduledChangeId = randomUUID();

    const startedAt = '2025-01-01T00:00:00.000Z';
    const effectiveAt = '2025-09-01T00:00:00.000Z';

    const [sub] = await db
      .insert(kilo_pass_subscriptions)
      .values({
        kilo_user_id: user.id,
        provider_subscription_id: stripeSubId,
        stripe_subscription_id: stripeSubId,
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Yearly,
        status: 'active',
        cancel_at_period_end: false,
        started_at: startedAt,
        ended_at: null,
        current_streak_months: 0,
        next_yearly_issue_at: '2025-09-01T00:00:00.000Z',
      })
      .returning({ id: kilo_pass_subscriptions.id });
    if (!sub) throw new Error('Failed to insert subscription');

    // Old monthly issuances from before the gap — should not affect remaining
    // credits since the Stripe invoice period anchors the yearly cycle to Jul 2025.
    for (const month of ['2025-01-01', '2025-02-01']) {
      await seedBaseIssuance({
        subscriptionId: sub.id,
        kiloUserId: user.id,
        issueMonth: month,
        amountUsd: 19,
      });
    }

    // Yearly issuances (Jul, Aug 2025)
    for (const month of ['2025-07-01', '2025-08-01']) {
      await seedBaseIssuance({
        subscriptionId: sub.id,
        kiloUserId: user.id,
        issueMonth: month,
        amountUsd: 19,
      });
    }

    await db.insert(kilo_pass_scheduled_changes).values({
      id: scheduledChangeId,
      kilo_user_id: user.id,
      stripe_subscription_id: stripeSubId,
      from_tier: KiloPassTier.Tier19,
      from_cadence: KiloPassCadence.Yearly,
      to_tier: KiloPassTier.Tier49,
      to_cadence: KiloPassCadence.Yearly,
      stripe_schedule_id: stripeScheduleId,
      effective_at: effectiveAt,
      status: KiloPassScheduledChangeStatus.NotStarted,
    });

    const meta = kiloPassMetadata({
      kiloUserId: user.id,
      tier: KiloPassTier.Tier49,
      cadence: KiloPassCadence.Yearly,
      kiloPassScheduledChangeId: scheduledChangeId,
    });

    const subscription = makeStripeSubscription({
      id: stripeSubId,
      start_date_seconds: 1_735_689_600, // 2025-01-01T00:00:00Z
      metadata: meta,
    });

    const retrieve = jest.fn(async () => subscription);
    const release = jest.fn(async (_scheduleId: string) => ({}));
    // Yearly cycle started Jul 1 2025 (after gap and re-subscription).
    const list = makeInvoicesListMock({
      yearlyPeriodStartSeconds: 1_751_328_000, // 2025-07-01T00:00:00Z
      yearlyPeriodEndSeconds: 1_782_864_000, // 2026-07-01T00:00:00Z
    });
    const stripe = {
      subscriptions: { retrieve },
      subscriptionSchedules: { release },
      invoices: { list },
    };

    const priceId = await getKiloPassPriceId({
      tier: KiloPassTier.Tier49,
      cadence: KiloPassCadence.Yearly,
    });

    const invoiceId = `inv_yearly_upgrade_with_gap_${Math.random()}`;
    const invoice = makeStripeInvoice({
      id: invoiceId,
      amount_paid_cents: 49_00 * 12,
      period_start_seconds: 1_756_684_800, // 2025-09-01T00:00:00Z
      created_seconds: 1_756_684_800,
      paid_seconds: 1_756_684_800,
      priceId,
      subscriptionIdOrExpanded: stripeSubId,
      metadata: meta,
    });

    await handleKiloPassInvoicePaid({
      eventId: 'evt_test_yearly_upgrade_with_gap',
      invoice,
      stripe: stripe as unknown as Stripe,
    });

    const syntheticInvoiceId = `kilo-pass-yearly-remaining:${scheduledChangeId}`;
    const remainingTx = await db.query.credit_transactions.findFirst({
      where: eq(credit_transactions.stripe_payment_id, syntheticInvoiceId),
    });
    expect(remainingTx).toBeTruthy();
    // Only 2 yearly months used (Jul, Aug). 10 remaining × $19 = $190.
    // The old monthly issuances (Jan, Feb) must NOT count.
    expect(remainingTx?.amount_microdollars).toBe(190_000_000);

    const remainingAuditLog = await db.query.kilo_pass_audit_log.findFirst({
      where: eq(kilo_pass_audit_log.stripe_invoice_id, syntheticInvoiceId),
    });
    expect(remainingAuditLog?.payload_json).toEqual(
      expect.objectContaining({
        remainingMonths: 10,
      })
    );
  });

  test('yearly: upgrade at exactly month 12 (full year used) issues 0 remaining credits', async () => {
    // User has used all 12 months of their yearly cycle. Upgrading at the cycle
    // boundary should not issue any remaining credits.
    const { handleKiloPassInvoicePaid } =
      await import('@/lib/kilo-pass/stripe-handlers-invoice-paid');

    const user = await insertTestUser({ total_microdollars_acquired: 0, microdollars_used: 0 });

    const stripeSubId = `sub_${Math.random()}`;
    const stripeScheduleId = `sched_${Math.random()}`;
    const scheduledChangeId = randomUUID();

    const startedAt = '2024-01-01T00:00:00.000Z';
    // effectiveAt = exactly 12 months after cycle start
    const effectiveAt = '2025-01-01T00:00:00.000Z';

    const [sub] = await db
      .insert(kilo_pass_subscriptions)
      .values({
        kilo_user_id: user.id,
        provider_subscription_id: stripeSubId,
        stripe_subscription_id: stripeSubId,
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Yearly,
        status: 'active',
        cancel_at_period_end: false,
        started_at: startedAt,
        ended_at: null,
        current_streak_months: 0,
        next_yearly_issue_at: '2025-01-01T00:00:00.000Z',
      })
      .returning({ id: kilo_pass_subscriptions.id });
    if (!sub) throw new Error('Failed to insert subscription');

    await db.insert(kilo_pass_scheduled_changes).values({
      id: scheduledChangeId,
      kilo_user_id: user.id,
      stripe_subscription_id: stripeSubId,
      from_tier: KiloPassTier.Tier19,
      from_cadence: KiloPassCadence.Yearly,
      to_tier: KiloPassTier.Tier49,
      to_cadence: KiloPassCadence.Yearly,
      stripe_schedule_id: stripeScheduleId,
      effective_at: effectiveAt,
      status: KiloPassScheduledChangeStatus.NotStarted,
    });

    const meta = kiloPassMetadata({
      kiloUserId: user.id,
      tier: KiloPassTier.Tier49,
      cadence: KiloPassCadence.Yearly,
      kiloPassScheduledChangeId: scheduledChangeId,
    });

    const subscription = makeStripeSubscription({
      id: stripeSubId,
      start_date_seconds: 1_704_067_200, // 2024-01-01
      metadata: meta,
    });

    const retrieve = jest.fn(async () => subscription);
    const release = jest.fn(async (_scheduleId: string) => ({}));
    // Yearly cycle ran Jan 2024 → Jan 2025. Effective = Jan 2025 = cycle end.
    const list = makeInvoicesListMock({
      yearlyPeriodStartSeconds: 1_704_067_200, // 2024-01-01
      yearlyPeriodEndSeconds: 1_735_689_600, // 2025-01-01
    });
    const stripe = {
      subscriptions: { retrieve },
      subscriptionSchedules: { release },
      invoices: { list },
    };

    const priceId = await getKiloPassPriceId({
      tier: KiloPassTier.Tier49,
      cadence: KiloPassCadence.Yearly,
    });

    const invoiceId = `inv_yearly_upgrade_at_boundary_${Math.random()}`;
    const invoice = makeStripeInvoice({
      id: invoiceId,
      amount_paid_cents: 49_00 * 12,
      period_start_seconds: 1_735_689_600, // 2025-01-01
      created_seconds: 1_735_689_600,
      paid_seconds: 1_735_689_600,
      priceId,
      subscriptionIdOrExpanded: stripeSubId,
      metadata: meta,
    });

    await handleKiloPassInvoicePaid({
      eventId: 'evt_test_yearly_upgrade_at_boundary',
      invoice,
      stripe: stripe as unknown as Stripe,
    });

    // No remaining credits should be issued — full year was used.
    const syntheticInvoiceId = `kilo-pass-yearly-remaining:${scheduledChangeId}`;
    const remainingTx = await db.query.credit_transactions.findFirst({
      where: eq(credit_transactions.stripe_payment_id, syntheticInvoiceId),
    });
    expect(remainingTx).toBeUndefined();
  });

  test('yearly: upgrade at month 1 (just started yearly) issues 11 remaining months', async () => {
    const { handleKiloPassInvoicePaid } =
      await import('@/lib/kilo-pass/stripe-handlers-invoice-paid');

    const user = await insertTestUser({ total_microdollars_acquired: 0, microdollars_used: 0 });

    const stripeSubId = `sub_${Math.random()}`;
    const stripeScheduleId = `sched_${Math.random()}`;
    const scheduledChangeId = randomUUID();

    const startedAt = '2025-01-01T00:00:00.000Z';
    const effectiveAt = '2025-02-01T00:00:00.000Z';

    const [sub] = await db
      .insert(kilo_pass_subscriptions)
      .values({
        kilo_user_id: user.id,
        provider_subscription_id: stripeSubId,
        stripe_subscription_id: stripeSubId,
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Yearly,
        status: 'active',
        cancel_at_period_end: false,
        started_at: startedAt,
        ended_at: null,
        current_streak_months: 0,
        next_yearly_issue_at: effectiveAt,
      })
      .returning({ id: kilo_pass_subscriptions.id });
    if (!sub) throw new Error('Failed to insert subscription');

    // 1 month of credits issued (Jan)
    await seedBaseIssuance({
      subscriptionId: sub.id,
      kiloUserId: user.id,
      issueMonth: '2025-01-01',
      amountUsd: 19,
    });

    await db.insert(kilo_pass_scheduled_changes).values({
      id: scheduledChangeId,
      kilo_user_id: user.id,
      stripe_subscription_id: stripeSubId,
      from_tier: KiloPassTier.Tier19,
      from_cadence: KiloPassCadence.Yearly,
      to_tier: KiloPassTier.Tier49,
      to_cadence: KiloPassCadence.Yearly,
      stripe_schedule_id: stripeScheduleId,
      effective_at: effectiveAt,
      status: KiloPassScheduledChangeStatus.NotStarted,
    });

    const meta = kiloPassMetadata({
      kiloUserId: user.id,
      tier: KiloPassTier.Tier49,
      cadence: KiloPassCadence.Yearly,
      kiloPassScheduledChangeId: scheduledChangeId,
    });

    const subscription = makeStripeSubscription({
      id: stripeSubId,
      start_date_seconds: 1_735_689_600, // 2025-01-01
      metadata: meta,
    });

    const retrieve = jest.fn(async () => subscription);
    const release = jest.fn(async (_scheduleId: string) => ({}));
    const list = makeInvoicesListMock({
      yearlyPeriodStartSeconds: 1_735_689_600, // 2025-01-01
      yearlyPeriodEndSeconds: 1_767_225_600, // 2026-01-01
    });
    const stripe = {
      subscriptions: { retrieve },
      subscriptionSchedules: { release },
      invoices: { list },
    };

    const priceId = await getKiloPassPriceId({
      tier: KiloPassTier.Tier49,
      cadence: KiloPassCadence.Yearly,
    });

    const invoiceId = `inv_yearly_upgrade_month1_${Math.random()}`;
    const invoice = makeStripeInvoice({
      id: invoiceId,
      amount_paid_cents: 49_00 * 12,
      period_start_seconds: 1_738_368_000, // 2025-02-01
      created_seconds: 1_738_368_000,
      paid_seconds: 1_738_368_000,
      priceId,
      subscriptionIdOrExpanded: stripeSubId,
      metadata: meta,
    });

    await handleKiloPassInvoicePaid({
      eventId: 'evt_test_yearly_upgrade_month1',
      invoice,
      stripe: stripe as unknown as Stripe,
    });

    const syntheticInvoiceId = `kilo-pass-yearly-remaining:${scheduledChangeId}`;
    const remainingTx = await db.query.credit_transactions.findFirst({
      where: eq(credit_transactions.stripe_payment_id, syntheticInvoiceId),
    });
    expect(remainingTx).toBeTruthy();
    // 1 month used, 11 remaining × $19 = $209
    expect(remainingTx?.amount_microdollars).toBe(209_000_000);

    const remainingAuditLog = await db.query.kilo_pass_audit_log.findFirst({
      where: eq(kilo_pass_audit_log.stripe_invoice_id, syntheticInvoiceId),
    });
    expect(remainingAuditLog?.payload_json).toEqual(
      expect.objectContaining({ remainingMonths: 11 })
    );
  });

  test('yearly: falls back to effective_at - 12 months when no matching yearly Stripe invoice found', async () => {
    const { handleKiloPassInvoicePaid } =
      await import('@/lib/kilo-pass/stripe-handlers-invoice-paid');

    const user = await insertTestUser({ total_microdollars_acquired: 0, microdollars_used: 0 });

    const stripeSubId = `sub_${Math.random()}`;
    const stripeScheduleId = `sched_${Math.random()}`;
    const scheduledChangeId = randomUUID();

    const startedAt = '2025-01-01T00:00:00.000Z';
    const effectiveAt = '2025-04-01T00:00:00.000Z';

    const [sub] = await db
      .insert(kilo_pass_subscriptions)
      .values({
        kilo_user_id: user.id,
        provider_subscription_id: stripeSubId,
        stripe_subscription_id: stripeSubId,
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Yearly,
        status: 'active',
        cancel_at_period_end: false,
        started_at: startedAt,
        ended_at: null,
        current_streak_months: 0,
        next_yearly_issue_at: effectiveAt,
      })
      .returning({ id: kilo_pass_subscriptions.id });
    if (!sub) throw new Error('Failed to insert subscription');

    await db.insert(kilo_pass_scheduled_changes).values({
      id: scheduledChangeId,
      kilo_user_id: user.id,
      stripe_subscription_id: stripeSubId,
      from_tier: KiloPassTier.Tier19,
      from_cadence: KiloPassCadence.Yearly,
      to_tier: KiloPassTier.Tier49,
      to_cadence: KiloPassCadence.Yearly,
      stripe_schedule_id: stripeScheduleId,
      effective_at: effectiveAt,
      status: KiloPassScheduledChangeStatus.NotStarted,
    });

    const meta = kiloPassMetadata({
      kiloUserId: user.id,
      tier: KiloPassTier.Tier49,
      cadence: KiloPassCadence.Yearly,
      kiloPassScheduledChangeId: scheduledChangeId,
    });

    const subscription = makeStripeSubscription({
      id: stripeSubId,
      start_date_seconds: 1_735_689_600, // 2025-01-01
      metadata: meta,
    });

    const retrieve = jest.fn(async () => subscription);
    const release = jest.fn(async (_scheduleId: string) => ({}));
    // Return empty invoice list — no matching yearly invoice
    const list = jest.fn(async () => ({ data: [] }));
    const stripe = {
      subscriptions: { retrieve },
      subscriptionSchedules: { release },
      invoices: { list },
    };

    const priceId = await getKiloPassPriceId({
      tier: KiloPassTier.Tier49,
      cadence: KiloPassCadence.Yearly,
    });

    const invoiceId = `inv_yearly_upgrade_no_invoice_${Math.random()}`;
    const invoice = makeStripeInvoice({
      id: invoiceId,
      amount_paid_cents: 49_00 * 12,
      period_start_seconds: 1_743_465_600, // 2025-04-01
      created_seconds: 1_743_465_600,
      paid_seconds: 1_743_465_600,
      priceId,
      subscriptionIdOrExpanded: stripeSubId,
      metadata: meta,
    });

    await handleKiloPassInvoicePaid({
      eventId: 'evt_test_yearly_upgrade_no_invoice',
      invoice,
      stripe: stripe as unknown as Stripe,
    });

    // Fallback: effective_at - 12 months = Apr 2024. diff(Apr 2025, Apr 2024) = 12.
    // remaining = 0, so no credits issued.
    // This is conservative — better to under-issue than over-issue in the fallback.
    const syntheticInvoiceId = `kilo-pass-yearly-remaining:${scheduledChangeId}`;
    const remainingTx = await db.query.credit_transactions.findFirst({
      where: eq(credit_transactions.stripe_payment_id, syntheticInvoiceId),
    });
    expect(remainingTx).toBeUndefined();
  });

  test('yearly: multiple upgrades in same year — second upgrade uses its own billing cycle', async () => {
    // Scenario: yearly tier_19 (started Jan 2025), uptier to tier_49 at Mar 2025
    // (billing_cycle_anchor resets, new cycle Mar 2025 → Mar 2026), then uptier
    // again to tier_199 at May 2025. The second upgrade should see 2 months used
    // in the tier_49 cycle (Mar, Apr), giving 10 remaining × $49.
    const { handleKiloPassInvoicePaid } =
      await import('@/lib/kilo-pass/stripe-handlers-invoice-paid');

    const user = await insertTestUser({ total_microdollars_acquired: 0, microdollars_used: 0 });

    const stripeSubId = `sub_${Math.random()}`;
    const stripeScheduleId = `sched_${Math.random()}`;
    const scheduledChangeId = randomUUID();

    const startedAt = '2025-01-01T00:00:00.000Z';
    const effectiveAt = '2025-05-01T00:00:00.000Z';

    const [sub] = await db
      .insert(kilo_pass_subscriptions)
      .values({
        kilo_user_id: user.id,
        provider_subscription_id: stripeSubId,
        stripe_subscription_id: stripeSubId,
        // Already upgraded to tier_49 (first upgrade happened earlier)
        tier: KiloPassTier.Tier49,
        cadence: KiloPassCadence.Yearly,
        status: 'active',
        cancel_at_period_end: false,
        started_at: startedAt,
        ended_at: null,
        current_streak_months: 0,
        next_yearly_issue_at: effectiveAt,
      })
      .returning({ id: kilo_pass_subscriptions.id });
    if (!sub) throw new Error('Failed to insert subscription');

    await db.insert(kilo_pass_scheduled_changes).values({
      id: scheduledChangeId,
      kilo_user_id: user.id,
      stripe_subscription_id: stripeSubId,
      from_tier: KiloPassTier.Tier49,
      from_cadence: KiloPassCadence.Yearly,
      to_tier: KiloPassTier.Tier199,
      to_cadence: KiloPassCadence.Yearly,
      stripe_schedule_id: stripeScheduleId,
      effective_at: effectiveAt,
      status: KiloPassScheduledChangeStatus.NotStarted,
    });

    const meta = kiloPassMetadata({
      kiloUserId: user.id,
      tier: KiloPassTier.Tier199,
      cadence: KiloPassCadence.Yearly,
      kiloPassScheduledChangeId: scheduledChangeId,
    });

    const subscription = makeStripeSubscription({
      id: stripeSubId,
      start_date_seconds: 1_735_689_600, // 2025-01-01
      metadata: meta,
    });

    const retrieve = jest.fn(async () => subscription);
    const release = jest.fn(async (_scheduleId: string) => ({}));
    // The tier_49 yearly cycle started Mar 2025 (after first uptier reset the anchor).
    const list = makeInvoicesListMock({
      tier: KiloPassTier.Tier49,
      yearlyPeriodStartSeconds: 1_740_787_200, // 2025-03-01
      yearlyPeriodEndSeconds: 1_772_323_200, // 2026-03-01
    });
    const stripe = {
      subscriptions: { retrieve },
      subscriptionSchedules: { release },
      invoices: { list },
    };

    const priceId = await getKiloPassPriceId({
      tier: KiloPassTier.Tier199,
      cadence: KiloPassCadence.Yearly,
    });

    const invoiceId = `inv_yearly_double_upgrade_${Math.random()}`;
    const invoice = makeStripeInvoice({
      id: invoiceId,
      amount_paid_cents: 199_00 * 12,
      period_start_seconds: 1_746_057_600, // 2025-05-01
      created_seconds: 1_746_057_600,
      paid_seconds: 1_746_057_600,
      priceId,
      subscriptionIdOrExpanded: stripeSubId,
      metadata: meta,
    });

    await handleKiloPassInvoicePaid({
      eventId: 'evt_test_yearly_double_upgrade',
      invoice,
      stripe: stripe as unknown as Stripe,
    });

    const syntheticInvoiceId = `kilo-pass-yearly-remaining:${scheduledChangeId}`;
    const remainingTx = await db.query.credit_transactions.findFirst({
      where: eq(credit_transactions.stripe_payment_id, syntheticInvoiceId),
    });
    expect(remainingTx).toBeTruthy();
    // 2 months used (Mar, Apr) in the tier_49 cycle. 10 remaining × $49 = $490.
    expect(remainingTx?.amount_microdollars).toBe(490_000_000);

    const remainingAuditLog = await db.query.kilo_pass_audit_log.findFirst({
      where: eq(kilo_pass_audit_log.stripe_invoice_id, syntheticInvoiceId),
    });
    expect(remainingAuditLog?.payload_json).toEqual(
      expect.objectContaining({ remainingMonths: 10 })
    );
  });

  test('monthly: tier_49→tier_199 upgrade issues tier_199 base credits and deletes the scheduled change when the new invoice is paid', async () => {
    const { handleKiloPassInvoicePaid } =
      await import('@/lib/kilo-pass/stripe-handlers-invoice-paid');

    const user = await insertTestUser({ total_microdollars_acquired: 0, microdollars_used: 0 });

    const stripeSubId = `sub_${Math.random()}`;
    const stripeScheduleId = `sched_${Math.random()}`;
    const scheduledChangeId = randomUUID();

    await db.insert(kilo_pass_subscriptions).values({
      kilo_user_id: user.id,
      provider_subscription_id: stripeSubId,
      stripe_subscription_id: stripeSubId,
      tier: KiloPassTier.Tier49,
      cadence: KiloPassCadence.Monthly,
      status: 'active',
      cancel_at_period_end: false,
      started_at: '2025-12-01T00:00:00.000Z',
      ended_at: null,
      current_streak_months: 1,
      next_yearly_issue_at: null,
    });

    await db.insert(kilo_pass_scheduled_changes).values({
      id: scheduledChangeId,
      kilo_user_id: user.id,
      stripe_subscription_id: stripeSubId,
      from_tier: KiloPassTier.Tier49,
      from_cadence: KiloPassCadence.Monthly,
      to_tier: KiloPassTier.Tier199,
      to_cadence: KiloPassCadence.Monthly,
      stripe_schedule_id: stripeScheduleId,
      effective_at: '2026-01-01T00:00:00.000Z',
      status: KiloPassScheduledChangeStatus.NotStarted,
    });

    const meta = kiloPassMetadata({
      kiloUserId: user.id,
      tier: KiloPassTier.Tier199,
      cadence: KiloPassCadence.Monthly,
      kiloPassScheduledChangeId: scheduledChangeId,
    });

    const subscription = makeStripeSubscription({
      id: stripeSubId,
      start_date_seconds: 1_764_342_400, // 2025-12-01T00:00:00Z
      metadata: meta,
    });

    const retrieve = jest.fn(async () => subscription);
    const release = jest.fn(async (_scheduleId: string) => ({}));
    const stripe = {
      subscriptions: { retrieve },
      subscriptionSchedules: { release },
    };

    const priceId = await getKiloPassPriceId({
      tier: KiloPassTier.Tier199,
      cadence: KiloPassCadence.Monthly,
    });
    const invoiceId = `inv_monthly_upgrade_${Math.random()}`;
    const invoicePaymentId = `inpay_${Math.random()}`;
    const invoice = makeStripeInvoice({
      id: invoiceId,
      amount_paid_cents: 19900,
      period_start_seconds: 1_767_225_600, // 2026-01-01T00:00:00Z
      created_seconds: 1_767_225_600,
      priceId,
      subscriptionIdOrExpanded: stripeSubId,
      metadata: meta,
      invoicePaymentId,
    });

    await handleKiloPassInvoicePaid({
      eventId: 'evt_test_monthly_upgrade',
      invoice,
      stripe: stripe as unknown as Stripe,
    });

    expect(release).toHaveBeenCalledWith(stripeScheduleId);

    const scheduledChangeRow = await db.query.kilo_pass_scheduled_changes.findFirst({
      where: eq(kilo_pass_scheduled_changes.id, scheduledChangeId),
    });
    expect(scheduledChangeRow).toBeTruthy();
    expect(scheduledChangeRow?.status).toBe(KiloPassScheduledChangeStatus.Released);
    expect(scheduledChangeRow?.deleted_at).not.toBeNull();

    const baseTx = await db
      .select({
        isFree: credit_transactions.is_free,
        amountMicrodollars: credit_transactions.amount_microdollars,
        stripePaymentId: credit_transactions.stripe_payment_id,
      })
      .from(credit_transactions)
      .where(
        and(
          eq(credit_transactions.kilo_user_id, user.id),
          eq(credit_transactions.description, 'Kilo Pass base credits (tier_199, monthly)')
        )
      );

    expect(baseTx).toHaveLength(1);
    expect(baseTx[0]?.isFree).toBe(false);
    expect(baseTx[0]?.amountMicrodollars).toBe(199_000_000);
    // We treat the Stripe invoice ID as the canonical paid-credit idempotency key.
    expect(baseTx[0]?.stripePaymentId).toBe(invoiceId);
  });

  test('out-of-order invoice.paid does not resurrect a canceled subscription (regression)', async () => {
    const { handleKiloPassInvoicePaid } =
      await import('@/lib/kilo-pass/stripe-handlers-invoice-paid');

    const user = await insertTestUser({ total_microdollars_acquired: 0, microdollars_used: 0 });
    const stripeSubId = `sub_${Math.random()}`;

    // Pre-seed a canceled subscription row (simulating subscription was canceled after invoice was created)
    const canceledAt = 1_767_312_000; // 2026-01-02T00:00:00Z
    await db.insert(kilo_pass_subscriptions).values({
      kilo_user_id: user.id,
      provider_subscription_id: stripeSubId,
      stripe_subscription_id: stripeSubId,
      tier: KiloPassTier.Tier19,
      cadence: KiloPassCadence.Monthly,
      status: 'canceled',
      started_at: new Date(1_735_689_600 * 1000).toISOString(),
      ended_at: new Date(canceledAt * 1000).toISOString(),
      current_streak_months: 1,
    });

    const meta = kiloPassMetadata({
      kiloUserId: user.id,
      tier: KiloPassTier.Tier19,
      cadence: KiloPassCadence.Monthly,
    });

    // Stripe API returns the current (canceled) state of the subscription
    const subscription = makeStripeSubscription({
      id: stripeSubId,
      start_date_seconds: 1_735_689_600,
      metadata: meta,
      status: 'canceled',
      ended_at_seconds: canceledAt,
      canceled_at_seconds: canceledAt,
    });

    const retrieve = jest.fn(async () => subscription);
    const stripe = {
      subscriptions: {
        retrieve,
      },
    };

    const invoiceId = `inv_out_of_order_${Math.random()}`;
    const priceId = await getKiloPassPriceId({
      tier: KiloPassTier.Tier19,
      cadence: KiloPassCadence.Monthly,
    });
    // Invoice from before the cancellation
    const invoice = makeStripeInvoice({
      id: invoiceId,
      amount_paid_cents: 1900,
      period_start_seconds: 1_767_225_600, // 2026-01-01T00:00:00Z (before cancellation)
      created_seconds: 1_767_225_600,
      priceId,
      subscriptionIdOrExpanded: stripeSubId,
      metadata: meta,
    });

    await handleKiloPassInvoicePaid({
      eventId: 'evt_out_of_order',
      invoice,
      stripe: stripe as unknown as Stripe,
    });

    // Verify the subscription row was NOT resurrected to 'active'
    const subRow = await db.query.kilo_pass_subscriptions.findFirst({
      where: eq(kilo_pass_subscriptions.stripe_subscription_id, stripeSubId),
    });
    expect(subRow).toBeTruthy();
    expect(subRow?.status).toBe('canceled');
    expect(subRow?.ended_at).not.toBeNull();
  });

  test.each(['canceled', 'unpaid', 'incomplete_expired'] as const)(
    'invoice.paid reconciling a %s Stripe subscription closes its open pause event',
    async status => {
      const { handleKiloPassInvoicePaid } =
        await import('@/lib/kilo-pass/stripe-handlers-invoice-paid');

      const user = await insertTestUser({ total_microdollars_acquired: 0, microdollars_used: 0 });
      const stripeSubId = `sub_ended_paused_${Math.random()}`;
      const endedAtSeconds = 1_767_312_000;
      const [existing] = await db
        .insert(kilo_pass_subscriptions)
        .values({
          kilo_user_id: user.id,
          provider_subscription_id: stripeSubId,
          stripe_subscription_id: stripeSubId,
          tier: KiloPassTier.Tier19,
          cadence: KiloPassCadence.Monthly,
          status: 'active',
          started_at: new Date(1_735_689_600 * 1000).toISOString(),
          current_streak_months: 1,
        })
        .returning({ id: kilo_pass_subscriptions.id });
      await db.insert(kilo_pass_pause_events).values({
        kilo_pass_subscription_id: existing.id,
        paused_at: '2025-12-15T00:00:00.000Z',
        resumes_at: null,
      });

      const meta = kiloPassMetadata({
        kiloUserId: user.id,
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
      });
      const subscription = makeStripeSubscription({
        id: stripeSubId,
        start_date_seconds: 1_735_689_600,
        metadata: meta,
        status,
        ended_at_seconds: endedAtSeconds,
      });
      const priceId = await getKiloPassPriceId({
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
      });

      await handleKiloPassInvoicePaid({
        eventId: `evt_ended_paused_${status}`,
        invoice: makeStripeInvoice({
          id: `inv_ended_paused_${Math.random()}`,
          amount_paid_cents: 1900,
          period_start_seconds: 1_767_225_600,
          created_seconds: 1_767_225_600,
          priceId,
          subscriptionIdOrExpanded: stripeSubId,
          metadata: meta,
        }),
        stripe: {
          subscriptions: { retrieve: jest.fn(async () => subscription) },
        } as unknown as Stripe,
      });

      const subRow = await db.query.kilo_pass_subscriptions.findFirst({
        where: eq(kilo_pass_subscriptions.id, existing.id),
      });
      expect(subRow?.status).toBe(status);
      const pauseEvents = await db
        .select({ resumedAt: kilo_pass_pause_events.resumed_at })
        .from(kilo_pass_pause_events)
        .where(eq(kilo_pass_pause_events.kilo_pass_subscription_id, existing.id));
      expect(pauseEvents).toHaveLength(1);
      expect(pauseEvents[0]?.resumedAt).not.toBeNull();
    }
  );

  test('invoice.paid closes a pause opened after the Stripe subscription ended at reconciliation time', async () => {
    const { handleKiloPassInvoicePaid } =
      await import('@/lib/kilo-pass/stripe-handlers-invoice-paid');

    const user = await insertTestUser({ total_microdollars_acquired: 0, microdollars_used: 0 });
    const stripeSubId = `sub_ended_before_pause_${Math.random()}`;
    const endedAtSeconds = 1_767_312_000;
    const pausedAt = '2026-01-03T00:00:00.000Z';
    const [existing] = await db
      .insert(kilo_pass_subscriptions)
      .values({
        kilo_user_id: user.id,
        provider_subscription_id: stripeSubId,
        stripe_subscription_id: stripeSubId,
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
        status: 'canceled',
        started_at: new Date(1_735_689_600 * 1000).toISOString(),
        ended_at: new Date(endedAtSeconds * 1000).toISOString(),
        current_streak_months: 1,
      })
      .returning({ id: kilo_pass_subscriptions.id });
    await db.insert(kilo_pass_pause_events).values({
      kilo_pass_subscription_id: existing.id,
      paused_at: pausedAt,
      resumes_at: null,
    });

    const meta = kiloPassMetadata({
      kiloUserId: user.id,
      tier: KiloPassTier.Tier19,
      cadence: KiloPassCadence.Monthly,
    });
    const priceId = await getKiloPassPriceId({
      tier: KiloPassTier.Tier19,
      cadence: KiloPassCadence.Monthly,
    });
    const handlerStartedAtMs = Date.now();

    await expect(
      handleKiloPassInvoicePaid({
        eventId: 'evt_ended_before_pause',
        invoice: makeStripeInvoice({
          id: `inv_ended_before_pause_${Math.random()}`,
          amount_paid_cents: 1900,
          period_start_seconds: 1_767_225_600,
          created_seconds: 1_767_225_600,
          priceId,
          subscriptionIdOrExpanded: stripeSubId,
          metadata: meta,
        }),
        stripe: {
          subscriptions: {
            retrieve: jest.fn(async () =>
              makeStripeSubscription({
                id: stripeSubId,
                start_date_seconds: 1_735_689_600,
                metadata: meta,
                status: 'canceled',
                ended_at_seconds: endedAtSeconds,
              })
            ),
          },
        } as unknown as Stripe,
      })
    ).resolves.toBeUndefined();
    const handlerFinishedAtMs = Date.now();

    const subRow = await db.query.kilo_pass_subscriptions.findFirst({
      where: eq(kilo_pass_subscriptions.id, existing.id),
    });
    expect(subRow?.status).toBe('canceled');
    expect(new Date(subRow!.ended_at!).toISOString()).toBe(
      new Date(endedAtSeconds * 1000).toISOString()
    );
    const pauseEvents = await db
      .select({ resumedAt: kilo_pass_pause_events.resumed_at })
      .from(kilo_pass_pause_events)
      .where(eq(kilo_pass_pause_events.kilo_pass_subscription_id, existing.id));
    expect(pauseEvents).toHaveLength(1);
    const resumedAtMs = new Date(pauseEvents[0]!.resumedAt!).getTime();
    expect(resumedAtMs).toBeGreaterThanOrEqual(new Date(pausedAt).getTime());
    expect(resumedAtMs).toBeGreaterThanOrEqual(handlerStartedAtMs);
    expect(resumedAtMs).toBeLessThanOrEqual(handlerFinishedAtMs);
    const issuances = await db
      .select({ id: kilo_pass_issuances.id })
      .from(kilo_pass_issuances)
      .where(eq(kilo_pass_issuances.kilo_pass_subscription_id, existing.id));
    expect(issuances).toHaveLength(1);
  });

  describe('streak across pauses', () => {
    async function insertPauseEvent(params: {
      kiloPassSubscriptionId: string;
      pausedAt: string;
      resumesAt: string | null;
      resumedAt: string | null;
    }): Promise<void> {
      await db.insert(kilo_pass_pause_events).values({
        kilo_pass_subscription_id: params.kiloPassSubscriptionId,
        paused_at: params.pausedAt,
        resumes_at: params.resumesAt,
        resumed_at: params.resumedAt,
      });
    }

    async function getKiloPassSubscriptionId(stripeSubId: string): Promise<string> {
      const rows = await db
        .select({ id: kilo_pass_subscriptions.id })
        .from(kilo_pass_subscriptions)
        .where(eq(kilo_pass_subscriptions.stripe_subscription_id, stripeSubId));
      const id = rows[0]?.id;
      if (!id) throw new Error(`No kilo_pass_subscriptions row for ${stripeSubId}`);
      return id;
    }

    async function seedMonths(params: {
      stripeSubId: string;
      kiloUserId: string;
      months: string[];
      priceId: string;
      subscription: ReturnType<typeof makeStripeSubscription>;
    }): Promise<void> {
      const { handleKiloPassInvoicePaid } =
        await import('@/lib/kilo-pass/stripe-handlers-invoice-paid');
      const retrieve = jest.fn(async () => params.subscription);
      const stripe = { subscriptions: { retrieve } };

      for (const month of params.months) {
        const periodStartSeconds = new Date(`${month}T00:00:00Z`).getTime() / 1000;
        const invoice = makeStripeInvoice({
          id: `inv_seed_${month}_${Math.random()}`,
          amount_paid_cents: 1900,
          period_start_seconds: periodStartSeconds,
          created_seconds: periodStartSeconds,
          priceId: params.priceId,
          subscriptionIdOrExpanded: params.stripeSubId,
          metadata: params.subscription.metadata,
        });
        await handleKiloPassInvoicePaid({
          eventId: `evt_seed_${month}_${Math.random()}`,
          invoice,
          stripe: stripe as unknown as Stripe,
        });
      }
    }

    test('single pause preserves streak', async () => {
      const { handleKiloPassInvoicePaid } =
        await import('@/lib/kilo-pass/stripe-handlers-invoice-paid');

      const user = await insertTestUser({ total_microdollars_acquired: 0, microdollars_used: 0 });
      const stripeSubId = `sub_pause_1_${Math.random()}`;

      const meta = kiloPassMetadata({
        kiloUserId: user.id,
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
      });
      const subscription = makeStripeSubscription({
        id: stripeSubId,
        start_date_seconds: new Date('2026-01-01T00:00:00Z').getTime() / 1000,
        metadata: meta,
      });

      const priceId = await getKiloPassPriceId({
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
      });

      // Seed months 1-3 (Jan, Feb, Mar)
      await seedMonths({
        stripeSubId,
        kiloUserId: user.id,
        months: ['2026-01-01', '2026-02-01', '2026-03-01'],
        priceId,
        subscription,
      });

      // Get the subscription ID
      const kiloPassSubscriptionId = await getKiloPassSubscriptionId(stripeSubId);

      // Pause covering months 4-5 (paused Apr 1, resumed Jun 1)
      await insertPauseEvent({
        kiloPassSubscriptionId,
        pausedAt: '2026-04-01T00:00:00.000Z',
        resumesAt: '2026-06-01T00:00:00.000Z',
        resumedAt: '2026-06-01T00:00:00.000Z',
      });

      // Call handler for month 6
      const retrieve = jest.fn(async () => subscription);
      const stripe = { subscriptions: { retrieve } };
      const month6Start = new Date('2026-06-01T00:00:00Z').getTime() / 1000;
      const invoice6 = makeStripeInvoice({
        id: `inv_month6_${Math.random()}`,
        amount_paid_cents: 1900,
        period_start_seconds: month6Start,
        created_seconds: month6Start,
        priceId,
        subscriptionIdOrExpanded: stripeSubId,
        metadata: meta,
      });

      await handleKiloPassInvoicePaid({
        eventId: `evt_month6_${Math.random()}`,
        invoice: invoice6,
        stripe: stripe as unknown as Stripe,
      });

      const subRow = await db.query.kilo_pass_subscriptions.findFirst({
        where: eq(kilo_pass_subscriptions.stripe_subscription_id, stripeSubId),
      });
      // months 1, 2, 3 (issuances) + month 6 (current) = 4
      // months 4, 5 are paused (skipped in walk)
      expect(subRow?.current_streak_months).toBe(4);
    });

    test('multiple pause/resume cycles preserve streak', async () => {
      const { handleKiloPassInvoicePaid } =
        await import('@/lib/kilo-pass/stripe-handlers-invoice-paid');

      const user = await insertTestUser({ total_microdollars_acquired: 0, microdollars_used: 0 });
      const stripeSubId = `sub_pause_2_${Math.random()}`;

      const meta = kiloPassMetadata({
        kiloUserId: user.id,
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
      });
      const subscription = makeStripeSubscription({
        id: stripeSubId,
        start_date_seconds: new Date('2026-01-01T00:00:00Z').getTime() / 1000,
        metadata: meta,
      });

      const priceId = await getKiloPassPriceId({
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
      });

      // Seed 5 months of issuances (Jan-May)
      await seedMonths({
        stripeSubId,
        kiloUserId: user.id,
        months: ['2026-01-01', '2026-02-01', '2026-03-01', '2026-04-01', '2026-05-01'],
        priceId,
        subscription,
      });

      const kiloPassSubscriptionId = await getKiloPassSubscriptionId(stripeSubId);

      // Pause event 1: month 6 (Jun), resumed mid-Jul
      await insertPauseEvent({
        kiloPassSubscriptionId,
        pausedAt: '2026-06-01T00:00:00.000Z',
        resumesAt: '2026-07-15T00:00:00.000Z',
        resumedAt: '2026-07-15T00:00:00.000Z',
      });

      // Pause event 2: month 7 pause (Jul), resumed month 9 (Sep)
      await insertPauseEvent({
        kiloPassSubscriptionId,
        pausedAt: '2026-07-15T00:00:00.000Z',
        resumesAt: '2026-09-01T00:00:00.000Z',
        resumedAt: '2026-09-01T00:00:00.000Z',
      });

      // Call handler for month 9 (Sep)
      const retrieve = jest.fn(async () => subscription);
      const stripe = { subscriptions: { retrieve } };
      const month9Start = new Date('2026-09-01T00:00:00Z').getTime() / 1000;
      const invoice9 = makeStripeInvoice({
        id: `inv_month9_${Math.random()}`,
        amount_paid_cents: 1900,
        period_start_seconds: month9Start,
        created_seconds: month9Start,
        priceId,
        subscriptionIdOrExpanded: stripeSubId,
        metadata: meta,
      });

      await handleKiloPassInvoicePaid({
        eventId: `evt_month9_${Math.random()}`,
        invoice: invoice9,
        stripe: stripe as unknown as Stripe,
      });

      const subRow = await db.query.kilo_pass_subscriptions.findFirst({
        where: eq(kilo_pass_subscriptions.stripe_subscription_id, stripeSubId),
      });
      // months 1-5 (issuances) + month 9 (current) = 6; months 6, 7, 8 paused (skipped)
      expect(subRow?.current_streak_months).toBe(6);
    });

    test('no pause — gap breaks streak (regression)', async () => {
      const { handleKiloPassInvoicePaid } =
        await import('@/lib/kilo-pass/stripe-handlers-invoice-paid');

      const user = await insertTestUser({ total_microdollars_acquired: 0, microdollars_used: 0 });
      const stripeSubId = `sub_gap_break_${Math.random()}`;

      const meta = kiloPassMetadata({
        kiloUserId: user.id,
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
      });
      const subscription = makeStripeSubscription({
        id: stripeSubId,
        start_date_seconds: new Date('2026-01-01T00:00:00Z').getTime() / 1000,
        metadata: meta,
      });

      const priceId = await getKiloPassPriceId({
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
      });

      // Seed months 1-3 (Jan, Feb, Mar) — no pause, no month 4
      await seedMonths({
        stripeSubId,
        kiloUserId: user.id,
        months: ['2026-01-01', '2026-02-01', '2026-03-01'],
        priceId,
        subscription,
      });

      // Call handler for month 5 (May) — gap at month 4 with no pause event
      const retrieve = jest.fn(async () => subscription);
      const stripe = { subscriptions: { retrieve } };
      const month5Start = new Date('2026-05-01T00:00:00Z').getTime() / 1000;
      const invoice5 = makeStripeInvoice({
        id: `inv_gap_break_${Math.random()}`,
        amount_paid_cents: 1900,
        period_start_seconds: month5Start,
        created_seconds: month5Start,
        priceId,
        subscriptionIdOrExpanded: stripeSubId,
        metadata: meta,
      });

      await handleKiloPassInvoicePaid({
        eventId: `evt_gap_break_${Math.random()}`,
        invoice: invoice5,
        stripe: stripe as unknown as Stripe,
      });

      const subRow = await db.query.kilo_pass_subscriptions.findFirst({
        where: eq(kilo_pass_subscriptions.stripe_subscription_id, stripeSubId),
      });
      // month 4 has no issuance and no pause → streak resets to 1
      expect(subRow?.current_streak_months).toBe(1);
    });

    test('no pause — existing behavior unchanged (regression)', async () => {
      const { handleKiloPassInvoicePaid } =
        await import('@/lib/kilo-pass/stripe-handlers-invoice-paid');

      const user = await insertTestUser({ total_microdollars_acquired: 0, microdollars_used: 0 });
      const stripeSubId = `sub_no_gap_${Math.random()}`;

      const meta = kiloPassMetadata({
        kiloUserId: user.id,
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
      });
      const subscription = makeStripeSubscription({
        id: stripeSubId,
        start_date_seconds: new Date('2026-01-01T00:00:00Z').getTime() / 1000,
        metadata: meta,
      });

      const priceId = await getKiloPassPriceId({
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
      });

      // Seed months 1-3 (Jan, Feb, Mar) consecutively
      await seedMonths({
        stripeSubId,
        kiloUserId: user.id,
        months: ['2026-01-01', '2026-02-01', '2026-03-01'],
        priceId,
        subscription,
      });

      // Call handler for month 4 (Apr) — no gap, no pause
      const retrieve = jest.fn(async () => subscription);
      const stripe = { subscriptions: { retrieve } };
      const month4Start = new Date('2026-04-01T00:00:00Z').getTime() / 1000;
      const invoice4 = makeStripeInvoice({
        id: `inv_no_gap_${Math.random()}`,
        amount_paid_cents: 1900,
        period_start_seconds: month4Start,
        created_seconds: month4Start,
        priceId,
        subscriptionIdOrExpanded: stripeSubId,
        metadata: meta,
      });

      await handleKiloPassInvoicePaid({
        eventId: `evt_no_gap_${Math.random()}`,
        invoice: invoice4,
        stripe: stripe as unknown as Stripe,
      });

      const subRow = await db.query.kilo_pass_subscriptions.findFirst({
        where: eq(kilo_pass_subscriptions.stripe_subscription_id, stripeSubId),
      });
      // months 1, 2, 3, 4 = streak of 4
      expect(subRow?.current_streak_months).toBe(4);
    });
  });

  describe('yearly scheduled upgrade cron race prevention and 12-month cap anchor', () => {
    test('hourly cron defers during Stripe draft window, invoice.paid grants remaining + one_year Month 1, and all 12 Pro months issue before capping at 12', async () => {
      const { handleKiloPassInvoicePaid } =
        await import('@/lib/kilo-pass/stripe-handlers-invoice-paid');

      const user = await insertTestUser({ total_microdollars_acquired: 0, microdollars_used: 0 });
      const stripeSubId = `sub_yearly_race_${crypto.randomUUID()}`;
      const stripeScheduleId = `sched_yearly_race_${crypto.randomUUID()}`;
      const scheduledChangeId = randomUUID();
      const priorYearlyInvoiceId = `in_prior_starter_${crypto.randomUUID()}`;

      const priorPeriodStartSeconds = Math.floor(Date.parse('2026-10-10T08:50:43.000Z') / 1000);
      const priorPeriodEndSeconds = Math.floor(Date.parse('2027-10-10T08:50:43.000Z') / 1000);
      const effectiveAtIso = '2026-12-10T08:50:43.000Z';
      const upgradePaidSeconds = Math.floor(Date.parse('2026-12-10T09:51:00.000Z') / 1000);

      // Seed active yearly subscription already switched by Stripe's customer.subscription.updated
      // at 08:51Z while the $588 Pro Annual invoice is still sitting in Stripe's ~1h draft window.
      const [sub] = await db
        .insert(kilo_pass_subscriptions)
        .values({
          kilo_user_id: user.id,
          provider_subscription_id: stripeSubId,
          stripe_subscription_id: stripeSubId,
          tier: KiloPassTier.Tier49,
          cadence: KiloPassCadence.Yearly,
          status: 'active',
          cancel_at_period_end: false,
          started_at: '2026-10-10T08:50:43.000Z',
          ended_at: null,
          current_streak_months: 0,
          next_yearly_issue_at: effectiveAtIso,
        })
        .returning({ id: kilo_pass_subscriptions.id });
      if (!sub) throw new Error('Failed to insert subscription');

      // Prior pre-Oct-27 Starter Annual Month 1 (legacy policy) + Month 2 (cron).
      const [priorCredit] = await db
        .insert(credit_transactions)
        .values({
          kilo_user_id: user.id,
          amount_microdollars: 19_000_000,
          is_free: false,
          credit_source: 'pass',
          paid_credit_policy: 'legacy',
          stripe_payment_id: priorYearlyInvoiceId,
          description: 'Kilo Pass base credits (tier_19, yearly)',
        })
        .returning({ id: credit_transactions.id });
      const [octIssuance] = await db
        .insert(kilo_pass_issuances)
        .values({
          kilo_pass_subscription_id: sub.id,
          issue_month: '2026-10-01',
          source: KiloPassIssuanceSource.StripeInvoice,
          stripe_invoice_id: priorYearlyInvoiceId,
        })
        .returning({ id: kilo_pass_issuances.id });
      await db.insert(kilo_pass_issuance_items).values({
        kilo_pass_issuance_id: octIssuance!.id,
        kind: KiloPassIssuanceItemKind.Base,
        credit_transaction_id: priorCredit!.id,
        amount_usd: 19,
      });
      await db.insert(kilo_pass_issuances).values({
        kilo_pass_subscription_id: sub.id,
        issue_month: '2026-11-01',
        source: KiloPassIssuanceSource.Cron,
        stripe_invoice_id: null,
      });

      await db.insert(kilo_pass_scheduled_changes).values({
        id: scheduledChangeId,
        kilo_user_id: user.id,
        stripe_subscription_id: stripeSubId,
        from_tier: KiloPassTier.Tier19,
        from_cadence: KiloPassCadence.Yearly,
        to_tier: KiloPassTier.Tier49,
        to_cadence: KiloPassCadence.Yearly,
        stripe_schedule_id: stripeScheduleId,
        effective_at: effectiveAtIso,
        status: KiloPassScheduledChangeStatus.Active,
        deleted_at: null,
      });

      // Step 1: Hourly cron ticks at 09:00Z during Stripe's draft-invoice window — MUST defer.
      await runKiloPassYearlyMonthlyBaseCron(db, { now: new Date('2026-12-10T09:00:00.000Z') });

      const decIssuanceDuringDraft = await db.query.kilo_pass_issuances.findFirst({
        where: and(
          eq(kilo_pass_issuances.kilo_pass_subscription_id, sub.id),
          eq(kilo_pass_issuances.issue_month, '2026-12-01')
        ),
      });
      expect(decIssuanceDuringDraft).toBeUndefined();

      // Step 2: Stripe finalizes & pays the $588 Pro Annual invoice at 09:51Z.
      const meta = kiloPassMetadata({
        kiloUserId: user.id,
        tier: KiloPassTier.Tier49,
        cadence: KiloPassCadence.Yearly,
        kiloPassScheduledChangeId: scheduledChangeId,
      });
      const subscription = makeStripeSubscription({
        id: stripeSubId,
        start_date_seconds: priorPeriodStartSeconds,
        metadata: meta,
      });
      const retrieve = jest.fn(async () => subscription);
      const release = jest.fn(async (_scheduleId: string) => ({}));
      const starterYearlyPriceId = await getKiloPassPriceId({
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Yearly,
      });
      const list = jest.fn(async () => ({
        data: [
          {
            id: priorYearlyInvoiceId,
            lines: {
              has_more: false,
              data: [
                {
                  metadata: {},
                  pricing: { price_details: { price: starterYearlyPriceId } },
                  parent: {
                    type: 'subscription_item_details',
                    subscription_item_details: { proration: false },
                  },
                  period: {
                    start: priorPeriodStartSeconds,
                    end: priorPeriodEndSeconds,
                  },
                },
              ],
            },
          },
        ],
      }));
      const stripe = {
        subscriptions: { retrieve },
        subscriptionSchedules: { release },
        invoices: { list },
      };

      const proYearlyPriceId = await getKiloPassPriceId({
        tier: KiloPassTier.Tier49,
        cadence: KiloPassCadence.Yearly,
      });
      const upgradeInvoiceId = `in_pro_upgrade_${crypto.randomUUID()}`;
      const upgradeInvoice = makeStripeInvoice({
        id: upgradeInvoiceId,
        amount_paid_cents: 58_800,
        period_start_seconds: upgradePaidSeconds,
        created_seconds: upgradePaidSeconds,
        paid_seconds: upgradePaidSeconds,
        priceId: proYearlyPriceId,
        subscriptionIdOrExpanded: stripeSubId,
        metadata: meta,
      });

      await handleKiloPassInvoicePaid({
        eventId: `evt_pro_upgrade_${crypto.randomUUID()}`,
        invoice: upgradeInvoice,
        stripe: stripe as unknown as Stripe,
      });

      // Remaining Starter credits: 10 months × $19 = $190, preserving pre-Oct-27 legacy terms.
      const remainingTx = await db.query.credit_transactions.findFirst({
        where: eq(
          credit_transactions.stripe_payment_id,
          `kilo-pass-yearly-remaining:${scheduledChangeId}`
        ),
      });
      expect(remainingTx?.amount_microdollars).toBe(190_000_000);
      expect(remainingTx?.paid_credit_policy).toBe('legacy');

      // Upgrade month issuance header is anchored to StripeInvoice and Month 1 Pro is one_year.
      const decIssuance = await db.query.kilo_pass_issuances.findFirst({
        where: and(
          eq(kilo_pass_issuances.kilo_pass_subscription_id, sub.id),
          eq(kilo_pass_issuances.issue_month, '2026-12-01')
        ),
      });
      expect(decIssuance?.source).toBe(KiloPassIssuanceSource.StripeInvoice);
      expect(decIssuance?.stripe_invoice_id).toBe(upgradeInvoiceId);

      const month1ProTx = await db.query.credit_transactions.findFirst({
        where: eq(credit_transactions.stripe_payment_id, upgradeInvoiceId),
      });
      expect(month1ProTx?.amount_microdollars).toBe(49_000_000);
      expect(month1ProTx?.paid_credit_policy).toBe('one_year');
      expect(new Date(month1ProTx!.expiry_date!).toISOString()).toBe('2027-12-10T09:51:00.000Z');

      // Step 3: Run monthly cron through the entire next 12 months (Months 2–12 + Month 13 cap).
      await runKiloPassYearlyMonthlyBaseCron(db, { now: new Date('2027-12-10T10:00:00.000Z') });

      const proYearIssuances = await db
        .select({
          issueMonth: kilo_pass_issuances.issue_month,
          source: kilo_pass_issuances.source,
        })
        .from(kilo_pass_issuances)
        .where(
          and(
            eq(kilo_pass_issuances.kilo_pass_subscription_id, sub.id),
            sql`${kilo_pass_issuances.issue_month} >= '2026-12-01'`
          )
        );
      // Exactly 12 Pro months issued (Dec 2026 through Nov 2027); Dec 2027 (Month 13) capped!
      expect(proYearIssuances).toHaveLength(12);
      expect(proYearIssuances.map(r => r.issueMonth).sort()).toEqual([
        '2026-12-01',
        '2027-01-01',
        '2027-02-01',
        '2027-03-01',
        '2027-04-01',
        '2027-05-01',
        '2027-06-01',
        '2027-07-01',
        '2027-08-01',
        '2027-09-01',
        '2027-10-01',
        '2027-11-01',
      ]);

      const proBaseTxs = await db
        .select({
          amount: credit_transactions.amount_microdollars,
          policy: credit_transactions.paid_credit_policy,
        })
        .from(credit_transactions)
        .where(
          and(
            eq(credit_transactions.kilo_user_id, user.id),
            eq(credit_transactions.amount_microdollars, 49_000_000)
          )
        );
      expect(proBaseTxs).toHaveLength(12);
      expect(proBaseTxs.every(tx => tx.policy === 'one_year')).toBe(true);
    });

    test('failed yearly upgrade payment (draft -> past_due -> canceled) grants zero unpaid credits', async () => {
      const user = await insertTestUser({ total_microdollars_acquired: 0, microdollars_used: 0 });
      const stripeSubId = `sub_failed_upgrade_${crypto.randomUUID()}`;
      const effectiveAtIso = '2026-11-09T19:44:45.000Z';

      const [sub] = await db
        .insert(kilo_pass_subscriptions)
        .values({
          kilo_user_id: user.id,
          provider_subscription_id: stripeSubId,
          stripe_subscription_id: stripeSubId,
          tier: KiloPassTier.Tier49,
          cadence: KiloPassCadence.Yearly,
          status: 'active',
          started_at: '2026-10-09T19:44:45.000Z',
          ended_at: null,
          current_streak_months: 0,
          next_yearly_issue_at: effectiveAtIso,
        })
        .returning({ id: kilo_pass_subscriptions.id });

      await db.insert(kilo_pass_issuances).values({
        kilo_pass_subscription_id: sub!.id,
        issue_month: '2026-10-01',
        source: KiloPassIssuanceSource.StripeInvoice,
        stripe_invoice_id: `in_oct_${crypto.randomUUID()}`,
      });

      await db.insert(kilo_pass_scheduled_changes).values({
        kilo_user_id: user.id,
        stripe_subscription_id: stripeSubId,
        from_tier: KiloPassTier.Tier19,
        from_cadence: KiloPassCadence.Yearly,
        to_tier: KiloPassTier.Tier49,
        to_cadence: KiloPassCadence.Yearly,
        stripe_schedule_id: `sched_failed_${crypto.randomUUID()}`,
        effective_at: effectiveAtIso,
        status: KiloPassScheduledChangeStatus.Active,
        deleted_at: null,
      });

      // Draft window cron run: must NOT grant unpaid $49 credits.
      await runKiloPassYearlyMonthlyBaseCron(db, { now: new Date('2026-11-09T20:00:00.000Z') });

      // Payment fails → past_due → canceled.
      await db
        .update(kilo_pass_subscriptions)
        .set({ status: 'past_due' })
        .where(eq(kilo_pass_subscriptions.id, sub!.id));
      await runKiloPassYearlyMonthlyBaseCron(db, { now: new Date('2026-11-09T21:00:00.000Z') });

      await db
        .update(kilo_pass_subscriptions)
        .set({ status: 'canceled', ended_at: '2026-11-12T19:51:01.000Z' })
        .where(eq(kilo_pass_subscriptions.id, sub!.id));
      await runKiloPassYearlyMonthlyBaseCron(db, { now: new Date('2026-11-12T20:00:00.000Z') });

      const unpaidCredits = await db
        .select({ id: credit_transactions.id })
        .from(credit_transactions)
        .where(eq(credit_transactions.kilo_user_id, user.id));
      expect(unpaidCredits).toHaveLength(0);
    });

    test('invoice.paid promotes a pre-existing cron issuance header so the 12-month cap resets to the upgrade month', async () => {
      const { handleKiloPassInvoicePaid } =
        await import('@/lib/kilo-pass/stripe-handlers-invoice-paid');

      const user = await insertTestUser({ total_microdollars_acquired: 0, microdollars_used: 0 });
      const stripeSubId = `sub_promote_e2e_${crypto.randomUUID()}`;
      const stripeScheduleId = `sched_promote_e2e_${crypto.randomUUID()}`;
      const scheduledChangeId = randomUUID();
      const priorYearlyInvoiceId = `in_mar_${crypto.randomUUID()}`;
      const priorStartSeconds = Math.floor(Date.parse('2026-03-17T08:50:28.000Z') / 1000);
      const priorEndSeconds = Math.floor(Date.parse('2027-03-17T08:50:28.000Z') / 1000);
      const upgradePaidSeconds = Math.floor(Date.parse('2026-11-17T09:51:26.000Z') / 1000);

      const [sub] = await db
        .insert(kilo_pass_subscriptions)
        .values({
          kilo_user_id: user.id,
          provider_subscription_id: stripeSubId,
          stripe_subscription_id: stripeSubId,
          tier: KiloPassTier.Tier49,
          cadence: KiloPassCadence.Yearly,
          status: 'active',
          started_at: '2026-03-17T08:50:28.000Z',
          ended_at: null,
          current_streak_months: 0,
          next_yearly_issue_at: '2026-12-17T08:50:28.000Z',
        })
        .returning({ id: kilo_pass_subscriptions.id });

      // Seed 8 prior months + a pre-existing raced cron header for the Nov upgrade month.
      await db.insert(kilo_pass_issuances).values([
        {
          kilo_pass_subscription_id: sub!.id,
          issue_month: '2026-03-01',
          source: KiloPassIssuanceSource.StripeInvoice,
          stripe_invoice_id: priorYearlyInvoiceId,
        },
        ...['04', '05', '06', '07', '08', '09', '10', '11'].map(m => ({
          kilo_pass_subscription_id: sub!.id,
          issue_month: `2026-${m}-01`,
          source: KiloPassIssuanceSource.Cron,
          stripe_invoice_id: null,
        })),
      ]);

      await db.insert(kilo_pass_scheduled_changes).values({
        id: scheduledChangeId,
        kilo_user_id: user.id,
        stripe_subscription_id: stripeSubId,
        from_tier: KiloPassTier.Tier19,
        from_cadence: KiloPassCadence.Yearly,
        to_tier: KiloPassTier.Tier49,
        to_cadence: KiloPassCadence.Yearly,
        stripe_schedule_id: stripeScheduleId,
        effective_at: '2026-11-17T08:50:28.000Z',
        status: KiloPassScheduledChangeStatus.Active,
        deleted_at: null,
      });

      const meta = kiloPassMetadata({
        kiloUserId: user.id,
        tier: KiloPassTier.Tier49,
        cadence: KiloPassCadence.Yearly,
        kiloPassScheduledChangeId: scheduledChangeId,
      });
      const subscription = makeStripeSubscription({
        id: stripeSubId,
        start_date_seconds: priorStartSeconds,
        metadata: meta,
      });
      const starterYearlyPriceId = await getKiloPassPriceId({
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Yearly,
      });
      const stripe = {
        subscriptions: { retrieve: jest.fn(async () => subscription) },
        subscriptionSchedules: { release: jest.fn(async () => ({})) },
        invoices: {
          list: jest.fn(async () => ({
            data: [
              {
                id: priorYearlyInvoiceId,
                lines: {
                  has_more: false,
                  data: [
                    {
                      metadata: {},
                      pricing: { price_details: { price: starterYearlyPriceId } },
                      parent: {
                        type: 'subscription_item_details',
                        subscription_item_details: { proration: false },
                      },
                      period: { start: priorStartSeconds, end: priorEndSeconds },
                    },
                  ],
                },
              },
            ],
          })),
        },
      };

      const proYearlyPriceId = await getKiloPassPriceId({
        tier: KiloPassTier.Tier49,
        cadence: KiloPassCadence.Yearly,
      });
      const upgradeInvoiceId = `in_nov_promote_${crypto.randomUUID()}`;
      const upgradeInvoice = makeStripeInvoice({
        id: upgradeInvoiceId,
        amount_paid_cents: 58_800,
        period_start_seconds: upgradePaidSeconds,
        created_seconds: upgradePaidSeconds,
        paid_seconds: upgradePaidSeconds,
        priceId: proYearlyPriceId,
        subscriptionIdOrExpanded: stripeSubId,
        metadata: meta,
      });

      await handleKiloPassInvoicePaid({
        eventId: `evt_nov_promote_${crypto.randomUUID()}`,
        invoice: upgradeInvoice,
        stripe: stripe as unknown as Stripe,
      });

      // Remaining Starter credits: 8 months elapsed, 4 remaining × $19 = $76.
      const remainingTx = await db.query.credit_transactions.findFirst({
        where: eq(
          credit_transactions.stripe_payment_id,
          `kilo-pass-yearly-remaining:${scheduledChangeId}`
        ),
      });
      expect(remainingTx?.amount_microdollars).toBe(76_000_000);

      const novIssuance = await db.query.kilo_pass_issuances.findFirst({
        where: and(
          eq(kilo_pass_issuances.kilo_pass_subscription_id, sub!.id),
          eq(kilo_pass_issuances.issue_month, '2026-11-01')
        ),
      });
      expect(novIssuance?.source).toBe(KiloPassIssuanceSource.StripeInvoice);
      expect(novIssuance?.stripe_invoice_id).toBe(upgradeInvoiceId);

      // Run cron through Oct 2027 (Months 2–12 of the upgraded year) — must NOT stop in March 2027!
      await runKiloPassYearlyMonthlyBaseCron(db, { now: new Date('2027-10-17T11:00:00.000Z') });

      const newYearIssuances = await db
        .select({ issueMonth: kilo_pass_issuances.issue_month })
        .from(kilo_pass_issuances)
        .where(
          and(
            eq(kilo_pass_issuances.kilo_pass_subscription_id, sub!.id),
            sql`${kilo_pass_issuances.issue_month} >= '2026-11-01'`
          )
        );
      expect(newYearIssuances).toHaveLength(12);
    });

    test('voided scheduled-change invoice (e.g. paused subscription) releases the change and resumes prepaid from_tier issuance under old 12-month cap', async () => {
      const { handleKiloPassVoidedScheduledChangeInvoice } =
        await import('@/lib/kilo-pass/stripe-handlers-invoice-paid');

      const user = await insertTestUser({ total_microdollars_acquired: 0, microdollars_used: 0 });
      const stripeSubId = `sub_voided_upgrade_${crypto.randomUUID()}`;
      const stripeScheduleId = `sched_voided_upgrade_${crypto.randomUUID()}`;
      const scheduledChangeId = randomUUID();
      const effectiveAtIso = '2026-12-10T08:50:43.000Z';

      const [sub] = await db
        .insert(kilo_pass_subscriptions)
        .values({
          kilo_user_id: user.id,
          provider_subscription_id: stripeSubId,
          stripe_subscription_id: stripeSubId,
          // Stripe flipped phase to Tier49 while paused (`pause_collection.behavior = 'void'`).
          tier: KiloPassTier.Tier49,
          cadence: KiloPassCadence.Yearly,
          status: 'paused',
          started_at: '2026-10-10T08:50:43.000Z',
          ended_at: null,
          current_streak_months: 0,
          next_yearly_issue_at: effectiveAtIso,
        })
        .returning({ id: kilo_pass_subscriptions.id });

      await db.insert(kilo_pass_issuances).values([
        {
          kilo_pass_subscription_id: sub!.id,
          issue_month: '2026-10-01',
          source: KiloPassIssuanceSource.StripeInvoice,
          stripe_invoice_id: `in_oct_paused_${crypto.randomUUID()}`,
        },
        {
          kilo_pass_subscription_id: sub!.id,
          issue_month: '2026-11-01',
          source: KiloPassIssuanceSource.Cron,
          stripe_invoice_id: null,
        },
      ]);

      await db.insert(kilo_pass_scheduled_changes).values({
        id: scheduledChangeId,
        kilo_user_id: user.id,
        stripe_subscription_id: stripeSubId,
        from_tier: KiloPassTier.Tier19,
        from_cadence: KiloPassCadence.Yearly,
        to_tier: KiloPassTier.Tier49,
        to_cadence: KiloPassCadence.Yearly,
        stripe_schedule_id: stripeScheduleId,
        effective_at: effectiveAtIso,
        status: KiloPassScheduledChangeStatus.Active,
        deleted_at: null,
      });

      const release = jest.fn(async (_scheduleId: string) => ({}));
      const stripe = {
        subscriptionSchedules: { release },
        invoices: { list: jest.fn(async () => ({ data: [], has_more: false })) },
      };
      const meta = kiloPassMetadata({
        kiloUserId: user.id,
        tier: KiloPassTier.Tier49,
        cadence: KiloPassCadence.Yearly,
        kiloPassScheduledChangeId: scheduledChangeId,
      });
      const proYearlyPriceId = await getKiloPassPriceId({
        tier: KiloPassTier.Tier49,
        cadence: KiloPassCadence.Yearly,
      });
      const voidedInvoice = makeStripeInvoice({
        id: `in_voided_${crypto.randomUUID()}`,
        amount_paid_cents: 0,
        period_start_seconds: Math.floor(Date.parse(effectiveAtIso) / 1000),
        created_seconds: Math.floor(Date.parse(effectiveAtIso) / 1000),
        priceId: proYearlyPriceId,
        subscriptionIdOrExpanded: stripeSubId,
        metadata: meta,
      });

      const terminalResult = await handleKiloPassVoidedScheduledChangeInvoice({
        eventId: `evt_voided_${crypto.randomUUID()}`,
        invoice: voidedInvoice,
        stripe: stripe as unknown as Stripe,
      });
      expect(terminalResult).toEqual({ released: true });
      expect(release).toHaveBeenCalledWith(stripeScheduleId);

      // Cron now resumes issuing the remaining 10 prepaid Starter ($19) months — NOT stuck and NOT $49.
      await runKiloPassYearlyMonthlyBaseCron(db, { now: new Date('2027-10-10T10:00:00.000Z') });

      const credits = await db
        .select({ amount: credit_transactions.amount_microdollars })
        .from(credit_transactions)
        .where(eq(credit_transactions.kilo_user_id, user.id));
      expect(credits).toHaveLength(10);
      expect(credits.every(c => c.amount === 19_000_000)).toBe(true);
    });

    test('voided invoice event is a no-op when the scheduled change term already has a paid invoice issuance', async () => {
      const { handleKiloPassVoidedScheduledChangeInvoice } =
        await import('@/lib/kilo-pass/stripe-handlers-invoice-paid');

      const user = await insertTestUser({ total_microdollars_acquired: 0, microdollars_used: 0 });
      const stripeSubId = `sub_already_paid_${crypto.randomUUID()}`;
      const stripeScheduleId = `sched_already_paid_${crypto.randomUUID()}`;
      const scheduledChangeId = randomUUID();
      const effectiveAtIso = '2026-12-10T08:50:43.000Z';

      const [sub] = await db
        .insert(kilo_pass_subscriptions)
        .values({
          kilo_user_id: user.id,
          provider_subscription_id: stripeSubId,
          stripe_subscription_id: stripeSubId,
          tier: KiloPassTier.Tier49,
          cadence: KiloPassCadence.Yearly,
          status: 'active',
          started_at: '2026-10-10T08:50:43.000Z',
          ended_at: null,
          current_streak_months: 0,
          next_yearly_issue_at: '2027-01-10T08:50:43.000Z',
        })
        .returning({ id: kilo_pass_subscriptions.id });

      await db.insert(kilo_pass_issuances).values({
        kilo_pass_subscription_id: sub!.id,
        issue_month: '2026-12-01',
        source: KiloPassIssuanceSource.StripeInvoice,
        stripe_invoice_id: `in_already_paid_${crypto.randomUUID()}`,
      });

      await db.insert(kilo_pass_scheduled_changes).values({
        id: scheduledChangeId,
        kilo_user_id: user.id,
        stripe_subscription_id: stripeSubId,
        from_tier: KiloPassTier.Tier19,
        from_cadence: KiloPassCadence.Yearly,
        to_tier: KiloPassTier.Tier49,
        to_cadence: KiloPassCadence.Yearly,
        stripe_schedule_id: stripeScheduleId,
        effective_at: effectiveAtIso,
        status: KiloPassScheduledChangeStatus.Active,
        deleted_at: null,
      });

      const release = jest.fn(async (_scheduleId: string) => ({}));
      const meta = kiloPassMetadata({
        kiloUserId: user.id,
        tier: KiloPassTier.Tier49,
        cadence: KiloPassCadence.Yearly,
        kiloPassScheduledChangeId: scheduledChangeId,
      });
      const proYearlyPriceId = await getKiloPassPriceId({
        tier: KiloPassTier.Tier49,
        cadence: KiloPassCadence.Yearly,
      });
      const supersededVoidedInvoice = makeStripeInvoice({
        id: `in_superseded_void_${crypto.randomUUID()}`,
        amount_paid_cents: 0,
        period_start_seconds: Math.floor(Date.parse(effectiveAtIso) / 1000),
        created_seconds: Math.floor(Date.parse(effectiveAtIso) / 1000),
        priceId: proYearlyPriceId,
        subscriptionIdOrExpanded: stripeSubId,
        metadata: meta,
      });

      const result = await handleKiloPassVoidedScheduledChangeInvoice({
        eventId: `evt_superseded_${crypto.randomUUID()}`,
        invoice: supersededVoidedInvoice,
        stripe: {
          subscriptionSchedules: { release },
          invoices: { list: jest.fn(async () => ({ data: [], has_more: false })) },
        } as unknown as Stripe,
      });
      expect(result).toEqual({ released: false });
      expect(release).not.toHaveBeenCalled();
    });

    test('uncollectible upgrade invoice stays deferred until paid later, then grants full remaining credits + Month 1 Pro', async () => {
      const { handleKiloPassInvoicePaid } =
        await import('@/lib/kilo-pass/stripe-handlers-invoice-paid');

      const user = await insertTestUser({ total_microdollars_acquired: 0, microdollars_used: 0 });
      const stripeSubId = `sub_uncollectible_paid_${crypto.randomUUID()}`;
      const stripeScheduleId = `sched_uncollectible_paid_${crypto.randomUUID()}`;
      const scheduledChangeId = randomUUID();
      const priorYearlyInvoiceId = `in_prior_uncollect_${crypto.randomUUID()}`;
      const priorStartSeconds = Math.floor(Date.parse('2026-10-10T08:50:43.000Z') / 1000);
      const priorEndSeconds = Math.floor(Date.parse('2027-10-10T08:50:43.000Z') / 1000);
      const effectiveAtIso = '2026-12-10T08:50:43.000Z';
      const laterPaidSeconds = Math.floor(Date.parse('2026-12-15T12:00:00.000Z') / 1000);

      const [sub] = await db
        .insert(kilo_pass_subscriptions)
        .values({
          kilo_user_id: user.id,
          provider_subscription_id: stripeSubId,
          stripe_subscription_id: stripeSubId,
          tier: KiloPassTier.Tier49,
          cadence: KiloPassCadence.Yearly,
          status: 'active',
          started_at: '2026-10-10T08:50:43.000Z',
          ended_at: null,
          current_streak_months: 0,
          next_yearly_issue_at: effectiveAtIso,
        })
        .returning({ id: kilo_pass_subscriptions.id });

      await db.insert(kilo_pass_issuances).values([
        {
          kilo_pass_subscription_id: sub!.id,
          issue_month: '2026-10-01',
          source: KiloPassIssuanceSource.StripeInvoice,
          stripe_invoice_id: priorYearlyInvoiceId,
        },
        {
          kilo_pass_subscription_id: sub!.id,
          issue_month: '2026-11-01',
          source: KiloPassIssuanceSource.Cron,
          stripe_invoice_id: null,
        },
      ]);

      await db.insert(kilo_pass_scheduled_changes).values({
        id: scheduledChangeId,
        kilo_user_id: user.id,
        stripe_subscription_id: stripeSubId,
        from_tier: KiloPassTier.Tier19,
        from_cadence: KiloPassCadence.Yearly,
        to_tier: KiloPassTier.Tier49,
        to_cadence: KiloPassCadence.Yearly,
        stripe_schedule_id: stripeScheduleId,
        effective_at: effectiveAtIso,
        status: KiloPassScheduledChangeStatus.Active,
        deleted_at: null,
      });

      // Because invoice.marked_uncollectible does NOT release the scheduled change, cron keeps deferring.
      await runKiloPassYearlyMonthlyBaseCron(db, { now: new Date('2026-12-12T09:00:00.000Z') });
      const creditsBeforePayment = await db
        .select({ id: credit_transactions.id })
        .from(credit_transactions)
        .where(eq(credit_transactions.kilo_user_id, user.id));
      expect(creditsBeforePayment).toHaveLength(0);

      // Five days later, the customer pays the uncollectible invoice → full $190 remaining + $49 Month 1!
      const meta = kiloPassMetadata({
        kiloUserId: user.id,
        tier: KiloPassTier.Tier49,
        cadence: KiloPassCadence.Yearly,
        kiloPassScheduledChangeId: scheduledChangeId,
      });
      const subscription = makeStripeSubscription({
        id: stripeSubId,
        start_date_seconds: priorStartSeconds,
        metadata: meta,
      });
      const starterYearlyPriceId = await getKiloPassPriceId({
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Yearly,
      });
      const proYearlyPriceId = await getKiloPassPriceId({
        tier: KiloPassTier.Tier49,
        cadence: KiloPassCadence.Yearly,
      });
      const paidInvoiceId = `in_uncollect_paid_${crypto.randomUUID()}`;
      const paidInvoice = makeStripeInvoice({
        id: paidInvoiceId,
        amount_paid_cents: 58_800,
        period_start_seconds: Math.floor(Date.parse(effectiveAtIso) / 1000),
        created_seconds: Math.floor(Date.parse(effectiveAtIso) / 1000),
        paid_seconds: laterPaidSeconds,
        priceId: proYearlyPriceId,
        subscriptionIdOrExpanded: stripeSubId,
        metadata: meta,
      });

      await handleKiloPassInvoicePaid({
        eventId: `evt_uncollect_paid_${crypto.randomUUID()}`,
        invoice: paidInvoice,
        stripe: {
          subscriptions: { retrieve: jest.fn(async () => subscription) },
          subscriptionSchedules: { release: jest.fn(async () => ({})) },
          invoices: {
            list: jest.fn(async () => ({
              data: [
                {
                  id: priorYearlyInvoiceId,
                  lines: {
                    has_more: false,
                    data: [
                      {
                        metadata: {},
                        pricing: { price_details: { price: starterYearlyPriceId } },
                        parent: {
                          type: 'subscription_item_details',
                          subscription_item_details: { proration: false },
                        },
                        period: { start: priorStartSeconds, end: priorEndSeconds },
                      },
                    ],
                  },
                },
              ],
            })),
          },
        } as unknown as Stripe,
      });

      const remainingTx = await db.query.credit_transactions.findFirst({
        where: eq(
          credit_transactions.stripe_payment_id,
          `kilo-pass-yearly-remaining:${scheduledChangeId}`
        ),
      });
      expect(remainingTx?.amount_microdollars).toBe(190_000_000);

      const month1Tx = await db.query.credit_transactions.findFirst({
        where: eq(credit_transactions.stripe_payment_id, paidInvoiceId),
      });
      expect(month1Tx?.amount_microdollars).toBe(49_000_000);
    });

    test('cancelSubscription -> cron ($19 from_tier) -> later invoice.paid grants full remaining Starter credits + $30 Pro Month 1 top-up idempotently', async () => {
      const { handleKiloPassInvoicePaid } =
        await import('@/lib/kilo-pass/stripe-handlers-invoice-paid');

      const user = await insertTestUser({ total_microdollars_acquired: 0, microdollars_used: 0 });
      const stripeSubId = `sub_cancel_cron_paid_${crypto.randomUUID()}`;
      const stripeScheduleId = `sched_cancel_cron_paid_${crypto.randomUUID()}`;
      const scheduledChangeId = randomUUID();
      const priorYearlyInvoiceId = `in_prior_ccp_${crypto.randomUUID()}`;
      const priorStartSeconds = Math.floor(Date.parse('2026-10-10T08:50:43.000Z') / 1000);
      const priorEndSeconds = Math.floor(Date.parse('2027-10-10T08:50:43.000Z') / 1000);
      const effectiveAtIso = '2026-12-10T08:50:43.000Z';
      const paidSeconds = Math.floor(Date.parse('2026-12-10T09:51:00.000Z') / 1000);

      // Step 1: cancelSubscription fired at 08:55Z during the draft window — released
      // the scheduled change (`deleted_at >= effective_at`) and set cancel_at_period_end=true
      // while Stripe's subscription tier stayed at Tier49 (`active`).
      const [sub] = await db
        .insert(kilo_pass_subscriptions)
        .values({
          kilo_user_id: user.id,
          provider_subscription_id: stripeSubId,
          stripe_subscription_id: stripeSubId,
          tier: KiloPassTier.Tier49,
          cadence: KiloPassCadence.Yearly,
          status: 'active',
          cancel_at_period_end: true,
          started_at: '2026-10-10T08:50:43.000Z',
          ended_at: null,
          current_streak_months: 0,
          next_yearly_issue_at: effectiveAtIso,
        })
        .returning({ id: kilo_pass_subscriptions.id });

      await db.insert(kilo_pass_issuances).values([
        {
          kilo_pass_subscription_id: sub!.id,
          issue_month: '2026-10-01',
          source: KiloPassIssuanceSource.StripeInvoice,
          stripe_invoice_id: priorYearlyInvoiceId,
        },
        {
          kilo_pass_subscription_id: sub!.id,
          issue_month: '2026-11-01',
          source: KiloPassIssuanceSource.Cron,
          stripe_invoice_id: null,
        },
      ]);

      await db.insert(kilo_pass_scheduled_changes).values({
        id: scheduledChangeId,
        kilo_user_id: user.id,
        stripe_subscription_id: stripeSubId,
        from_tier: KiloPassTier.Tier19,
        from_cadence: KiloPassCadence.Yearly,
        to_tier: KiloPassTier.Tier49,
        to_cadence: KiloPassCadence.Yearly,
        stripe_schedule_id: stripeScheduleId,
        effective_at: effectiveAtIso,
        status: KiloPassScheduledChangeStatus.Released,
        deleted_at: '2026-12-10T08:55:00.000Z',
      });

      // Step 2: 09:00Z cron issues only prepaid `from_tier` ($19) for December — never $49.
      await runKiloPassYearlyMonthlyBaseCron(db, { now: new Date('2026-12-10T09:00:00.000Z') });
      const creditsAfterCron = await db
        .select({ amount: credit_transactions.amount_microdollars })
        .from(credit_transactions)
        .where(eq(credit_transactions.kilo_user_id, user.id));
      expect(creditsAfterCron).toEqual([{ amount: 19_000_000 }]);

      // Step 3: The $588 Pro invoice nevertheless settles later (e.g. open race or manual pay).
      const meta = kiloPassMetadata({
        kiloUserId: user.id,
        tier: KiloPassTier.Tier49,
        cadence: KiloPassCadence.Yearly,
        kiloPassScheduledChangeId: scheduledChangeId,
      });
      const subscription = makeStripeSubscription({
        id: stripeSubId,
        start_date_seconds: priorStartSeconds,
        metadata: meta,
      });
      const starterYearlyPriceId = await getKiloPassPriceId({
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Yearly,
      });
      const proYearlyPriceId = await getKiloPassPriceId({
        tier: KiloPassTier.Tier49,
        cadence: KiloPassCadence.Yearly,
      });
      const upgradeInvoiceId = `in_ccp_paid_${crypto.randomUUID()}`;
      const upgradeInvoice = makeStripeInvoice({
        id: upgradeInvoiceId,
        amount_paid_cents: 58_800,
        period_start_seconds: paidSeconds,
        created_seconds: paidSeconds,
        paid_seconds: paidSeconds,
        priceId: proYearlyPriceId,
        subscriptionIdOrExpanded: stripeSubId,
        metadata: meta,
      });
      const stripe = {
        subscriptions: { retrieve: jest.fn(async () => subscription) },
        subscriptionSchedules: { release: jest.fn(async (_scheduleId: string) => ({})) },
        invoices: {
          list: jest.fn(async () => ({
            data: [
              {
                id: priorYearlyInvoiceId,
                lines: {
                  has_more: false,
                  data: [
                    {
                      metadata: {},
                      pricing: { price_details: { price: starterYearlyPriceId } },
                      parent: {
                        type: 'subscription_item_details',
                        subscription_item_details: { proration: false },
                      },
                      period: { start: priorStartSeconds, end: priorEndSeconds },
                    },
                  ],
                },
              },
            ],
          })),
        },
      };

      await handleKiloPassInvoicePaid({
        eventId: `evt_ccp_paid_${crypto.randomUUID()}`,
        invoice: upgradeInvoice,
        stripe: stripe as unknown as Stripe,
      });
      // Replay must be strictly idempotent (zero duplicate remaining or top-up grants).
      await handleKiloPassInvoicePaid({
        eventId: `evt_ccp_paid_replay_${crypto.randomUUID()}`,
        invoice: upgradeInvoice,
        stripe: stripe as unknown as Stripe,
      });

      // Exact penny total for December: $19 (cron) + $190 (Starter remainder) + $30 (Pro M1 top-up) = $239.
      const creditsAfterPaid = await db
        .select({
          amount: credit_transactions.amount_microdollars,
          paymentId: credit_transactions.stripe_payment_id,
          policy: credit_transactions.paid_credit_policy,
        })
        .from(credit_transactions)
        .where(eq(credit_transactions.kilo_user_id, user.id));
      const totalMicrodollars = creditsAfterPaid.reduce((acc, r) => acc + r.amount, 0);
      expect(totalMicrodollars).toBe(239_000_000);
      expect(
        creditsAfterPaid.find(
          r => r.paymentId === `kilo-pass-yearly-remaining:${scheduledChangeId}`
        )?.amount
      ).toBe(190_000_000);
      const topUpTx = creditsAfterPaid.find(
        r => r.paymentId === `kilo-pass-base-upgrade-topup:${upgradeInvoiceId}:2026-12-01`
      );
      expect(topUpTx?.amount).toBe(30_000_000);
      expect(topUpTx?.policy).toBe('one_year');

      // Threshold must be extended from $19 to full $49 (NOT reset to $30).
      const userAfterPaid = await db.query.kilocode_users.findFirst({
        columns: { kilo_pass_threshold: true },
        where: eq(kilocode_users.id, user.id),
      });
      expect(userAfterPaid?.kilo_pass_threshold).toBe(49_000_000);

      // December header was promoted to stripe_invoice so all 11 remaining Pro months ($49 each)
      // issue with `one_year` terms (not inheriting the prior pre-cutoff Starter `legacy` policy).
      const decIssuance = await db.query.kilo_pass_issuances.findFirst({
        where: and(
          eq(kilo_pass_issuances.kilo_pass_subscription_id, sub!.id),
          eq(kilo_pass_issuances.issue_month, '2026-12-01')
        ),
      });
      expect(decIssuance?.source).toBe(KiloPassIssuanceSource.StripeInvoice);
      expect(decIssuance?.stripe_invoice_id).toBe(upgradeInvoiceId);

      await runKiloPassYearlyMonthlyBaseCron(db, { now: new Date('2027-12-10T10:00:00.000Z') });
      const newYearIssuances = await db
        .select({ issueMonth: kilo_pass_issuances.issue_month })
        .from(kilo_pass_issuances)
        .where(
          and(
            eq(kilo_pass_issuances.kilo_pass_subscription_id, sub!.id),
            sql`${kilo_pass_issuances.issue_month} >= '2026-12-01'`
          )
        );
      expect(newYearIssuances).toHaveLength(12);

      const laterProCronTxs = await db
        .select({
          amount: credit_transactions.amount_microdollars,
          policy: credit_transactions.paid_credit_policy,
        })
        .from(credit_transactions)
        .where(
          and(
            eq(credit_transactions.kilo_user_id, user.id),
            eq(credit_transactions.amount_microdollars, 49_000_000)
          )
        );
      expect(laterProCronTxs).toHaveLength(11);
      expect(laterProCronTxs.every(tx => tx.policy === 'one_year')).toBe(true);
    });

    test('voided upgrade + 10 Starter cron months -> renewal a year later with stale kiloPassScheduledChangeId does NOT double-grant remaining credits', async () => {
      const { handleKiloPassInvoicePaid, handleKiloPassVoidedScheduledChangeInvoice } =
        await import('@/lib/kilo-pass/stripe-handlers-invoice-paid');

      const user = await insertTestUser({ total_microdollars_acquired: 0, microdollars_used: 0 });
      const stripeSubId = `sub_voided_renewal_${crypto.randomUUID()}`;
      const stripeScheduleId = `sched_voided_renewal_${crypto.randomUUID()}`;
      const scheduledChangeId = randomUUID();
      const priorYearlyInvoiceId = `in_prior_oct_${crypto.randomUUID()}`;
      const priorStartSeconds = Math.floor(Date.parse('2026-10-10T08:50:43.000Z') / 1000);
      const priorEndSeconds = Math.floor(Date.parse('2027-10-10T08:50:43.000Z') / 1000);
      const effectiveAtIso = '2026-12-10T08:50:43.000Z';
      const nextYearRenewalSeconds = Math.floor(Date.parse('2027-12-10T08:50:43.000Z') / 1000);

      const [sub] = await db
        .insert(kilo_pass_subscriptions)
        .values({
          kilo_user_id: user.id,
          provider_subscription_id: stripeSubId,
          stripe_subscription_id: stripeSubId,
          tier: KiloPassTier.Tier49,
          cadence: KiloPassCadence.Yearly,
          status: 'active',
          started_at: '2026-10-10T08:50:43.000Z',
          ended_at: null,
          current_streak_months: 0,
          next_yearly_issue_at: effectiveAtIso,
        })
        .returning({ id: kilo_pass_subscriptions.id });

      await db.insert(kilo_pass_issuances).values([
        {
          kilo_pass_subscription_id: sub!.id,
          issue_month: '2026-10-01',
          source: KiloPassIssuanceSource.StripeInvoice,
          stripe_invoice_id: priorYearlyInvoiceId,
        },
        {
          kilo_pass_subscription_id: sub!.id,
          issue_month: '2026-11-01',
          source: KiloPassIssuanceSource.Cron,
          stripe_invoice_id: null,
        },
      ]);

      await db.insert(kilo_pass_scheduled_changes).values({
        id: scheduledChangeId,
        kilo_user_id: user.id,
        stripe_subscription_id: stripeSubId,
        from_tier: KiloPassTier.Tier19,
        from_cadence: KiloPassCadence.Yearly,
        to_tier: KiloPassTier.Tier49,
        to_cadence: KiloPassCadence.Yearly,
        stripe_schedule_id: stripeScheduleId,
        effective_at: effectiveAtIso,
        status: KiloPassScheduledChangeStatus.Active,
        deleted_at: null,
      });

      const meta = kiloPassMetadata({
        kiloUserId: user.id,
        tier: KiloPassTier.Tier49,
        cadence: KiloPassCadence.Yearly,
        kiloPassScheduledChangeId: scheduledChangeId,
      });
      const starterYearlyPriceId = await getKiloPassPriceId({
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Yearly,
      });
      const proYearlyPriceId = await getKiloPassPriceId({
        tier: KiloPassTier.Tier49,
        cadence: KiloPassCadence.Yearly,
      });

      // Step 1: Dec 2026 upgrade invoice is voided → releases scheduled change.
      const voidedInvoice = makeStripeInvoice({
        id: `in_void_dec2026_${crypto.randomUUID()}`,
        amount_paid_cents: 0,
        period_start_seconds: Math.floor(Date.parse(effectiveAtIso) / 1000),
        created_seconds: Math.floor(Date.parse(effectiveAtIso) / 1000),
        priceId: proYearlyPriceId,
        subscriptionIdOrExpanded: stripeSubId,
        metadata: meta,
      });
      await handleKiloPassVoidedScheduledChangeInvoice({
        eventId: `evt_void_dec2026_${crypto.randomUUID()}`,
        invoice: voidedInvoice,
        stripe: {
          subscriptionSchedules: { release: jest.fn(async (_id: string) => ({})) },
          invoices: { list: jest.fn(async () => ({ data: [], has_more: false })) },
        } as unknown as Stripe,
      });

      // Step 2: Cron issues all 10 remaining prepaid Starter ($19) months (Dec 2026 – Sep 2027).
      await runKiloPassYearlyMonthlyBaseCron(db, { now: new Date('2027-10-10T10:00:00.000Z') });

      // Step 3: Dec 2027 renewal invoice arrives carrying Stripe's stale `kiloPassScheduledChangeId`.
      const subscription = makeStripeSubscription({
        id: stripeSubId,
        start_date_seconds: priorStartSeconds,
        metadata: meta,
      });
      const renewalInvoiceId = `in_renewal_dec2027_${crypto.randomUUID()}`;
      const renewalInvoice = makeStripeInvoice({
        id: renewalInvoiceId,
        amount_paid_cents: 58_800,
        period_start_seconds: nextYearRenewalSeconds,
        created_seconds: nextYearRenewalSeconds,
        paid_seconds: nextYearRenewalSeconds,
        priceId: proYearlyPriceId,
        subscriptionIdOrExpanded: stripeSubId,
        metadata: meta,
      });

      await handleKiloPassInvoicePaid({
        eventId: `evt_renewal_dec2027_${crypto.randomUUID()}`,
        invoice: renewalInvoice,
        stripe: {
          subscriptions: { retrieve: jest.fn(async () => subscription) },
          subscriptionSchedules: { release: jest.fn(async (_id: string) => ({})) },
          invoices: {
            list: jest.fn(async () => ({
              data: [
                {
                  id: priorYearlyInvoiceId,
                  lines: {
                    has_more: false,
                    data: [
                      {
                        metadata: {},
                        pricing: { price_details: { price: starterYearlyPriceId } },
                        parent: {
                          type: 'subscription_item_details',
                          subscription_item_details: { proration: false },
                        },
                        period: { start: priorStartSeconds, end: priorEndSeconds },
                      },
                    ],
                  },
                },
              ],
            })),
          },
        } as unknown as Stripe,
      });

      // Must NOT double-grant the $190 remaining Starter credits on the Dec 2027 renewal!
      const duplicateRemainingTx = await db.query.credit_transactions.findFirst({
        where: eq(
          credit_transactions.stripe_payment_id,
          `kilo-pass-yearly-remaining:${scheduledChangeId}`
        ),
      });
      expect(duplicateRemainingTx).toBeUndefined();

      // Renewal Month 1 ($49) itself was granted cleanly.
      const renewalMonth1Tx = await db.query.credit_transactions.findFirst({
        where: eq(credit_transactions.stripe_payment_id, renewalInvoiceId),
      });
      expect(renewalMonth1Tx?.amount_microdollars).toBe(49_000_000);
    });

    test('voided superseded invoice does NOT release the scheduled change when Stripe already has a paid invoice for it', async () => {
      const { handleKiloPassVoidedScheduledChangeInvoice } =
        await import('@/lib/kilo-pass/stripe-handlers-invoice-paid');

      const user = await insertTestUser({ total_microdollars_acquired: 0, microdollars_used: 0 });
      const stripeSubId = `sub_voided_with_paid_${crypto.randomUUID()}`;
      const stripeScheduleId = `sched_voided_with_paid_${crypto.randomUUID()}`;
      const scheduledChangeId = randomUUID();
      const effectiveAtIso = '2026-12-10T08:50:43.000Z';

      await db.insert(kilo_pass_subscriptions).values({
        kilo_user_id: user.id,
        provider_subscription_id: stripeSubId,
        stripe_subscription_id: stripeSubId,
        tier: KiloPassTier.Tier49,
        cadence: KiloPassCadence.Yearly,
        status: 'active',
        started_at: '2026-10-10T08:50:43.000Z',
        ended_at: null,
        current_streak_months: 0,
        next_yearly_issue_at: effectiveAtIso,
      });

      await db.insert(kilo_pass_scheduled_changes).values({
        id: scheduledChangeId,
        kilo_user_id: user.id,
        stripe_subscription_id: stripeSubId,
        from_tier: KiloPassTier.Tier19,
        from_cadence: KiloPassCadence.Yearly,
        to_tier: KiloPassTier.Tier49,
        to_cadence: KiloPassCadence.Yearly,
        stripe_schedule_id: stripeScheduleId,
        effective_at: effectiveAtIso,
        status: KiloPassScheduledChangeStatus.Active,
        deleted_at: null,
      });

      const release = jest.fn(async (_id: string) => ({}));
      const meta = kiloPassMetadata({
        kiloUserId: user.id,
        tier: KiloPassTier.Tier49,
        cadence: KiloPassCadence.Yearly,
        kiloPassScheduledChangeId: scheduledChangeId,
      });
      const proYearlyPriceId = await getKiloPassPriceId({
        tier: KiloPassTier.Tier49,
        cadence: KiloPassCadence.Yearly,
      });
      const voidedInvoice = makeStripeInvoice({
        id: `in_superseded_void_stripe_${crypto.randomUUID()}`,
        amount_paid_cents: 0,
        period_start_seconds: Math.floor(Date.parse(effectiveAtIso) / 1000),
        created_seconds: Math.floor(Date.parse(effectiveAtIso) / 1000),
        priceId: proYearlyPriceId,
        subscriptionIdOrExpanded: stripeSubId,
        metadata: meta,
      });

      // Local DB has no paid issuance yet (invoice.paid webhook delayed), but Stripe reports a paid invoice.
      const result = await handleKiloPassVoidedScheduledChangeInvoice({
        eventId: `evt_void_with_stripe_paid_${crypto.randomUUID()}`,
        invoice: voidedInvoice,
        stripe: {
          subscriptionSchedules: { release },
          invoices: {
            list: jest.fn(async () => ({
              data: [
                {
                  id: 'in_replacement_already_paid',
                  status: 'paid',
                  parent: { subscription_details: { metadata: meta } },
                },
              ],
              has_more: false,
            })),
          },
        } as unknown as Stripe,
      });
      expect(result).toEqual({ released: false });
      expect(release).not.toHaveBeenCalled();

      const row = await db.query.kilo_pass_scheduled_changes.findFirst({
        where: eq(kilo_pass_scheduled_changes.id, scheduledChangeId),
      });
      expect(row?.deleted_at).toBeNull();
    });

    test('replaying an older higher-tier monthly invoice after a paid downgrade does NOT top up the downgraded month', async () => {
      const { handleKiloPassInvoicePaid } =
        await import('@/lib/kilo-pass/stripe-handlers-invoice-paid');

      const user = await insertTestUser({ total_microdollars_acquired: 0, microdollars_used: 0 });
      const stripeSubId = `sub_replay_downgrade_${crypto.randomUUID()}`;
      const proMonthlyPriceId = await getKiloPassPriceId({
        tier: KiloPassTier.Tier49,
        cadence: KiloPassCadence.Monthly,
      });
      const starterMonthlyPriceId = await getKiloPassPriceId({
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
      });

      const janSeconds = Math.floor(Date.parse('2026-01-10T08:00:00.000Z') / 1000);
      const febSeconds = Math.floor(Date.parse('2026-02-10T08:00:00.000Z') / 1000);

      const janMeta = kiloPassMetadata({
        kiloUserId: user.id,
        tier: KiloPassTier.Tier49,
        cadence: KiloPassCadence.Monthly,
      });
      const febMeta = kiloPassMetadata({
        kiloUserId: user.id,
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
      });

      const janSub = makeStripeSubscription({
        id: stripeSubId,
        start_date_seconds: janSeconds,
        metadata: janMeta,
      });
      const febSub = makeStripeSubscription({
        id: stripeSubId,
        start_date_seconds: janSeconds,
        metadata: febMeta,
      });

      const janInvoice = makeStripeInvoice({
        id: `in_jan_pro_${crypto.randomUUID()}`,
        amount_paid_cents: 4_900,
        period_start_seconds: janSeconds,
        created_seconds: janSeconds,
        paid_seconds: janSeconds,
        priceId: proMonthlyPriceId,
        subscriptionIdOrExpanded: stripeSubId,
        metadata: janMeta,
      });
      const febInvoice = makeStripeInvoice({
        id: `in_feb_starter_${crypto.randomUUID()}`,
        amount_paid_cents: 1_900,
        period_start_seconds: febSeconds,
        created_seconds: febSeconds,
        paid_seconds: febSeconds,
        priceId: starterMonthlyPriceId,
        subscriptionIdOrExpanded: stripeSubId,
        metadata: febMeta,
      });

      await handleKiloPassInvoicePaid({
        eventId: `evt_jan_${crypto.randomUUID()}`,
        invoice: janInvoice,
        stripe: { subscriptions: { retrieve: jest.fn(async () => janSub) } } as unknown as Stripe,
      });
      await handleKiloPassInvoicePaid({
        eventId: `evt_feb_${crypto.randomUUID()}`,
        invoice: febInvoice,
        stripe: { subscriptions: { retrieve: jest.fn(async () => febSub) } } as unknown as Stripe,
      });

      const creditsBeforeReplay = await db
        .select({ amount: credit_transactions.amount_microdollars })
        .from(credit_transactions)
        .where(eq(credit_transactions.kilo_user_id, user.id));
      expect(creditsBeforeReplay.reduce((s, r) => s + r.amount, 0)).toBe(68_000_000);

      // Replay January $49 invoice after February $19 downgrade: must grant ZERO additional credits.
      await handleKiloPassInvoicePaid({
        eventId: `evt_jan_replay_${crypto.randomUUID()}`,
        invoice: janInvoice,
        stripe: { subscriptions: { retrieve: jest.fn(async () => febSub) } } as unknown as Stripe,
      });

      const creditsAfterReplay = await db
        .select({ amount: credit_transactions.amount_microdollars })
        .from(credit_transactions)
        .where(eq(credit_transactions.kilo_user_id, user.id));
      expect(creditsAfterReplay.reduce((s, r) => s + r.amount, 0)).toBe(68_000_000);
    });

    test('canceled unpaid Pro upgrade followed by paid Expert upgrade still grants remaining prepaid Starter credits', async () => {
      const { handleKiloPassInvoicePaid } =
        await import('@/lib/kilo-pass/stripe-handlers-invoice-paid');

      const user = await insertTestUser({ total_microdollars_acquired: 0, microdollars_used: 0 });
      const stripeSubId = `sub_chained_upgrade_${crypto.randomUUID()}`;
      const priorYearlyInvoiceId = `in_oct_starter_${crypto.randomUUID()}`;
      const priorStartSeconds = Math.floor(Date.parse('2026-10-10T08:50:43.000Z') / 1000);
      const priorEndSeconds = Math.floor(Date.parse('2027-10-10T08:50:43.000Z') / 1000);
      const canceledProChangeId = randomUUID();
      const paidExpertChangeId = randomUUID();
      const expertEffectiveIso = '2027-01-10T08:50:43.000Z';
      const expertPaidSeconds = Math.floor(Date.parse('2027-01-10T09:51:00.000Z') / 1000);

      const [sub] = await db
        .insert(kilo_pass_subscriptions)
        .values({
          kilo_user_id: user.id,
          provider_subscription_id: stripeSubId,
          stripe_subscription_id: stripeSubId,
          tier: KiloPassTier.Tier199,
          cadence: KiloPassCadence.Yearly,
          status: 'active',
          started_at: '2026-10-10T08:50:43.000Z',
          ended_at: null,
          current_streak_months: 0,
          next_yearly_issue_at: expertEffectiveIso,
        })
        .returning({ id: kilo_pass_subscriptions.id });

      // Oct ($19 invoice), Nov ($19 cron), Dec ($19 cron after canceled Dec Pro upgrade).
      await db.insert(kilo_pass_issuances).values([
        {
          kilo_pass_subscription_id: sub!.id,
          issue_month: '2026-10-01',
          source: KiloPassIssuanceSource.StripeInvoice,
          stripe_invoice_id: priorYearlyInvoiceId,
        },
        {
          kilo_pass_subscription_id: sub!.id,
          issue_month: '2026-11-01',
          source: KiloPassIssuanceSource.Cron,
          stripe_invoice_id: null,
        },
        {
          kilo_pass_subscription_id: sub!.id,
          issue_month: '2026-12-01',
          source: KiloPassIssuanceSource.Cron,
          stripe_invoice_id: null,
        },
      ]);

      // Dec 10 Starter -> Pro upgrade was released unpaid in draft window; then Jan 10 Pro -> Expert is paid.
      await db.insert(kilo_pass_scheduled_changes).values([
        {
          id: canceledProChangeId,
          kilo_user_id: user.id,
          stripe_subscription_id: stripeSubId,
          from_tier: KiloPassTier.Tier19,
          from_cadence: KiloPassCadence.Yearly,
          to_tier: KiloPassTier.Tier49,
          to_cadence: KiloPassCadence.Yearly,
          stripe_schedule_id: `sched_pro_canceled_${crypto.randomUUID()}`,
          effective_at: '2026-12-10T08:50:43.000Z',
          status: KiloPassScheduledChangeStatus.Released,
          deleted_at: '2026-12-10T08:55:00.000Z',
        },
        {
          id: paidExpertChangeId,
          kilo_user_id: user.id,
          stripe_subscription_id: stripeSubId,
          from_tier: KiloPassTier.Tier49,
          from_cadence: KiloPassCadence.Yearly,
          to_tier: KiloPassTier.Tier199,
          to_cadence: KiloPassCadence.Yearly,
          stripe_schedule_id: `sched_expert_paid_${crypto.randomUUID()}`,
          effective_at: expertEffectiveIso,
          status: KiloPassScheduledChangeStatus.Active,
          deleted_at: null,
        },
      ]);

      const meta = kiloPassMetadata({
        kiloUserId: user.id,
        tier: KiloPassTier.Tier199,
        cadence: KiloPassCadence.Yearly,
        kiloPassScheduledChangeId: paidExpertChangeId,
      });
      const subscription = makeStripeSubscription({
        id: stripeSubId,
        start_date_seconds: priorStartSeconds,
        metadata: meta,
      });
      const starterYearlyPriceId = await getKiloPassPriceId({
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Yearly,
      });
      const expertYearlyPriceId = await getKiloPassPriceId({
        tier: KiloPassTier.Tier199,
        cadence: KiloPassCadence.Yearly,
      });
      const expertInvoiceId = `in_expert_paid_${crypto.randomUUID()}`;
      const expertInvoice = makeStripeInvoice({
        id: expertInvoiceId,
        amount_paid_cents: 238_800,
        period_start_seconds: expertPaidSeconds,
        created_seconds: expertPaidSeconds,
        paid_seconds: expertPaidSeconds,
        priceId: expertYearlyPriceId,
        subscriptionIdOrExpanded: stripeSubId,
        metadata: meta,
      });

      await handleKiloPassInvoicePaid({
        eventId: `evt_expert_paid_${crypto.randomUUID()}`,
        invoice: expertInvoice,
        stripe: {
          subscriptions: { retrieve: jest.fn(async () => subscription) },
          subscriptionSchedules: { release: jest.fn(async (_id: string) => ({})) },
          invoices: {
            list: jest.fn(async () => ({
              data: [
                {
                  id: priorYearlyInvoiceId,
                  lines: {
                    has_more: false,
                    data: [
                      {
                        metadata: {},
                        pricing: { price_details: { price: starterYearlyPriceId } },
                        parent: {
                          type: 'subscription_item_details',
                          subscription_item_details: { proration: false },
                        },
                        period: { start: priorStartSeconds, end: priorEndSeconds },
                      },
                    ],
                  },
                },
              ],
            })),
          },
        } as unknown as Stripe,
      });

      // 3 months elapsed (Oct, Nov, Dec), 9 remaining × $19 = $171 Starter remainder + $199 Expert Month 1.
      const remainingTx = await db.query.credit_transactions.findFirst({
        where: eq(
          credit_transactions.stripe_payment_id,
          `kilo-pass-yearly-remaining:${paidExpertChangeId}`
        ),
      });
      expect(remainingTx?.amount_microdollars).toBe(171_000_000);

      const expertMonth1Tx = await db.query.credit_transactions.findFirst({
        where: eq(credit_transactions.stripe_payment_id, expertInvoiceId),
      });
      expect(expertMonth1Tx?.amount_microdollars).toBe(199_000_000);
    });

    test('two released/paid scheduled changes on one yearly billing cycle cannot double-grant remaining credits, while a later cycle still can', async () => {
      const { handleKiloPassInvoicePaid } =
        await import('@/lib/kilo-pass/stripe-handlers-invoice-paid');

      const user = await insertTestUser({ total_microdollars_acquired: 0, microdollars_used: 0 });
      const stripeSubId = `sub_cycle_idem_${crypto.randomUUID()}`;
      const starterYearlyPriceId = await getKiloPassPriceId({
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Yearly,
      });
      const proYearlyPriceId = await getKiloPassPriceId({
        tier: KiloPassTier.Tier49,
        cadence: KiloPassCadence.Yearly,
      });
      const expertYearlyPriceId = await getKiloPassPriceId({
        tier: KiloPassTier.Tier199,
        cadence: KiloPassCadence.Yearly,
      });

      const starterStartSeconds = Math.floor(Date.parse('2026-10-10T08:50:43.000Z') / 1000);
      const starterEndSeconds = Math.floor(Date.parse('2027-10-10T08:50:43.000Z') / 1000);
      const novStartSeconds = Math.floor(Date.parse('2026-11-10T08:50:43.000Z') / 1000);
      const decStartSeconds = Math.floor(Date.parse('2026-12-10T08:50:43.000Z') / 1000);
      const decEndSeconds = Math.floor(Date.parse('2027-12-10T08:50:43.000Z') / 1000);
      const febStartSeconds = Math.floor(Date.parse('2027-02-10T08:50:43.000Z') / 1000);

      await db.insert(kilo_pass_subscriptions).values({
        kilo_user_id: user.id,
        provider_subscription_id: stripeSubId,
        stripe_subscription_id: stripeSubId,
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Yearly,
        status: 'active',
        cancel_at_period_end: false,
        current_streak_months: 1,
        started_at: '2026-10-10T08:50:43.000Z',
        next_yearly_issue_at: '2026-11-10T08:50:43.000Z',
      });

      const starterInvoiceId = `in_starter_oct_${crypto.randomUUID()}`;
      const changeAId = crypto.randomUUID();
      const changeBId = crypto.randomUUID();
      const changeCId = crypto.randomUUID();

      // Change A (Nov, Starter -> Pro) was released at effective time while uncollectible.
      await db.insert(kilo_pass_scheduled_changes).values([
        {
          id: changeAId,
          kilo_user_id: user.id,
          stripe_subscription_id: stripeSubId,
          stripe_schedule_id: `sub_sched_a_${crypto.randomUUID()}`,
          from_tier: KiloPassTier.Tier19,
          from_cadence: KiloPassCadence.Yearly,
          to_tier: KiloPassTier.Tier49,
          to_cadence: KiloPassCadence.Yearly,
          effective_at: '2026-11-10T08:50:43.000Z',
          status: KiloPassScheduledChangeStatus.Released,
          deleted_at: '2026-11-12T00:00:00.000Z',
        },
        {
          id: changeBId,
          kilo_user_id: user.id,
          stripe_subscription_id: stripeSubId,
          stripe_schedule_id: `sub_sched_b_${crypto.randomUUID()}`,
          from_tier: KiloPassTier.Tier19,
          from_cadence: KiloPassCadence.Yearly,
          to_tier: KiloPassTier.Tier49,
          to_cadence: KiloPassCadence.Yearly,
          effective_at: '2026-12-10T08:50:43.000Z',
          status: KiloPassScheduledChangeStatus.Active,
          deleted_at: null,
        },
      ]);

      const invoiceBId = `in_change_b_${crypto.randomUUID()}`;
      const makeInvoiceLine = (priceId: string, start: number, end: number) => ({
        metadata: {},
        pricing: { price_details: { price: priceId } },
        parent: {
          type: 'subscription_item_details',
          subscription_item_details: { proration: false },
        },
        period: { start, end },
      });

      const paidStarterInvoice = {
        id: starterInvoiceId,
        lines: {
          has_more: false,
          data: [makeInvoiceLine(starterYearlyPriceId, starterStartSeconds, starterEndSeconds)],
        },
      };
      const paidBInvoice = {
        id: invoiceBId,
        lines: {
          has_more: false,
          data: [makeInvoiceLine(proYearlyPriceId, decStartSeconds, decEndSeconds)],
        },
      };

      const metaB = kiloPassMetadata({
        kiloUserId: user.id,
        tier: KiloPassTier.Tier49,
        cadence: KiloPassCadence.Yearly,
        kiloPassScheduledChangeId: changeBId,
      });
      const proSubB = makeStripeSubscription({
        id: stripeSubId,
        start_date_seconds: starterStartSeconds,
        metadata: metaB,
      });
      const invoiceB = makeStripeInvoice({
        id: invoiceBId,
        amount_paid_cents: 58_800,
        created_seconds: decStartSeconds,
        paid_seconds: decStartSeconds,
        priceId: proYearlyPriceId,
        period_start_seconds: decStartSeconds,
        subscriptionIdOrExpanded: stripeSubId,
        metadata: metaB,
      });

      // Step 1: Change B settles in Dec -> grants 10 remaining Starter months ($190).
      await handleKiloPassInvoicePaid({
        eventId: `evt_b_${crypto.randomUUID()}`,
        invoice: invoiceB,
        stripe: {
          subscriptions: { retrieve: jest.fn(async () => proSubB) },
          subscriptionSchedules: { release: jest.fn(async () => ({})) },
          invoices: { list: jest.fn(async () => ({ data: [paidStarterInvoice] })) },
        } as unknown as Stripe,
      });

      const grantB = await db.query.credit_transactions.findFirst({
        where: eq(credit_transactions.stripe_payment_id, `kilo-pass-yearly-remaining:${changeBId}`),
      });
      expect(grantB?.amount_microdollars).toBe(190_000_000);

      // Step 2: Change A's uncollectible Nov invoice settles later -> must NOT double-grant Starter remainder.
      const invoiceAId = `in_change_a_${crypto.randomUUID()}`;
      const metaA = kiloPassMetadata({
        kiloUserId: user.id,
        tier: KiloPassTier.Tier49,
        cadence: KiloPassCadence.Yearly,
        kiloPassScheduledChangeId: changeAId,
      });
      const proSubA = makeStripeSubscription({
        id: stripeSubId,
        start_date_seconds: starterStartSeconds,
        metadata: metaA,
      });
      const invoiceA = makeStripeInvoice({
        id: invoiceAId,
        amount_paid_cents: 58_800,
        created_seconds: novStartSeconds,
        paid_seconds: decStartSeconds + 86_400,
        priceId: proYearlyPriceId,
        period_start_seconds: novStartSeconds,
        subscriptionIdOrExpanded: stripeSubId,
        metadata: metaA,
      });

      await handleKiloPassInvoicePaid({
        eventId: `evt_a_${crypto.randomUUID()}`,
        invoice: invoiceA,
        stripe: {
          subscriptions: { retrieve: jest.fn(async () => proSubA) },
          subscriptionSchedules: { release: jest.fn(async () => ({})) },
          invoices: { list: jest.fn(async () => ({ data: [paidBInvoice, paidStarterInvoice] })) },
        } as unknown as Stripe,
      });

      const grantA = await db.query.credit_transactions.findFirst({
        where: eq(credit_transactions.stripe_payment_id, `kilo-pass-yearly-remaining:${changeAId}`),
      });
      expect(grantA).toBeUndefined();

      // Step 3: A legitimate upgrade in the NEW Dec Pro cycle (Pro -> Expert in Feb) MUST still grant 10 × $49 = $490.
      await db.insert(kilo_pass_scheduled_changes).values({
        id: changeCId,
        kilo_user_id: user.id,
        stripe_subscription_id: stripeSubId,
        stripe_schedule_id: `sub_sched_c_${crypto.randomUUID()}`,
        from_tier: KiloPassTier.Tier49,
        from_cadence: KiloPassCadence.Yearly,
        to_tier: KiloPassTier.Tier199,
        to_cadence: KiloPassCadence.Yearly,
        effective_at: '2027-02-10T08:50:43.000Z',
        status: KiloPassScheduledChangeStatus.Active,
        deleted_at: null,
      });

      const invoiceCId = `in_change_c_${crypto.randomUUID()}`;
      const metaC = kiloPassMetadata({
        kiloUserId: user.id,
        tier: KiloPassTier.Tier199,
        cadence: KiloPassCadence.Yearly,
        kiloPassScheduledChangeId: changeCId,
      });
      const expertSubC = makeStripeSubscription({
        id: stripeSubId,
        start_date_seconds: decStartSeconds,
        metadata: metaC,
      });
      const invoiceC = makeStripeInvoice({
        id: invoiceCId,
        amount_paid_cents: 238_800,
        created_seconds: febStartSeconds,
        paid_seconds: febStartSeconds,
        priceId: expertYearlyPriceId,
        period_start_seconds: febStartSeconds,
        subscriptionIdOrExpanded: stripeSubId,
        metadata: metaC,
      });

      await handleKiloPassInvoicePaid({
        eventId: `evt_c_${crypto.randomUUID()}`,
        invoice: invoiceC,
        stripe: {
          subscriptions: { retrieve: jest.fn(async () => expertSubC) },
          subscriptionSchedules: { release: jest.fn(async () => ({})) },
          invoices: { list: jest.fn(async () => ({ data: [paidBInvoice, paidStarterInvoice] })) },
        } as unknown as Stripe,
      });

      const grantC = await db.query.credit_transactions.findFirst({
        where: eq(credit_transactions.stripe_payment_id, `kilo-pass-yearly-remaining:${changeCId}`),
      });
      expect(grantC?.amount_microdollars).toBe(490_000_000);
    });

    test('base upgrade top-up preserves immutable Base item amount and extends an already-reached uncleared threshold without double-counting overage', async () => {
      const { handleKiloPassInvoicePaid } =
        await import('@/lib/kilo-pass/stripe-handlers-invoice-paid');

      // User received $19 cron base (threshold = $19), then spent $25 before the bonus job cleared the threshold.
      const user = await insertTestUser({
        total_microdollars_acquired: 100_000_000,
        microdollars_used: 25_000_000,
        kilo_pass_threshold: 19_000_000,
      });
      const stripeSubId = `sub_overage_thresh_${crypto.randomUUID()}`;
      const proYearlyPriceId = await getKiloPassPriceId({
        tier: KiloPassTier.Tier49,
        cadence: KiloPassCadence.Yearly,
      });
      const decStartSeconds = Math.floor(Date.parse('2026-12-10T08:50:43.000Z') / 1000);

      const [subRow] = await db
        .insert(kilo_pass_subscriptions)
        .values({
          kilo_user_id: user.id,
          provider_subscription_id: stripeSubId,
          stripe_subscription_id: stripeSubId,
          tier: KiloPassTier.Tier19,
          cadence: KiloPassCadence.Yearly,
          status: 'active',
          cancel_at_period_end: false,
          current_streak_months: 1,
          started_at: '2026-10-10T08:50:43.000Z',
          next_yearly_issue_at: '2026-12-10T08:50:43.000Z',
        })
        .returning({ id: kilo_pass_subscriptions.id });
      if (!subRow) throw new Error('Expected subRow');

      const [cronIssuance] = await db
        .insert(kilo_pass_issuances)
        .values({
          kilo_pass_subscription_id: subRow.id,
          issue_month: '2026-12-01',
          source: KiloPassIssuanceSource.Cron,
          stripe_invoice_id: null,
        })
        .returning({ id: kilo_pass_issuances.id });
      if (!cronIssuance) throw new Error('Expected cronIssuance');

      const [cronCredit] = await db
        .insert(credit_transactions)
        .values({
          kilo_user_id: user.id,
          is_free: false,
          amount_microdollars: 19_000_000,
          stripe_payment_id: `kilo-pass-yearly-base:${subRow.id}:2026-12-01`,
          description: 'Kilo Pass monthly base credits (tier19, yearly)',
          original_baseline_microdollars_used: 0,
        })
        .returning({ id: credit_transactions.id });
      if (!cronCredit) throw new Error('Expected cronCredit');

      const [baseItem] = await db
        .insert(kilo_pass_issuance_items)
        .values({
          kilo_pass_issuance_id: cronIssuance.id,
          kind: KiloPassIssuanceItemKind.Base,
          credit_transaction_id: cronCredit.id,
          amount_usd: 19,
        })
        .returning({ id: kilo_pass_issuance_items.id });
      if (!baseItem) throw new Error('Expected baseItem');

      const upgradeInvoiceId = `in_overage_topup_${crypto.randomUUID()}`;
      const meta = kiloPassMetadata({
        kiloUserId: user.id,
        tier: KiloPassTier.Tier49,
        cadence: KiloPassCadence.Yearly,
      });
      const proSub = makeStripeSubscription({
        id: stripeSubId,
        start_date_seconds: decStartSeconds,
        metadata: meta,
      });
      const upgradeInvoice = makeStripeInvoice({
        id: upgradeInvoiceId,
        amount_paid_cents: 58_800,
        created_seconds: decStartSeconds,
        paid_seconds: decStartSeconds,
        priceId: proYearlyPriceId,
        period_start_seconds: decStartSeconds,
        subscriptionIdOrExpanded: stripeSubId,
        metadata: meta,
      });

      const stripeMock = {
        subscriptions: { retrieve: jest.fn(async () => proSub) },
        subscriptionSchedules: { release: jest.fn(async () => ({})) },
        invoices: { list: jest.fn(async () => ({ data: [] })) },
      } as unknown as Stripe;

      await handleKiloPassInvoicePaid({
        eventId: `evt_overage_1_${crypto.randomUUID()}`,
        invoice: upgradeInvoice,
        stripe: stripeMock,
      });

      // Threshold must extend existing $19 threshold by $30 -> $49 (NOT $25 used + $30 = $55).
      const userAfter = await db.query.kilocode_users.findFirst({
        columns: { kilo_pass_threshold: true },
        where: eq(kilocode_users.id, user.id),
      });
      expect(userAfter?.kilo_pass_threshold).toBe(49_000_000);

      // Immutable Base issuance item must remain $19 (matching its cron credit_transactions row).
      const itemAfter = await db.query.kilo_pass_issuance_items.findFirst({
        columns: { amount_usd: true },
        where: eq(kilo_pass_issuance_items.id, baseItem.id),
      });
      expect(itemAfter?.amount_usd).toBe(19);

      // Replaying with a different invoice ID must see the existing audit-linked $30 top-up and add $0.
      const replayInvoice = makeStripeInvoice({
        id: `in_overage_replay_${crypto.randomUUID()}`,
        amount_paid_cents: 58_800,
        created_seconds: decStartSeconds,
        paid_seconds: decStartSeconds,
        priceId: proYearlyPriceId,
        period_start_seconds: decStartSeconds,
        subscriptionIdOrExpanded: stripeSubId,
        metadata: meta,
      });
      await handleKiloPassInvoicePaid({
        eventId: `evt_overage_2_${crypto.randomUUID()}`,
        invoice: replayInvoice,
        stripe: stripeMock,
      });

      const topUpTxs = await db.query.credit_transactions.findMany({
        where: eq(credit_transactions.kilo_user_id, user.id),
      });
      const upgradeTopUps = topUpTxs.filter(tx =>
        tx.stripe_payment_id?.startsWith('kilo-pass-base-upgrade-topup:')
      );
      expect(upgradeTopUps).toHaveLength(1);
      expect(upgradeTopUps[0]?.amount_microdollars).toBe(30_000_000);
    });
  });
});
