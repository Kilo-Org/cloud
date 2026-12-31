import { randomUUID } from 'crypto';
import { eq, sql } from 'drizzle-orm';
import { captureMessage } from '@sentry/nextjs';

jest.mock('@/lib/impact', () => {
  const actual = jest.requireActual('@/lib/impact');
  return {
    ...actual,
    isImpactConfigured: jest.fn(() => true),
    sendImpactConversionPayload: jest.fn(async () => ({ ok: true, delivery: 'accepted' })),
  };
});

jest.mock('@/lib/impact/advocate', () => {
  const actual = jest.requireActual('@/lib/impact/advocate');
  return {
    ...actual,
    isImpactAdvocateConfigured: jest.fn(() => true),
    sendImpactAdvocateRewardLookupPayload: jest.fn(async () => ({
      ok: true,
      statusCode: 200,
      rewards: [
        {
          id: 'impact-kilo-pass-reward',
          type: 'CREDIT',
          amount: 24.5,
          unit: 'Kilo Pass Bonus Credits',
        },
      ],
      responseBody:
        '{"rewards":[{"id":"impact-kilo-pass-reward","type":"CREDIT","amount":24.5,"unit":"Kilo Pass Bonus Credits"}]}',
    })),
    sendImpactAdvocateRewardRedemptionPayload: jest.fn(async () => ({
      ok: true,
      statusCode: 200,
      responseBody: '{}',
    })),
  };
});

jest.mock('@kilocode/web-shared/lib/stripe-client', () => {
  const client = {
    subscriptions: {
      update: jest.fn(async () => ({})),
    },
  };
  return { getStripeClient: async () => client };
});

jest.mock('@sentry/nextjs', () => ({
  captureException: jest.fn(),
  captureMessage: jest.fn(),
  startInactiveSpan: jest.fn(),
}));

import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import type { isImpactConfigured, sendImpactConversionPayload } from '@/lib/impact';
import type {
  isImpactAdvocateConfigured,
  sendImpactAdvocateRewardLookupPayload,
  sendImpactAdvocateRewardRedemptionPayload,
} from '@/lib/impact/advocate';
import {
  expirePendingKiloPassReferralRewards,
  markPersonalKiloPassReferralPaymentAdverse,
  processPersonalKiloPassStripePaidConversion,
} from '@/lib/impact/kilo-pass-referrals';
import { cleanupExpiredImpactAttributionTouches } from '@/lib/impact/referral';
import {
  dispatchQueuedImpactAdvocateRewardRedemptions,
  dispatchQueuedImpactConversionReports,
  queueImpactAdvocateRewardRedemption,
} from '@/lib/impact/referral-delivery';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import {
  deleted_user_email_tombstones,
  impact_advocate_participants,
  impact_advocate_reward_redemptions,
  impact_attribution_touch_markers,
  impact_attribution_touches,
  impact_conversion_reports,
  impact_referral_conversions,
  impact_referral_reward_decisions,
  impact_referral_rewards,
  kilo_pass_issuances,
  kilo_pass_subscriptions,
  user_affiliate_attributions,
} from '@kilocode/db/schema';
import {
  ImpactAdvocateProgramKey,
  ImpactAdvocateRewardRedemptionState,
  ImpactAttributionTouchProvider,
  ImpactAttributionTouchType,
  ImpactConversionReportState,
  ImpactReferralBeneficiaryRole,
  ImpactReferralDecisionOutcome,
  ImpactReferralPaymentProvider,
  ImpactReferralProduct,
  ImpactReferralRewardKind,
  ImpactReferralRewardStatus,
  ImpactReferralWinningTouchType,
  KiloPassCadence,
  KiloPassIssuanceSource,
  KiloPassPaymentProvider,
  KiloPassTier,
  KiloPassWelcomePromoEligibilityReason,
} from '@kilocode/db/schema-types';

const impactMock = jest.requireMock('@/lib/impact') as {
  isImpactConfigured: jest.MockedFunction<typeof isImpactConfigured>;
  sendImpactConversionPayload: jest.MockedFunction<typeof sendImpactConversionPayload>;
};
const advocateMock = jest.requireMock('@/lib/impact/advocate') as {
  isImpactAdvocateConfigured: jest.MockedFunction<typeof isImpactAdvocateConfigured>;
  sendImpactAdvocateRewardLookupPayload: jest.MockedFunction<
    typeof sendImpactAdvocateRewardLookupPayload
  >;
  sendImpactAdvocateRewardRedemptionPayload: jest.MockedFunction<
    typeof sendImpactAdvocateRewardRedemptionPayload
  >;
};
const mockIsImpactConfigured = impactMock.isImpactConfigured;
const mockIsImpactAdvocateConfigured = advocateMock.isImpactAdvocateConfigured;
const mockSendImpactAdvocateRewardLookupPayload =
  advocateMock.sendImpactAdvocateRewardLookupPayload;
const mockSendImpactAdvocateRewardRedemptionPayload =
  advocateMock.sendImpactAdvocateRewardRedemptionPayload;
const mockSendImpactConversionPayload = impactMock.sendImpactConversionPayload;
const mockCaptureMessage = jest.mocked(captureMessage);

beforeEach(async () => {
  await cleanupDbForTest();
  jest.clearAllMocks();
  mockIsImpactConfigured.mockReturnValue(true);
  mockIsImpactAdvocateConfigured.mockReturnValue(true);
  mockSendImpactConversionPayload.mockResolvedValue({ ok: true, delivery: 'accepted' });
  mockSendImpactAdvocateRewardLookupPayload.mockResolvedValue({
    ok: true,
    statusCode: 200,
    rewards: [
      {
        id: 'impact-kilo-pass-reward',
        type: 'CREDIT',
        amount: 24.5,
        unit: 'Kilo Pass Bonus Credits',
      },
    ],
    responseBody:
      '{"rewards":[{"id":"impact-kilo-pass-reward","type":"CREDIT","amount":24.5,"unit":"Kilo Pass Bonus Credits"}]}',
  });
  mockSendImpactAdvocateRewardRedemptionPayload.mockResolvedValue({
    ok: true,
    statusCode: 200,
    responseBody: '{}',
  });
});

async function insertKiloPassSubscription(params: {
  userId: string;
  tier?: KiloPassTier;
  cadence?: KiloPassCadence;
  stripeSubscriptionId?: string;
}) {
  const stripeSubscriptionId = params.stripeSubscriptionId ?? `sub_${randomUUID()}`;
  const [subscription] = await db
    .insert(kilo_pass_subscriptions)
    .values({
      kilo_user_id: params.userId,
      payment_provider: KiloPassPaymentProvider.Stripe,
      provider_subscription_id: stripeSubscriptionId,
      stripe_subscription_id: stripeSubscriptionId,
      tier: params.tier ?? KiloPassTier.Tier49,
      cadence: params.cadence ?? KiloPassCadence.Monthly,
      status: 'active',
      started_at: '2026-01-02T00:00:00.000Z',
    })
    .returning({ id: kilo_pass_subscriptions.id });
  if (!subscription) throw new Error('Failed to insert Kilo Pass subscription');
  return subscription.id;
}

async function seedCurrentIssuance(subscriptionId: string, invoiceId: string): Promise<void> {
  await db.insert(kilo_pass_issuances).values({
    kilo_pass_subscription_id: subscriptionId,
    issue_month: '2026-01-01',
    source: KiloPassIssuanceSource.StripeInvoice,
    stripe_invoice_id: invoiceId,
  });
}

async function insertParticipant(userId: string, referralCode = `code_${randomUUID()}`) {
  await db.insert(impact_advocate_participants).values({
    program_key: ImpactAdvocateProgramKey.KiloPass,
    user_id: userId,
    advocate_id: `${userId}@example.com`,
    advocate_account_id: `${userId}@example.com`,
    contact_email: `${userId}@example.com`,
    opaque_referral_identifier: referralCode,
    registration_state: 'registered',
    registered_at: '2026-01-01T00:00:00.000Z',
  });
  return referralCode;
}

async function insertTouch(params: {
  userId: string;
  type: 'referral' | 'affiliate';
  referralCode?: string;
  touchedAt?: string;
  saleAttributedAt?: string | null;
  isTrackingValueAccepted?: boolean;
}) {
  const touchedAt = params.touchedAt ?? '2026-01-01T00:00:00.000Z';
  const [touch] = await db
    .insert(impact_attribution_touches)
    .values({
      product: ImpactReferralProduct.KiloPass,
      program_key: params.type === 'referral' ? ImpactAdvocateProgramKey.KiloPass : null,
      dedupe_key: randomUUID(),
      user_id: params.userId,
      touch_type:
        params.type === 'referral'
          ? ImpactAttributionTouchType.Referral
          : ImpactAttributionTouchType.Affiliate,
      provider:
        params.type === 'referral'
          ? ImpactAttributionTouchProvider.ImpactAdvocate
          : ImpactAttributionTouchProvider.ImpactPerformance,
      opaque_tracking_value:
        params.type === 'referral' ? 'opaque-referral-cookie' : 'impact-click-id',
      tracking_value_length: 20,
      is_tracking_value_accepted: params.isTrackingValueAccepted ?? true,
      rs_code: params.type === 'referral' ? params.referralCode : null,
      im_ref: params.type === 'affiliate' ? 'impact-click-id' : null,
      touched_at: touchedAt,
      expires_at: '2026-01-31T00:00:00.000Z',
      sale_attributed_at: params.saleAttributedAt ?? null,
    })
    .returning({ id: impact_attribution_touches.id });
  if (!touch) throw new Error('Failed to insert touch');
  return touch.id;
}

async function processInvoice(params: {
  refereeId: string;
  subscriptionId: string;
  invoiceId?: string;
  tier?: KiloPassTier;
  cadence?: KiloPassCadence;
  amount?: number;
  welcomePromoEligibilityReason?: KiloPassWelcomePromoEligibilityReason;
}) {
  const invoiceId = params.invoiceId ?? `inv_${randomUUID()}`;
  await seedCurrentIssuance(params.subscriptionId, invoiceId);
  return await processPersonalKiloPassStripePaidConversion({
    userId: params.refereeId,
    kiloPassSubscriptionId: params.subscriptionId,
    sourcePaymentId: invoiceId,
    orderId: invoiceId,
    amount: params.amount ?? 49,
    currencyCode: 'usd',
    itemCategory: 'kilo-pass-tier-49-monthly',
    itemName: 'Kilo Pass Tier 49 Monthly',
    itemSku: 'price_kilo_pass_49_monthly',
    sourceTier: params.tier ?? KiloPassTier.Tier49,
    cadence: params.cadence ?? KiloPassCadence.Monthly,
    welcomePromoEligibilityReason: params.welcomePromoEligibilityReason,
    convertedAt: new Date('2026-01-03T00:00:00.000Z'),
  });
}

async function seedKiloPassReferralRewardsForAdversePayment(params: {
  invoiceId?: string;
  statuses: Array<(typeof ImpactReferralRewardStatus)[keyof typeof ImpactReferralRewardStatus]>;
}) {
  const invoiceId = params.invoiceId ?? `inv_adverse_${randomUUID()}`;
  const referrer = await insertTestUser({ created_at: '2025-12-01T00:00:00.000Z' });
  const referee = await insertTestUser({ created_at: '2026-01-02T00:00:00.000Z' });
  const [conversion] = await db
    .insert(impact_referral_conversions)
    .values({
      product: ImpactReferralProduct.KiloPass,
      referee_user_id: referee.id,
      referrer_user_id: referrer.id,
      winning_touch_type: ImpactReferralWinningTouchType.Referral,
      payment_provider: ImpactReferralPaymentProvider.Stripe,
      source_payment_id: invoiceId,
      qualified: true,
      converted_at: '2026-01-03T00:00:00.000Z',
    })
    .returning({ id: impact_referral_conversions.id });
  if (!conversion) throw new Error('Failed to insert conversion');

  const roles = [ImpactReferralBeneficiaryRole.Referee, ImpactReferralBeneficiaryRole.Referrer];
  const beneficiaries = [referee.id, referrer.id];
  const rewards = [];
  for (const [index, status] of params.statuses.entries()) {
    const [decision] = await db
      .insert(impact_referral_reward_decisions)
      .values({
        product: ImpactReferralProduct.KiloPass,
        conversion_id: conversion.id,
        beneficiary_user_id: beneficiaries[index] ?? referee.id,
        beneficiary_role: roles[index] ?? ImpactReferralBeneficiaryRole.Referee,
        outcome: ImpactReferralDecisionOutcome.Granted,
        reward_kind: ImpactReferralRewardKind.KiloPassBonus,
        months_granted: 0,
        reward_percent: 0.5,
        source_tier: KiloPassTier.Tier49,
        reward_amount_usd: 24.5,
      })
      .returning({ id: impact_referral_reward_decisions.id });
    if (!decision) throw new Error('Failed to insert decision');

    const [reward] = await db
      .insert(impact_referral_rewards)
      .values({
        product: ImpactReferralProduct.KiloPass,
        conversion_id: conversion.id,
        decision_id: decision.id,
        beneficiary_user_id: beneficiaries[index] ?? referee.id,
        beneficiary_role: roles[index] ?? ImpactReferralBeneficiaryRole.Referee,
        reward_kind: ImpactReferralRewardKind.KiloPassBonus,
        months_granted: 0,
        reward_percent: 0.5,
        source_tier: KiloPassTier.Tier49,
        reward_amount_usd: 24.5,
        status,
        earned_at: '2026-01-03T00:00:00.000Z',
        applied_at:
          status === ImpactReferralRewardStatus.Applied ? '2026-02-01T00:00:00.000Z' : null,
        expires_at: '2027-01-03T00:00:00.000Z',
      })
      .returning({ id: impact_referral_rewards.id });
    if (!reward) throw new Error('Failed to insert reward');
    rewards.push(reward);
  }

  return { invoiceId, conversionId: conversion.id, rewardIds: rewards.map(reward => reward.id) };
}

describe('Kilo Pass Impact referral conversions', () => {
  test('referral winner grants double-sided pending rewards, queues Impact SALE and reward redemptions, and suppresses affiliate SALE', async () => {
    const referrer = await insertTestUser({
      google_user_email: 'referrer@example.com',
      normalized_email: 'referrer@example.com',
      created_at: '2025-12-01T00:00:00.000Z',
    });
    const referee = await insertTestUser({
      google_user_email: 'referee@example.com',
      created_at: '2026-01-02T00:00:00.000Z',
      normalized_email: 'referee@example.com',
    });
    const referralCode = await insertParticipant(referrer.id);
    await insertTouch({
      userId: referee.id,
      type: 'affiliate',
      touchedAt: '2026-01-01T00:00:00.000Z',
    });
    await insertTouch({
      userId: referee.id,
      type: 'referral',
      referralCode,
      touchedAt: '2026-01-01T01:00:00.000Z',
    });
    const subscriptionId = await insertKiloPassSubscription({ userId: referee.id });

    const disposition = await processInvoice({ refereeId: referee.id, subscriptionId });

    expect(disposition).toEqual(
      expect.objectContaining({
        shouldEnqueueAffiliateSale: false,
        winningTouchType: ImpactReferralWinningTouchType.Referral,
        disqualificationReason: null,
      })
    );

    const rewards = await db
      .select()
      .from(impact_referral_rewards)
      .where(eq(impact_referral_rewards.conversion_id, disposition.conversionId ?? ''));
    expect(rewards).toHaveLength(2);
    expect(rewards).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          product: ImpactReferralProduct.KiloPass,
          beneficiary_user_id: referee.id,
          beneficiary_role: ImpactReferralBeneficiaryRole.Referee,
          reward_kind: ImpactReferralRewardKind.KiloPassBonus,
          reward_amount_usd: 24.5,
          status: ImpactReferralRewardStatus.Pending,
        }),
        expect.objectContaining({
          product: ImpactReferralProduct.KiloPass,
          beneficiary_user_id: referrer.id,
          beneficiary_role: ImpactReferralBeneficiaryRole.Referrer,
          reward_amount_usd: 24.5,
          status: ImpactReferralRewardStatus.Pending,
        }),
      ])
    );

    const redemptions = await db.select().from(impact_advocate_reward_redemptions);
    expect(redemptions).toHaveLength(2);
    expect(redemptions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          beneficiary_user_id: referee.id,
          state: 'queued',
          request_payload: expect.objectContaining({
            programKey: ImpactAdvocateProgramKey.KiloPass,
            lookup: expect.objectContaining({
              accountId: 'referee@example.com',
              userId: 'referee@example.com',
              rewardTypeFilter: 'CREDIT',
            }),
            redemption: { amount: 24.5, unit: 'Kilo Pass Bonus Credits' },
          }),
        }),
        expect.objectContaining({
          beneficiary_user_id: referrer.id,
          state: 'queued',
          request_payload: expect.objectContaining({
            programKey: ImpactAdvocateProgramKey.KiloPass,
            lookup: expect.objectContaining({
              accountId: 'referrer@example.com',
              userId: 'referrer@example.com',
              rewardTypeFilter: 'CREDIT',
            }),
            redemption: { amount: 24.5, unit: 'Kilo Pass Bonus Credits' },
          }),
        }),
      ])
    );

    const redemptionSummary = await dispatchQueuedImpactAdvocateRewardRedemptions();
    expect(redemptionSummary).toEqual({ claimed: 2, redeemed: 2, retried: 0, failed: 0 });
    expect(mockSendImpactAdvocateRewardLookupPayload).toHaveBeenCalledWith(
      expect.objectContaining({ accountId: 'referee@example.com' }),
      { programKey: ImpactAdvocateProgramKey.KiloPass }
    );
    expect(mockSendImpactAdvocateRewardLookupPayload).toHaveBeenCalledWith(
      expect.objectContaining({ accountId: 'referrer@example.com' }),
      { programKey: ImpactAdvocateProgramKey.KiloPass }
    );
    expect(mockSendImpactAdvocateRewardRedemptionPayload).toHaveBeenCalledWith(
      { rewardId: 'impact-kilo-pass-reward', amount: 24.5, unit: 'Kilo Pass Bonus Credits' },
      { programKey: ImpactAdvocateProgramKey.KiloPass }
    );

    expect(mockSendImpactConversionPayload).not.toHaveBeenCalled();

    const queuedReport = await db.query.impact_conversion_reports.findFirst({
      where: eq(impact_conversion_reports.conversion_id, disposition.conversionId ?? ''),
    });
    expect(queuedReport).toEqual(
      expect.objectContaining({
        action_tracker_id: 71659,
        order_id: expect.stringMatching(/^inv_/),
        state: ImpactConversionReportState.Queued,
        request_payload: expect.objectContaining({
          ItemCategory1: 'kilo-pass-tier-49-monthly',
          ItemSubTotal1: '49.00',
        }),
      })
    );

    const reportSummary = await dispatchQueuedImpactConversionReports();
    expect(reportSummary).toEqual({ claimed: 1, delivered: 1, retried: 0, failed: 0 });
    expect(mockSendImpactConversionPayload).toHaveBeenCalledTimes(1);
    const report = await db.query.impact_conversion_reports.findFirst({
      where: eq(impact_conversion_reports.conversion_id, disposition.conversionId ?? ''),
    });
    expect(report?.state).toBe(ImpactConversionReportState.Delivered);
  });

  test('webhook processing leaves the conversion report queued for the cron outbox and deduplicates redeliveries', async () => {
    const referrer = await insertTestUser({ created_at: '2025-12-01T00:00:00.000Z' });
    const referee = await insertTestUser({ created_at: '2026-01-02T00:00:00.000Z' });
    const referralCode = await insertParticipant(referrer.id);
    await insertTouch({ userId: referee.id, type: 'referral', referralCode });
    const subscriptionId = await insertKiloPassSubscription({ userId: referee.id });
    const invoiceId = `inv_${randomUUID()}`;

    const first = await processInvoice({ refereeId: referee.id, subscriptionId, invoiceId });
    const second = await processPersonalKiloPassStripePaidConversion({
      userId: referee.id,
      kiloPassSubscriptionId: subscriptionId,
      sourcePaymentId: invoiceId,
      orderId: invoiceId,
      amount: 49,
      currencyCode: 'usd',
      itemCategory: 'kilo-pass-tier-49-monthly',
      itemName: 'Kilo Pass Tier 49 Monthly',
      sourceTier: KiloPassTier.Tier49,
      cadence: KiloPassCadence.Monthly,
      convertedAt: new Date('2026-01-03T00:00:00.000Z'),
    });

    expect(second.conversionId).toBe(first.conversionId);
    expect(mockSendImpactConversionPayload).not.toHaveBeenCalled();
    const queuedReports = await db
      .select()
      .from(impact_conversion_reports)
      .where(eq(impact_conversion_reports.conversion_id, first.conversionId ?? ''));
    expect(queuedReports).toEqual([
      expect.objectContaining({ state: ImpactConversionReportState.Queued }),
    ]);

    const summary = await dispatchQueuedImpactConversionReports();
    expect(summary).toEqual({ claimed: 1, delivered: 1, retried: 0, failed: 0 });
    expect(mockSendImpactConversionPayload).toHaveBeenCalledTimes(1);
  });

  test('affiliate sale-attributed before referral wins and is marked sale-attributed for Kilo Pass', async () => {
    const referrer = await insertTestUser();
    const referee = await insertTestUser({ created_at: '2026-01-02T00:00:00.000Z' });
    const referralCode = await insertParticipant(referrer.id);
    const affiliateTouchId = await insertTouch({
      userId: referee.id,
      type: 'affiliate',
      touchedAt: '2026-01-01T00:00:00.000Z',
      saleAttributedAt: '2026-01-01T00:30:00.000Z',
    });
    await insertTouch({
      userId: referee.id,
      type: 'referral',
      referralCode,
      touchedAt: '2026-01-01T01:00:00.000Z',
    });
    const subscriptionId = await insertKiloPassSubscription({ userId: referee.id });

    const disposition = await processInvoice({ refereeId: referee.id, subscriptionId });

    expect(disposition).toEqual(
      expect.objectContaining({
        shouldEnqueueAffiliateSale: true,
        winningTouchType: ImpactReferralWinningTouchType.Affiliate,
        disqualificationReason: 'referral_affiliate_won',
      })
    );
    const touch = await db.query.impact_attribution_touches.findFirst({
      where: eq(impact_attribution_touches.id, affiliateTouchId),
    });
    expect(new Date(touch?.sale_attributed_at ?? '').toISOString()).toBe(
      '2026-01-01T00:30:00.000Z'
    );
  });

  test('only affiliate attribution preserves affiliate SALE and creates no referral rewards', async () => {
    const referee = await insertTestUser({ created_at: '2026-01-02T00:00:00.000Z' });
    const affiliateTouchId = await insertTouch({ userId: referee.id, type: 'affiliate' });
    const subscriptionId = await insertKiloPassSubscription({ userId: referee.id });

    const disposition = await processInvoice({ refereeId: referee.id, subscriptionId });

    expect(disposition).toEqual(
      expect.objectContaining({
        shouldEnqueueAffiliateSale: true,
        winningTouchType: ImpactReferralWinningTouchType.Affiliate,
        disqualificationReason: 'referral_affiliate_won',
      })
    );
    expect(await db.select().from(impact_referral_rewards)).toHaveLength(0);
    const touch = await db.query.impact_attribution_touches.findFirst({
      where: eq(impact_attribution_touches.id, affiliateTouchId),
    });
    expect(new Date(touch?.sale_attributed_at ?? '').toISOString()).toBe(
      '2026-01-03T00:00:00.000Z'
    );
  });

  test('historical affiliate attribution without product-scoped touch preserves affiliate SALE', async () => {
    const referee = await insertTestUser({ created_at: '2026-01-02T00:00:00.000Z' });
    await db.insert(user_affiliate_attributions).values({
      user_id: referee.id,
      provider: 'impact',
      tracking_id: '',
    });
    const subscriptionId = await insertKiloPassSubscription({ userId: referee.id });

    const disposition = await processInvoice({ refereeId: referee.id, subscriptionId });

    expect(disposition).toEqual(
      expect.objectContaining({
        shouldEnqueueAffiliateSale: true,
        winningTouchType: ImpactReferralWinningTouchType.Affiliate,
        disqualificationReason: 'referral_affiliate_won',
      })
    );
    expect(await db.select().from(impact_referral_rewards)).toHaveLength(0);
  });

  test('concurrent deliveries of one invoice create a single conversion and keep the affiliate SALE', async () => {
    const referee = await insertTestUser({ created_at: '2026-01-02T00:00:00.000Z' });
    await db.insert(user_affiliate_attributions).values({
      user_id: referee.id,
      provider: 'impact',
      tracking_id: '',
    });
    const subscriptionId = await insertKiloPassSubscription({ userId: referee.id });
    const invoiceId = `inv_${randomUUID()}`;
    await seedCurrentIssuance(subscriptionId, invoiceId);

    const runConversion = () =>
      processPersonalKiloPassStripePaidConversion({
        userId: referee.id,
        kiloPassSubscriptionId: subscriptionId,
        sourcePaymentId: invoiceId,
        orderId: invoiceId,
        amount: 49,
        currencyCode: 'usd',
        itemCategory: 'kilo-pass-tier-49-monthly',
        itemName: 'Kilo Pass Tier 49 Monthly',
        itemSku: 'price_kilo_pass_49_monthly',
        sourceTier: KiloPassTier.Tier49,
        cadence: KiloPassCadence.Monthly,
        convertedAt: new Date('2026-01-03T00:00:00.000Z'),
      });

    const dispositions = await Promise.all([runConversion(), runConversion()]);

    expect(dispositions).toEqual([
      expect.objectContaining({
        shouldEnqueueAffiliateSale: true,
        winningTouchType: ImpactReferralWinningTouchType.Affiliate,
      }),
      expect.objectContaining({
        shouldEnqueueAffiliateSale: true,
        winningTouchType: ImpactReferralWinningTouchType.Affiliate,
      }),
    ]);
    const conversions = await db
      .select()
      .from(impact_referral_conversions)
      .where(eq(impact_referral_conversions.source_payment_id, invoiceId));
    expect(conversions).toHaveLength(1);
    expect(await db.select().from(impact_referral_rewards)).toHaveLength(0);
  });

  test('missing attribution and expired product-scoped touches suppress affiliate SALE reporting', async () => {
    const noTouchReferee = await insertTestUser({ created_at: '2026-01-02T00:00:00.000Z' });
    const noTouchSubscriptionId = await insertKiloPassSubscription({
      userId: noTouchReferee.id,
    });

    const noTouchDisposition = await processInvoice({
      refereeId: noTouchReferee.id,
      subscriptionId: noTouchSubscriptionId,
    });

    expect(noTouchDisposition).toEqual(
      expect.objectContaining({
        shouldEnqueueAffiliateSale: false,
        winningTouchType: ImpactReferralWinningTouchType.None,
        disqualificationReason: 'referral_no_valid_attribution',
      })
    );

    await cleanupDbForTest();
    const expiredAffiliateReferee = await insertTestUser({
      created_at: '2026-01-02T00:00:00.000Z',
    });
    await db.insert(user_affiliate_attributions).values({
      user_id: expiredAffiliateReferee.id,
      provider: 'impact',
      tracking_id: 'historical-affiliate-click',
    });
    await insertTouch({
      userId: expiredAffiliateReferee.id,
      type: 'affiliate',
      touchedAt: '2025-12-01T00:00:00.000Z',
    });
    await cleanupExpiredImpactAttributionTouches({ now: new Date('2026-02-10T00:00:00.000Z') });
    expect(await db.select().from(impact_attribution_touches)).toHaveLength(0);
    const expiredAffiliateSubscriptionId = await insertKiloPassSubscription({
      userId: expiredAffiliateReferee.id,
    });

    const expiredAffiliateDisposition = await processInvoice({
      refereeId: expiredAffiliateReferee.id,
      subscriptionId: expiredAffiliateSubscriptionId,
    });

    expect(expiredAffiliateDisposition).toEqual(
      expect.objectContaining({
        shouldEnqueueAffiliateSale: false,
        winningTouchType: ImpactReferralWinningTouchType.None,
        disqualificationReason: 'referral_no_valid_attribution',
      })
    );

    await cleanupDbForTest();
    const expiredReferralReferee = await insertTestUser({
      created_at: '2026-01-02T00:00:00.000Z',
    });
    await db.insert(user_affiliate_attributions).values({
      user_id: expiredReferralReferee.id,
      provider: 'impact',
      tracking_id: 'historical-affiliate-click',
    });
    await insertTouch({
      userId: expiredReferralReferee.id,
      type: 'referral',
      touchedAt: '2025-12-01T00:00:00.000Z',
    });
    const expiredReferralSubscriptionId = await insertKiloPassSubscription({
      userId: expiredReferralReferee.id,
    });

    const expiredReferralDisposition = await processInvoice({
      refereeId: expiredReferralReferee.id,
      subscriptionId: expiredReferralSubscriptionId,
    });

    expect(expiredReferralDisposition).toEqual(
      expect.objectContaining({
        shouldEnqueueAffiliateSale: false,
        winningTouchType: ImpactReferralWinningTouchType.None,
        disqualificationReason: 'referral_no_valid_attribution',
      })
    );
  });

  test('unaccepted expired touches do not suppress affiliate SALE before cleanup', async () => {
    const referee = await insertTestUser({ created_at: '2026-01-02T00:00:00.000Z' });
    await db.insert(user_affiliate_attributions).values({
      user_id: referee.id,
      provider: 'impact',
      tracking_id: '',
    });
    await insertTouch({
      userId: referee.id,
      type: 'affiliate',
      touchedAt: '2025-12-01T00:00:00.000Z',
      isTrackingValueAccepted: false,
    });

    const subscriptionId = await insertKiloPassSubscription({ userId: referee.id });
    const disposition = await processInvoice({ refereeId: referee.id, subscriptionId });

    expect(disposition).toEqual(
      expect.objectContaining({
        shouldEnqueueAffiliateSale: true,
        winningTouchType: ImpactReferralWinningTouchType.Affiliate,
        disqualificationReason: 'referral_affiliate_won',
      })
    );
  });

  test('cleanup of unaccepted expired touches does not create markers or suppress affiliate SALE', async () => {
    const referee = await insertTestUser({ created_at: '2026-01-02T00:00:00.000Z' });
    await db.insert(user_affiliate_attributions).values({
      user_id: referee.id,
      provider: 'impact',
      tracking_id: '',
    });
    await insertTouch({
      userId: referee.id,
      type: 'affiliate',
      touchedAt: '2025-12-01T00:00:00.000Z',
      isTrackingValueAccepted: false,
    });

    await cleanupExpiredImpactAttributionTouches({ now: new Date('2026-02-10T00:00:00.000Z') });

    expect(await db.select().from(impact_attribution_touches)).toHaveLength(0);
    expect(await db.select().from(impact_attribution_touch_markers)).toHaveLength(0);

    const subscriptionId = await insertKiloPassSubscription({ userId: referee.id });
    const disposition = await processInvoice({ refereeId: referee.id, subscriptionId });

    expect(disposition).toEqual(
      expect.objectContaining({
        shouldEnqueueAffiliateSale: true,
        winningTouchType: ImpactReferralWinningTouchType.Affiliate,
        disqualificationReason: 'referral_affiliate_won',
      })
    );
  });

  test('marker first touched after conversion does not suppress affiliate SALE', async () => {
    const referee = await insertTestUser({ created_at: '2026-01-02T00:00:00.000Z' });
    await db.insert(user_affiliate_attributions).values({
      user_id: referee.id,
      provider: 'impact',
      tracking_id: 'historical-affiliate-click',
    });
    await db.insert(impact_attribution_touch_markers).values({
      user_id: referee.id,
      product: ImpactReferralProduct.KiloPass,
      first_touched_at: '2026-01-04T00:00:00.000Z',
    });
    const subscriptionId = await insertKiloPassSubscription({ userId: referee.id });

    const disposition = await processInvoice({ refereeId: referee.id, subscriptionId });

    expect(disposition).toEqual(
      expect.objectContaining({
        shouldEnqueueAffiliateSale: true,
        winningTouchType: ImpactReferralWinningTouchType.Affiliate,
        disqualificationReason: 'referral_affiliate_won',
      })
    );
  });

  test('only referral attribution grants double-sided pending rewards', async () => {
    const referrer = await insertTestUser({ created_at: '2025-12-01T00:00:00.000Z' });
    const referee = await insertTestUser({ created_at: '2026-01-02T00:00:00.000Z' });
    const referralCode = await insertParticipant(referrer.id);
    await insertTouch({ userId: referee.id, type: 'referral', referralCode });
    const subscriptionId = await insertKiloPassSubscription({ userId: referee.id });

    const disposition = await processInvoice({ refereeId: referee.id, subscriptionId });

    expect(disposition).toEqual(
      expect.objectContaining({
        shouldEnqueueAffiliateSale: false,
        winningTouchType: ImpactReferralWinningTouchType.Referral,
        disqualificationReason: null,
      })
    );
    const rewards = await db
      .select()
      .from(impact_referral_rewards)
      .where(eq(impact_referral_rewards.conversion_id, disposition.conversionId ?? ''));
    expect(rewards).toHaveLength(2);
    expect(rewards).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ beneficiary_user_id: referee.id }),
        expect.objectContaining({ beneficiary_user_id: referrer.id }),
      ])
    );
  });

  test.each([
    [
      KiloPassWelcomePromoEligibilityReason.FingerprintPreviouslyClaimed,
      'referral_payment_fingerprint_previously_claimed',
    ],
    [
      KiloPassWelcomePromoEligibilityReason.SettlementUnresolved,
      'referral_payment_settlement_unresolved',
    ],
  ])('payment outcome %s does not grant referral rewards', async (reason, disqualification) => {
    const referrer = await insertTestUser({ created_at: '2025-12-01T00:00:00.000Z' });
    const referee = await insertTestUser({ created_at: '2026-01-02T00:00:00.000Z' });
    const referralCode = await insertParticipant(referrer.id);
    await insertTouch({ userId: referee.id, type: 'referral', referralCode });
    const subscriptionId = await insertKiloPassSubscription({ userId: referee.id });

    const disposition = await processInvoice({
      refereeId: referee.id,
      subscriptionId,
      welcomePromoEligibilityReason: reason,
    });

    expect(disposition).toEqual(
      expect.objectContaining({
        shouldEnqueueAffiliateSale: false,
        winningTouchType: ImpactReferralWinningTouchType.Referral,
        disqualificationReason: disqualification,
      })
    );
    expect(await db.select().from(impact_referral_rewards)).toHaveLength(0);
  });

  test.each(['renewal', 'prior_subscription', 'deleted_tombstone', 'self_referral'] as const)(
    '%s does not grant referral rewards',
    async scenario => {
      const referrer = await insertTestUser({ created_at: '2025-12-01T00:00:00.000Z' });
      const referee =
        scenario === 'self_referral'
          ? referrer
          : await insertTestUser({
              created_at: '2026-01-02T00:00:00.000Z',
              normalized_email: `${scenario}@example.com`,
            });
      const referralCode = await insertParticipant(referrer.id);
      await insertTouch({ userId: referee.id, type: 'referral', referralCode });
      const subscriptionId = await insertKiloPassSubscription({ userId: referee.id });
      if (scenario === 'renewal') {
        await db.insert(kilo_pass_issuances).values({
          kilo_pass_subscription_id: subscriptionId,
          issue_month: '2025-12-01',
          source: KiloPassIssuanceSource.StripeInvoice,
          stripe_invoice_id: `inv_prior_${randomUUID()}`,
        });
      }
      if (scenario === 'prior_subscription') {
        await insertKiloPassSubscription({ userId: referee.id });
      }
      if (scenario === 'deleted_tombstone') {
        await db.insert(deleted_user_email_tombstones).values({
          normalized_email_hash: '3c19ee1212333d8548ac77b54240971338dd8e4c3d5b6723b1c219666e74eac3',
        });
      }

      const disposition = await processInvoice({ refereeId: referee.id, subscriptionId });
      const rewards = await db.select().from(impact_referral_rewards);
      expect(rewards).toHaveLength(0);
      expect(disposition.winningTouchType).toBe(ImpactReferralWinningTouchType.Referral);
      expect(disposition.disqualificationReason).toMatch(/^referral_/);
    }
  );

  test('referrer cap limits only referrer reward and invoice retry is idempotent', async () => {
    const referrer = await insertTestUser({ created_at: '2025-12-01T00:00:00.000Z' });
    const referee = await insertTestUser({ created_at: '2026-01-02T00:00:00.000Z' });
    const referralCode = await insertParticipant(referrer.id);
    for (let i = 0; i < 5; i++) {
      const [conversion] = await db
        .insert(impact_referral_conversions)
        .values({
          product: ImpactReferralProduct.KiloPass,
          referee_user_id: referee.id,
          referrer_user_id: referrer.id,
          winning_touch_type: ImpactReferralWinningTouchType.Referral,
          payment_provider: ImpactReferralPaymentProvider.Stripe,
          source_payment_id: `seed_inv_${i}`,
          qualified: true,
          converted_at: '2025-12-15T00:00:00.000Z',
        })
        .returning({ id: impact_referral_conversions.id });
      if (!conversion) throw new Error('seed conversion missing');
      await db.insert(impact_referral_reward_decisions).values({
        product: ImpactReferralProduct.KiloPass,
        conversion_id: conversion.id,
        beneficiary_user_id: referrer.id,
        beneficiary_role: ImpactReferralBeneficiaryRole.Referrer,
        outcome: ImpactReferralDecisionOutcome.Granted,
        reward_kind: ImpactReferralRewardKind.KiloPassBonus,
        months_granted: 0,
      });
    }
    await insertTouch({ userId: referee.id, type: 'referral', referralCode });
    const subscriptionId = await insertKiloPassSubscription({ userId: referee.id });
    const invoiceId = `inv_${randomUUID()}`;

    const first = await processInvoice({ refereeId: referee.id, subscriptionId, invoiceId });
    const second = await processPersonalKiloPassStripePaidConversion({
      userId: referee.id,
      kiloPassSubscriptionId: subscriptionId,
      sourcePaymentId: invoiceId,
      orderId: invoiceId,
      amount: 49,
      currencyCode: 'usd',
      itemCategory: 'kilo-pass-tier-49-monthly',
      itemName: 'Kilo Pass Tier 49 Monthly',
      sourceTier: KiloPassTier.Tier49,
      cadence: KiloPassCadence.Monthly,
      convertedAt: new Date('2026-01-03T00:00:00.000Z'),
    });

    expect(second.conversionId).toBe(first.conversionId);
    const decisions = await db
      .select()
      .from(impact_referral_reward_decisions)
      .where(eq(impact_referral_reward_decisions.conversion_id, first.conversionId ?? ''));
    expect(decisions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          beneficiary_role: ImpactReferralBeneficiaryRole.Referee,
          outcome: ImpactReferralDecisionOutcome.Granted,
        }),
        expect.objectContaining({
          beneficiary_role: ImpactReferralBeneficiaryRole.Referrer,
          outcome: ImpactReferralDecisionOutcome.CapLimited,
        }),
      ])
    );
    const rewards = await db
      .select()
      .from(impact_referral_rewards)
      .where(eq(impact_referral_rewards.conversion_id, first.conversionId ?? ''));
    expect(rewards).toHaveLength(1);
    expect(rewards[0]?.beneficiary_user_id).toBe(referee.id);
    expect(mockSendImpactConversionPayload).not.toHaveBeenCalled();
    const queuedReports = await db
      .select()
      .from(impact_conversion_reports)
      .where(eq(impact_conversion_reports.conversion_id, first.conversionId ?? ''));
    expect(queuedReports).toEqual([
      expect.objectContaining({ state: ImpactConversionReportState.Queued }),
    ]);

    const reportSummary = await dispatchQueuedImpactConversionReports();
    expect(reportSummary).toEqual({ claimed: 1, delivered: 1, retried: 0, failed: 0 });
    expect(mockSendImpactConversionPayload).toHaveBeenCalledTimes(1);
  });

  test('missing configuration fails closed and Impact network failures leave retryable reports', async () => {
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const referrer = await insertTestUser({ created_at: '2025-12-01T00:00:00.000Z' });
    const missingConfigReferee = await insertTestUser({ created_at: '2026-01-02T00:00:00.000Z' });
    const referralCode = await insertParticipant(referrer.id);
    await insertTouch({ userId: missingConfigReferee.id, type: 'referral', referralCode });
    const missingConfigSubscriptionId = await insertKiloPassSubscription({
      userId: missingConfigReferee.id,
    });
    mockIsImpactAdvocateConfigured.mockReturnValue(false);

    const missingConfigDisposition = await processInvoice({
      refereeId: missingConfigReferee.id,
      subscriptionId: missingConfigSubscriptionId,
    });

    expect(missingConfigDisposition.disqualificationReason).toBe('referral_missing_configuration');
    expect(await db.select().from(impact_referral_rewards)).toHaveLength(0);
    const failedReport = await db.query.impact_conversion_reports.findFirst({
      where: eq(
        impact_conversion_reports.conversion_id,
        missingConfigDisposition.conversionId ?? ''
      ),
    });
    expect(failedReport?.state).toBe(ImpactConversionReportState.Failed);
    consoleErrorSpy.mockRestore();

    await cleanupDbForTest();
    mockIsImpactAdvocateConfigured.mockReturnValue(true);
    mockSendImpactConversionPayload.mockResolvedValue({
      ok: false,
      failureKind: 'network',
      error: 'network down',
    });
    const retryReferrer = await insertTestUser({ created_at: '2025-12-01T00:00:00.000Z' });
    const retryReferee = await insertTestUser({ created_at: '2026-01-02T00:00:00.000Z' });
    const retryReferralCode = await insertParticipant(retryReferrer.id);
    await insertTouch({
      userId: retryReferee.id,
      type: 'referral',
      referralCode: retryReferralCode,
    });
    const retrySubscriptionId = await insertKiloPassSubscription({ userId: retryReferee.id });

    const retryDisposition = await processInvoice({
      refereeId: retryReferee.id,
      subscriptionId: retrySubscriptionId,
    });

    const queuedRetryReport = await db.query.impact_conversion_reports.findFirst({
      where: eq(impact_conversion_reports.conversion_id, retryDisposition.conversionId ?? ''),
    });
    expect(queuedRetryReport?.state).toBe(ImpactConversionReportState.Queued);
    expect(mockSendImpactConversionPayload).not.toHaveBeenCalled();

    const reportSummary = await dispatchQueuedImpactConversionReports();
    expect(reportSummary).toEqual({ claimed: 1, delivered: 0, retried: 1, failed: 0 });
    const retryReport = await db.query.impact_conversion_reports.findFirst({
      where: eq(impact_conversion_reports.conversion_id, retryDisposition.conversionId ?? ''),
    });
    expect(retryReport?.state).toBe(ImpactConversionReportState.Retrying);
    expect(await db.select().from(impact_referral_rewards)).toHaveLength(2);
  });

  test('redemption dispatcher backfills missing Kilo Pass reward redemption rows', async () => {
    const { rewardIds } = await seedKiloPassReferralRewardsForAdversePayment({
      statuses: [ImpactReferralRewardStatus.Pending, ImpactReferralRewardStatus.Earned],
    });

    expect(await db.select().from(impact_advocate_reward_redemptions)).toHaveLength(0);

    const summary = await dispatchQueuedImpactAdvocateRewardRedemptions();

    expect(summary).toEqual({ claimed: 2, redeemed: 2, retried: 0, failed: 0 });
    const redemptions = await db.select().from(impact_advocate_reward_redemptions);
    expect(redemptions).toEqual(
      expect.arrayContaining(
        rewardIds.map(rewardId =>
          expect.objectContaining({
            reward_id: rewardId,
            state: 'redeemed',
            request_payload: expect.objectContaining({
              programKey: ImpactAdvocateProgramKey.KiloPass,
              redemption: { amount: 24.5, unit: 'Kilo Pass Bonus Credits' },
            }),
          })
        )
      )
    );
  });

  test('queued reward redemptions stop when the linked reward is no longer redeemable', async () => {
    const blockedStatuses: ImpactReferralRewardStatus[] = [
      ImpactReferralRewardStatus.Canceled,
      ImpactReferralRewardStatus.Expired,
      ImpactReferralRewardStatus.ReviewRequired,
      ImpactReferralRewardStatus.Reversed,
    ];
    const queued: Array<{ rewardId: string; status: ImpactReferralRewardStatus }> = [];

    for (const status of blockedStatuses) {
      const { rewardIds } = await seedKiloPassReferralRewardsForAdversePayment({
        statuses: [ImpactReferralRewardStatus.Pending],
      });
      const rewardId = rewardIds[0];
      if (!rewardId) throw new Error('Missing seeded reward');
      await queueImpactAdvocateRewardRedemption({ rewardId, database: db });
      await db
        .update(impact_referral_rewards)
        .set({ status })
        .where(eq(impact_referral_rewards.id, rewardId));
      await db
        .update(impact_advocate_reward_redemptions)
        .set({ response_status_code: 503 })
        .where(eq(impact_advocate_reward_redemptions.reward_id, rewardId));
      queued.push({ rewardId, status });
    }

    const summary = await dispatchQueuedImpactAdvocateRewardRedemptions();

    expect(summary).toEqual({ claimed: 4, redeemed: 0, retried: 0, failed: 4 });
    expect(mockSendImpactAdvocateRewardLookupPayload).not.toHaveBeenCalled();
    expect(mockSendImpactAdvocateRewardRedemptionPayload).not.toHaveBeenCalled();

    const redemptions = await db.select().from(impact_advocate_reward_redemptions);
    expect(redemptions).toHaveLength(4);
    for (const entry of queued) {
      expect(redemptions).toContainEqual(
        expect.objectContaining({
          reward_id: entry.rewardId,
          state: ImpactAdvocateRewardRedemptionState.Failed,
          next_retry_at: null,
          response_status_code: null,
          redeem_response_payload: {
            error: 'referral_reward_not_redeemable',
            rewardStatus: entry.status,
          },
        })
      );
      expect(mockCaptureMessage).toHaveBeenCalledWith(
        'impact_advocate_reward_redeem_stopped_by_local_state',
        expect.objectContaining({
          level: 'error',
          tags: { source: 'impact_advocate_reward_redemption_blocked' },
          extra: {
            args: [
              expect.objectContaining({
                rewardId: entry.rewardId,
                rewardStatus: entry.status,
              }),
            ],
          },
        })
      );
    }
    expect(mockCaptureMessage).toHaveBeenCalledTimes(4);
    expect(JSON.stringify(mockCaptureMessage.mock.calls)).not.toContain('@example.com');

    const retrySummary = await dispatchQueuedImpactAdvocateRewardRedemptions();

    expect(retrySummary).toEqual({ claimed: 0, redeemed: 0, retried: 0, failed: 0 });
    expect(mockSendImpactAdvocateRewardLookupPayload).not.toHaveBeenCalled();
    expect(mockCaptureMessage).toHaveBeenCalledTimes(4);
  });

  test('an applied reward redemption reaches Impact', async () => {
    const { rewardIds } = await seedKiloPassReferralRewardsForAdversePayment({
      statuses: [ImpactReferralRewardStatus.Applied],
    });
    const rewardId = rewardIds[0];
    if (!rewardId) throw new Error('Missing seeded reward');
    await queueImpactAdvocateRewardRedemption({ rewardId, database: db });

    const summary = await dispatchQueuedImpactAdvocateRewardRedemptions();

    expect(summary).toEqual({ claimed: 1, redeemed: 1, retried: 0, failed: 0 });
    expect(mockSendImpactAdvocateRewardRedemptionPayload).toHaveBeenCalledWith(
      { rewardId: 'impact-kilo-pass-reward', amount: 24.5, unit: 'Kilo Pass Bonus Credits' },
      { programKey: ImpactAdvocateProgramKey.KiloPass }
    );
  });

  test('excludes a persisted Impact reward on a backoff sibling row for the same advocate', async () => {
    const first = await seedKiloPassReferralRewardsForAdversePayment({
      statuses: [ImpactReferralRewardStatus.Pending],
    });
    const firstRewardId = first.rewardIds[0];
    if (!firstRewardId) throw new Error('Missing first seeded reward');
    const [firstReward] = await db
      .select({
        beneficiaryUserId: impact_referral_rewards.beneficiary_user_id,
        conversionId: impact_referral_rewards.conversion_id,
      })
      .from(impact_referral_rewards)
      .where(eq(impact_referral_rewards.id, firstRewardId));
    if (!firstReward) throw new Error('Missing first reward row');

    const [secondDecision] = await db
      .insert(impact_referral_reward_decisions)
      .values({
        product: ImpactReferralProduct.KiloPass,
        conversion_id: firstReward.conversionId,
        beneficiary_user_id: firstReward.beneficiaryUserId,
        beneficiary_role: ImpactReferralBeneficiaryRole.Referrer,
        outcome: ImpactReferralDecisionOutcome.Granted,
        reward_kind: ImpactReferralRewardKind.KiloPassBonus,
        months_granted: 0,
        reward_percent: 0.5,
        source_tier: KiloPassTier.Tier49,
        reward_amount_usd: 24.5,
      })
      .returning({ id: impact_referral_reward_decisions.id });
    if (!secondDecision) throw new Error('Missing second decision');

    const [secondReward] = await db
      .insert(impact_referral_rewards)
      .values({
        product: ImpactReferralProduct.KiloPass,
        conversion_id: firstReward.conversionId,
        decision_id: secondDecision.id,
        beneficiary_user_id: firstReward.beneficiaryUserId,
        beneficiary_role: ImpactReferralBeneficiaryRole.Referrer,
        reward_kind: ImpactReferralRewardKind.KiloPassBonus,
        months_granted: 0,
        reward_percent: 0.5,
        source_tier: KiloPassTier.Tier49,
        reward_amount_usd: 24.5,
        status: ImpactReferralRewardStatus.Pending,
        earned_at: '2026-01-03T00:00:00.000Z',
        expires_at: '2027-01-03T00:00:00.000Z',
      })
      .returning({ id: impact_referral_rewards.id });
    if (!secondReward) throw new Error('Missing second reward');

    await queueImpactAdvocateRewardRedemption({ rewardId: firstRewardId, database: db });
    await queueImpactAdvocateRewardRedemption({ rewardId: secondReward.id, database: db });
    await db
      .update(impact_advocate_reward_redemptions)
      .set({
        state: ImpactAdvocateRewardRedemptionState.Retrying,
        impact_reward_id: 'impact-backoff-reserved',
        next_retry_at: '2099-01-01T00:00:00.000Z',
      })
      .where(eq(impact_advocate_reward_redemptions.reward_id, firstRewardId));

    mockSendImpactAdvocateRewardLookupPayload.mockResolvedValue({
      ok: true,
      statusCode: 200,
      rewards: [
        {
          id: 'impact-backoff-reserved',
          type: 'CREDIT',
          status: 'AVAILABLE',
          amount: 24.5,
          unit: 'Kilo Pass Bonus Credits',
        },
        {
          id: 'impact-fresh-sibling',
          type: 'CREDIT',
          status: 'AVAILABLE',
          amount: 24.5,
          unit: 'Kilo Pass Bonus Credits',
        },
      ],
      responseBody: '{"rewards":[]}',
    });

    const summary = await dispatchQueuedImpactAdvocateRewardRedemptions();

    expect(summary).toEqual({ claimed: 1, redeemed: 1, retried: 0, failed: 0 });
    expect(mockSendImpactAdvocateRewardRedemptionPayload).toHaveBeenCalledTimes(1);
    expect(mockSendImpactAdvocateRewardRedemptionPayload).toHaveBeenCalledWith(
      { rewardId: 'impact-fresh-sibling', amount: 24.5, unit: 'Kilo Pass Bonus Credits' },
      { programKey: ImpactAdvocateProgramKey.KiloPass }
    );

    const redemptions = await db.select().from(impact_advocate_reward_redemptions);
    expect(redemptions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          reward_id: firstRewardId,
          state: ImpactAdvocateRewardRedemptionState.Retrying,
          impact_reward_id: 'impact-backoff-reserved',
        }),
        expect.objectContaining({
          reward_id: secondReward.id,
          state: ImpactAdvocateRewardRedemptionState.Redeemed,
          impact_reward_id: 'impact-fresh-sibling',
        }),
      ])
    );
  });

  test('serializes concurrent dispatch batches for the same advocate across distinct and single available rewards', async () => {
    const seedTwoSiblingRedemptions = async () => {
      const first = await seedKiloPassReferralRewardsForAdversePayment({
        statuses: [ImpactReferralRewardStatus.Pending],
      });
      const firstRewardId = first.rewardIds[0];
      if (!firstRewardId) throw new Error('Missing first seeded reward');
      const [firstReward] = await db
        .select({
          beneficiaryUserId: impact_referral_rewards.beneficiary_user_id,
          conversionId: impact_referral_rewards.conversion_id,
        })
        .from(impact_referral_rewards)
        .where(eq(impact_referral_rewards.id, firstRewardId));
      if (!firstReward) throw new Error('Missing first reward row');

      const [secondDecision] = await db
        .insert(impact_referral_reward_decisions)
        .values({
          product: ImpactReferralProduct.KiloPass,
          conversion_id: firstReward.conversionId,
          beneficiary_user_id: firstReward.beneficiaryUserId,
          beneficiary_role: ImpactReferralBeneficiaryRole.Referrer,
          outcome: ImpactReferralDecisionOutcome.Granted,
          reward_kind: ImpactReferralRewardKind.KiloPassBonus,
          months_granted: 0,
          reward_percent: 0.5,
          source_tier: KiloPassTier.Tier49,
          reward_amount_usd: 24.5,
        })
        .returning({ id: impact_referral_reward_decisions.id });
      if (!secondDecision) throw new Error('Missing second decision');

      const [secondReward] = await db
        .insert(impact_referral_rewards)
        .values({
          product: ImpactReferralProduct.KiloPass,
          conversion_id: firstReward.conversionId,
          decision_id: secondDecision.id,
          beneficiary_user_id: firstReward.beneficiaryUserId,
          beneficiary_role: ImpactReferralBeneficiaryRole.Referrer,
          reward_kind: ImpactReferralRewardKind.KiloPassBonus,
          months_granted: 0,
          reward_percent: 0.5,
          source_tier: KiloPassTier.Tier49,
          reward_amount_usd: 24.5,
          status: ImpactReferralRewardStatus.Pending,
          earned_at: '2026-01-03T00:00:00.000Z',
          expires_at: '2027-01-03T00:00:00.000Z',
        })
        .returning({ id: impact_referral_rewards.id });
      if (!secondReward) throw new Error('Missing second reward');

      await queueImpactAdvocateRewardRedemption({ rewardId: firstRewardId, database: db });
      await queueImpactAdvocateRewardRedemption({ rewardId: secondReward.id, database: db });
      return [firstRewardId, secondReward.id] as const;
    };

    // Case 1: Two concurrent limit:1 batches select distinct Impact rewards.
    await seedTwoSiblingRedemptions();
    let distinctLookupCount = 0;
    let releaseDistinctLookup: () => void = () => undefined;
    const distinctLookupBarrier = new Promise<void>(resolve => {
      releaseDistinctLookup = resolve;
    });
    mockSendImpactAdvocateRewardLookupPayload.mockImplementation(async () => {
      distinctLookupCount += 1;
      if (distinctLookupCount === 2) releaseDistinctLookup();
      await distinctLookupBarrier;
      return {
        ok: true,
        statusCode: 200,
        rewards: [
          {
            id: 'impact-concurrent-1',
            type: 'CREDIT',
            status: 'AVAILABLE',
            amount: 24.5,
            unit: 'Kilo Pass Bonus Credits',
          },
          {
            id: 'impact-concurrent-2',
            type: 'CREDIT',
            status: 'AVAILABLE',
            amount: 24.5,
            unit: 'Kilo Pass Bonus Credits',
          },
        ],
        responseBody: '{"rewards":[]}',
      };
    });

    const distinctSummaries = await Promise.all([
      dispatchQueuedImpactAdvocateRewardRedemptions({ limit: 1 }),
      dispatchQueuedImpactAdvocateRewardRedemptions({ limit: 1 }),
    ]);

    expect(distinctSummaries).toEqual([
      { claimed: 1, redeemed: 1, retried: 0, failed: 0 },
      { claimed: 1, redeemed: 1, retried: 0, failed: 0 },
    ]);
    const distinctRedeemedIds = mockSendImpactAdvocateRewardRedemptionPayload.mock.calls
      .map(([payload]) => payload.rewardId)
      .sort();
    expect(distinctRedeemedIds).toEqual(['impact-concurrent-1', 'impact-concurrent-2']);
    const distinctRows = await db.select().from(impact_advocate_reward_redemptions);
    expect(distinctRows.map(row => row.impact_reward_id).sort()).toEqual([
      'impact-concurrent-1',
      'impact-concurrent-2',
    ]);

    // Case 2: When only one Impact reward exists, the second concurrent batch
    // retries instead of double-redeeming or permanently failing.
    await cleanupDbForTest();
    mockSendImpactAdvocateRewardRedemptionPayload.mockClear();
    await seedTwoSiblingRedemptions();
    let singleLookupCount = 0;
    let releaseSingleLookup: () => void = () => undefined;
    const singleLookupBarrier = new Promise<void>(resolve => {
      releaseSingleLookup = resolve;
    });
    mockSendImpactAdvocateRewardLookupPayload.mockImplementation(async () => {
      singleLookupCount += 1;
      if (singleLookupCount === 2) releaseSingleLookup();
      await singleLookupBarrier;
      return {
        ok: true,
        statusCode: 200,
        rewards: [
          {
            id: 'impact-single-only',
            type: 'CREDIT',
            status: 'AVAILABLE',
            amount: 24.5,
            unit: 'Kilo Pass Bonus Credits',
          },
        ],
        responseBody: '{"rewards":[]}',
      };
    });

    const singleSummaries = await Promise.all([
      dispatchQueuedImpactAdvocateRewardRedemptions({ limit: 1 }),
      dispatchQueuedImpactAdvocateRewardRedemptions({ limit: 1 }),
    ]);

    expect(singleSummaries.map(s => s.redeemed).sort()).toEqual([0, 1]);
    expect(singleSummaries.map(s => s.retried).sort()).toEqual([0, 1]);
    expect(singleSummaries.map(s => s.failed)).toEqual([0, 0]);
    expect(mockSendImpactAdvocateRewardRedemptionPayload).toHaveBeenCalledTimes(1);
    expect(mockSendImpactAdvocateRewardRedemptionPayload).toHaveBeenCalledWith(
      { rewardId: 'impact-single-only', amount: 24.5, unit: 'Kilo Pass Bonus Credits' },
      { programKey: ImpactAdvocateProgramKey.KiloPass }
    );
    const singleRows = await db.select().from(impact_advocate_reward_redemptions);
    expect(singleRows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          state: ImpactAdvocateRewardRedemptionState.Redeemed,
          impact_reward_id: 'impact-single-only',
        }),
        expect.objectContaining({
          state: ImpactAdvocateRewardRedemptionState.Retrying,
          impact_reward_id: null,
          lookup_response_payload: expect.objectContaining({
            error: 'impact_reward_not_found',
          }),
        }),
      ])
    );
  });

  test('a redemption whose reward row is gone fails without an Impact call', async () => {
    const { rewardIds } = await seedKiloPassReferralRewardsForAdversePayment({
      statuses: [ImpactReferralRewardStatus.Pending],
    });
    const rewardId = rewardIds[0];
    if (!rewardId) throw new Error('Missing seeded reward');
    await queueImpactAdvocateRewardRedemption({ rewardId, database: db });
    await db.transaction(async tx => {
      await tx.execute(sql`SET LOCAL session_replication_role = replica`);
      await tx.delete(impact_referral_rewards).where(eq(impact_referral_rewards.id, rewardId));
    });

    const summary = await dispatchQueuedImpactAdvocateRewardRedemptions();

    expect(summary).toEqual({ claimed: 1, redeemed: 0, retried: 0, failed: 1 });
    expect(mockSendImpactAdvocateRewardLookupPayload).not.toHaveBeenCalled();
    const [redemption] = await db.select().from(impact_advocate_reward_redemptions);
    expect(redemption).toEqual(
      expect.objectContaining({
        reward_id: rewardId,
        state: ImpactAdvocateRewardRedemptionState.Failed,
        response_status_code: null,
        redeem_response_payload: { error: 'referral_reward_not_found', rewardStatus: null },
      })
    );
    expect(mockCaptureMessage).toHaveBeenCalledTimes(1);
    expect(mockCaptureMessage).toHaveBeenCalledWith(
      'impact_advocate_reward_redeem_stopped_by_local_state',
      expect.objectContaining({
        level: 'error',
        tags: { source: 'impact_advocate_reward_redemption_blocked' },
        extra: {
          args: [expect.objectContaining({ rewardId, rewardStatus: null })],
        },
      })
    );
  });

  test('expires stale pending and earned Kilo Pass referral rewards independently of issuance', async () => {
    const { rewardIds } = await seedKiloPassReferralRewardsForAdversePayment({
      statuses: [ImpactReferralRewardStatus.Pending, ImpactReferralRewardStatus.Earned],
    });
    await db
      .update(impact_referral_rewards)
      .set({ expires_at: '2026-01-02T00:00:00.000Z' })
      .where(eq(impact_referral_rewards.id, rewardIds[0] ?? ''));
    await db
      .update(impact_referral_rewards)
      .set({ expires_at: '2026-01-02T00:00:00.000Z' })
      .where(eq(impact_referral_rewards.id, rewardIds[1] ?? ''));

    const firstSummary = await expirePendingKiloPassReferralRewards({
      now: new Date('2026-01-03T00:00:00.000Z'),
    });
    const retrySummary = await expirePendingKiloPassReferralRewards({
      now: new Date('2026-01-03T00:00:00.000Z'),
    });

    expect(firstSummary).toEqual({ expiredRewards: 2 });
    expect(retrySummary).toEqual({ expiredRewards: 0 });
    const rewards = await db
      .select({
        status: impact_referral_rewards.status,
        reviewReason: impact_referral_rewards.review_reason,
        reversedAt: impact_referral_rewards.reversed_at,
      })
      .from(impact_referral_rewards);
    expect(
      rewards.map(reward => ({
        ...reward,
        reversedAt: new Date(reward.reversedAt ?? '').toISOString(),
      }))
    ).toEqual([
      {
        status: ImpactReferralRewardStatus.Expired,
        reviewReason: 'expired_kilo_pass_referral_reward',
        reversedAt: '2026-01-03T00:00:00.000Z',
      },
      {
        status: ImpactReferralRewardStatus.Expired,
        reviewReason: 'expired_kilo_pass_referral_reward',
        reversedAt: '2026-01-03T00:00:00.000Z',
      },
    ]);
  });

  test('adverse Stripe payment cancels pending and earned Kilo Pass referral rewards idempotently', async () => {
    const { invoiceId, conversionId } = await seedKiloPassReferralRewardsForAdversePayment({
      statuses: [ImpactReferralRewardStatus.Pending, ImpactReferralRewardStatus.Earned],
    });

    const firstSummary = await markPersonalKiloPassReferralPaymentAdverse({
      sourcePaymentId: invoiceId,
      reason: 'refund',
      occurredAt: new Date('2026-01-10T00:00:00.000Z'),
    });

    expect(firstSummary).toEqual({
      conversionId,
      canceledRewards: 2,
      reviewRequiredRewards: 0,
    });
    expect(mockCaptureMessage).not.toHaveBeenCalled();
    const rewardsAfterFirst = await db
      .select({
        status: impact_referral_rewards.status,
        reviewReason: impact_referral_rewards.review_reason,
        reversedAt: impact_referral_rewards.reversed_at,
      })
      .from(impact_referral_rewards)
      .where(eq(impact_referral_rewards.conversion_id, conversionId));
    expect(
      rewardsAfterFirst.map(reward => ({
        ...reward,
        reversedAt: new Date(reward.reversedAt ?? '').toISOString(),
      }))
    ).toEqual([
      {
        status: ImpactReferralRewardStatus.Canceled,
        reviewReason: 'referral_payment_refund',
        reversedAt: '2026-01-10T00:00:00.000Z',
      },
      {
        status: ImpactReferralRewardStatus.Canceled,
        reviewReason: 'referral_payment_refund',
        reversedAt: '2026-01-10T00:00:00.000Z',
      },
    ]);

    const retrySummary = await markPersonalKiloPassReferralPaymentAdverse({
      sourcePaymentId: invoiceId,
      reason: 'refund',
      occurredAt: new Date('2026-01-10T00:00:00.000Z'),
    });

    expect(retrySummary).toEqual({
      conversionId,
      canceledRewards: 0,
      reviewRequiredRewards: 0,
    });
  });

  test('adverse Stripe dispute moves applied Kilo Pass referral rewards to support review without clawback', async () => {
    const { invoiceId, conversionId, rewardIds } =
      await seedKiloPassReferralRewardsForAdversePayment({
        statuses: [ImpactReferralRewardStatus.Applied],
      });

    const summary = await markPersonalKiloPassReferralPaymentAdverse({
      sourcePaymentId: invoiceId,
      reason: 'chargeback',
      occurredAt: new Date('2026-01-12T00:00:00.000Z'),
    });

    expect(summary).toEqual({
      conversionId,
      canceledRewards: 0,
      reviewRequiredRewards: 1,
    });
    const reward = await db.query.impact_referral_rewards.findFirst({
      where: eq(impact_referral_rewards.id, rewardIds[0] ?? ''),
    });
    expect(reward).toEqual(
      expect.objectContaining({
        status: ImpactReferralRewardStatus.ReviewRequired,
        review_reason: 'referral_payment_chargeback',
      })
    );
    expect(new Date(reward?.reversed_at ?? '').toISOString()).toBe('2026-01-12T00:00:00.000Z');
    expect(new Date(reward?.applied_at ?? '').toISOString()).toBe('2026-02-01T00:00:00.000Z');
  });

  test('adverse Stripe payment resolves mixed rewards with one conditional update', async () => {
    const { invoiceId, conversionId, rewardIds } =
      await seedKiloPassReferralRewardsForAdversePayment({
        statuses: [ImpactReferralRewardStatus.Pending, ImpactReferralRewardStatus.Applied],
      });

    const originalTransaction = db.transaction.bind(db);
    let rewardUpdateCount = 0;
    const transactionSpy = jest.spyOn(db, 'transaction').mockImplementationOnce(async run => {
      return originalTransaction(tx =>
        run(
          new Proxy(tx, {
            get(target, prop) {
              if (prop === 'update') {
                return (...args: Parameters<typeof target.update>) => {
                  rewardUpdateCount += 1;
                  return target.update(...args);
                };
              }
              const value = Reflect.get(target, prop, target);
              return typeof value === 'function' ? value.bind(target) : value;
            },
          })
        )
      );
    });

    try {
      const summary = await markPersonalKiloPassReferralPaymentAdverse({
        sourcePaymentId: invoiceId,
        reason: 'chargeback',
        occurredAt: new Date('2026-01-12T00:00:00.000Z'),
      });

      expect(rewardUpdateCount).toBe(1);
      expect(summary).toEqual({
        conversionId,
        canceledRewards: 1,
        reviewRequiredRewards: 1,
      });

      const rewards = await db
        .select()
        .from(impact_referral_rewards)
        .where(eq(impact_referral_rewards.conversion_id, conversionId));
      expect(
        rewards.map(reward => ({
          id: reward.id,
          status: reward.status,
          reviewReason: reward.review_reason,
          reversedAt: new Date(reward.reversed_at ?? '').toISOString(),
          appliedAt: reward.applied_at ? new Date(reward.applied_at).toISOString() : null,
        }))
      ).toEqual(
        expect.arrayContaining([
          {
            id: rewardIds[0],
            status: ImpactReferralRewardStatus.Canceled,
            reviewReason: 'referral_payment_chargeback',
            reversedAt: '2026-01-12T00:00:00.000Z',
            appliedAt: null,
          },
          {
            id: rewardIds[1],
            status: ImpactReferralRewardStatus.ReviewRequired,
            reviewReason: 'referral_payment_chargeback',
            reversedAt: '2026-01-12T00:00:00.000Z',
            appliedAt: '2026-02-01T00:00:00.000Z',
          },
        ])
      );
    } finally {
      transactionSpy.mockRestore();
    }
  });

  test('adverse Stripe dispute reports applied referral rewards with identifiers only', async () => {
    const { invoiceId, conversionId, rewardIds } =
      await seedKiloPassReferralRewardsForAdversePayment({
        statuses: [ImpactReferralRewardStatus.Applied, ImpactReferralRewardStatus.Applied],
      });

    const summary = await markPersonalKiloPassReferralPaymentAdverse({
      sourcePaymentId: invoiceId,
      reason: 'chargeback',
      occurredAt: new Date('2026-01-12T00:00:00.000Z'),
    });

    expect(summary).toEqual({
      conversionId,
      canceledRewards: 0,
      reviewRequiredRewards: 2,
    });
    expect(mockCaptureMessage).toHaveBeenCalledTimes(1);
    expect(mockCaptureMessage).toHaveBeenCalledWith(
      'kilo_pass_referral_applied_rewards_need_review',
      expect.objectContaining({
        level: 'error',
        tags: { source: 'impact_referral_adverse_payment_applied_rewards' },
        extra: {
          args: [
            expect.objectContaining({
              conversionId,
              rewardIds: expect.arrayContaining(rewardIds),
              sourcePaymentId: invoiceId,
              paymentProvider: ImpactReferralPaymentProvider.Stripe,
              reason: 'chargeback',
            }),
          ],
        },
      })
    );
    const reported = JSON.stringify(mockCaptureMessage.mock.calls);
    expect(reported).not.toContain('@example.com');
    expect(reported).not.toContain('24.5');

    await markPersonalKiloPassReferralPaymentAdverse({
      sourcePaymentId: invoiceId,
      reason: 'chargeback',
      occurredAt: new Date('2026-01-13T00:00:00.000Z'),
    });

    expect(mockCaptureMessage).toHaveBeenCalledTimes(1);
  });

  test('Kilo Pass adverse payment lookup is scoped to Stripe invoice conversion identity', async () => {
    await seedKiloPassReferralRewardsForAdversePayment({
      invoiceId: 'shared-payment-id',
      statuses: [ImpactReferralRewardStatus.Pending],
    });
    const otherUser = await insertTestUser();
    const [creditsConversion] = await db
      .insert(impact_referral_conversions)
      .values({
        product: ImpactReferralProduct.KiloPass,
        referee_user_id: otherUser.id,
        winning_touch_type: ImpactReferralWinningTouchType.Referral,
        payment_provider: ImpactReferralPaymentProvider.Credits,
        source_payment_id: 'shared-payment-id',
        qualified: true,
        converted_at: '2026-01-03T00:00:00.000Z',
      })
      .returning({ id: impact_referral_conversions.id });

    const summary = await markPersonalKiloPassReferralPaymentAdverse({
      sourcePaymentId: 'shared-payment-id',
      reason: 'fraud',
      occurredAt: new Date('2026-01-14T00:00:00.000Z'),
    });

    expect(summary.conversionId).not.toBe(creditsConversion?.id);
    const rewards = await db.select().from(impact_referral_rewards);
    expect(rewards).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          status: ImpactReferralRewardStatus.Canceled,
          review_reason: 'referral_payment_fraud',
        }),
      ])
    );
  });

  test('annual invoices are ineligible for referral rewards', async () => {
    const referrer = await insertTestUser({ created_at: '2025-12-01T00:00:00.000Z' });
    const referee = await insertTestUser({ created_at: '2026-01-02T00:00:00.000Z' });
    const referralCode = await insertParticipant(referrer.id);
    await insertTouch({ userId: referee.id, type: 'referral', referralCode });
    const subscriptionId = await insertKiloPassSubscription({
      userId: referee.id,
      cadence: KiloPassCadence.Yearly,
    });

    const disposition = await processInvoice({
      refereeId: referee.id,
      subscriptionId,
      cadence: KiloPassCadence.Yearly,
      amount: 588,
    });

    expect(disposition.disqualificationReason).toBe('referral_non_monthly_kilo_pass_subscription');
    expect(
      await db
        .select()
        .from(impact_referral_rewards)
        .where(eq(impact_referral_rewards.conversion_id, disposition.conversionId ?? ''))
    ).toHaveLength(0);
  });

  test('annual invoices skip prior subscription and deleted-user lookups', async () => {
    const referrer = await insertTestUser({ created_at: '2025-12-01T00:00:00.000Z' });
    const referee = await insertTestUser({ created_at: '2026-01-02T00:00:00.000Z' });
    const referralCode = await insertParticipant(referrer.id);
    await insertTouch({ userId: referee.id, type: 'referral', referralCode });
    const subscriptionId = await insertKiloPassSubscription({
      userId: referee.id,
      cadence: KiloPassCadence.Yearly,
    });

    const originalTransaction = db.transaction.bind(db);
    let selectCount = 0;
    const transactionSpy = jest.spyOn(db, 'transaction').mockImplementationOnce(async run => {
      return originalTransaction(tx =>
        run(
          new Proxy(tx, {
            get(target, prop) {
              if (prop === 'select') {
                return (...args: Parameters<typeof target.select>) => {
                  selectCount += 1;
                  return target.select(...args);
                };
              }
              const value = Reflect.get(target, prop, target);
              return typeof value === 'function' ? value.bind(target) : value;
            },
          })
        )
      );
    });

    try {
      const disposition = await processInvoice({
        refereeId: referee.id,
        subscriptionId,
        cadence: KiloPassCadence.Yearly,
        amount: 588,
      });

      expect(disposition.disqualificationReason).toBe(
        'referral_non_monthly_kilo_pass_subscription'
      );
      expect(selectCount).toBe(3);
    } finally {
      transactionSpy.mockRestore();
    }
  });
});
