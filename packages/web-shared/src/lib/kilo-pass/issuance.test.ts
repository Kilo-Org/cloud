import { expect, test } from '@jest/globals';

import { db } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { dayjs } from '@kilocode/web-shared/lib/kilo-pass/dayjs';
import {
  credit_transactions,
  impact_referral_conversions,
  impact_referral_reward_applications,
  impact_referral_reward_decisions,
  impact_referral_rewards,
  kilo_pass_audit_log,
  kilo_pass_issuance_items,
  kilo_pass_issuances,
  kilo_pass_subscriptions,
} from '@kilocode/db/schema';
import { KiloPassAuditLogResult } from './enums';
import { KiloPassAuditLogAction } from './enums';
import { KiloPassIssuanceItemKind } from './enums';
import { KiloPassIssuanceSource } from './enums';
import { KiloPassCadence } from './enums';
import { KiloPassTier } from '@kilocode/web-shared/lib/kilo-pass/enums';
import {
  ImpactReferralBeneficiaryRole,
  ImpactReferralDecisionOutcome,
  ImpactReferralPaymentProvider,
  ImpactReferralProduct,
  ImpactReferralRewardKind,
  ImpactReferralRewardStatus,
  ImpactReferralWinningTouchType,
} from '@kilocode/db/schema-types';
import { and, eq, inArray } from 'drizzle-orm';
import { forceImmediateExpirationRecomputation } from '@kilocode/web-shared/lib/balanceCache';

import {
  applyPendingKiloPassReferralBonusForIssuance,
  createOrGetIssuanceHeader,
  issueBaseCreditsForIssuance,
  issueBonusCreditsForIssuance,
} from './issuance';
import { computeIssueMonth } from './issue-month';
import { KILO_PASS_TIER_CONFIG } from './constants';

async function createTestSubscription(params: {
  kiloUserId: string;
  tier: KiloPassTier;
  cadence: KiloPassCadence;
  startedAt?: string | null;
  nextYearlyIssueAt?: string | null;
}): Promise<{ subscriptionId: string }> {
  const { kiloUserId, tier, cadence, startedAt, nextYearlyIssueAt } = params;
  const stripeSubscriptionId = `stripe-sub-${kiloUserId}-${Date.now()}-${Math.random()}`;

  const inserted = await db
    .insert(kilo_pass_subscriptions)
    .values({
      kilo_user_id: kiloUserId,
      provider_subscription_id: stripeSubscriptionId,
      stripe_subscription_id: stripeSubscriptionId,
      tier,
      cadence,
      status: 'active',
      started_at: startedAt ?? null,
      next_yearly_issue_at: nextYearlyIssueAt ?? null,
    })
    .returning({ subscriptionId: kilo_pass_subscriptions.id });

  const row = inserted[0];
  if (!row) throw new Error('Failed to create test kilo_pass_subscription');
  return row;
}

test.each(['legacy', 'one_year'] as const)(
  'annual monthly issuance preserves %s term until renewal',
  async terms => {
    const user = await insertTestUser({ total_microdollars_acquired: 0, microdollars_used: 0 });
    const { subscriptionId } = await createTestSubscription({
      kiloUserId: user.id,
      tier: KiloPassTier.Tier19,
      cadence: KiloPassCadence.Yearly,
      startedAt: '2026-06-01T00:00:00.000Z',
    });
    await db.transaction(async tx => {
      const first = await createOrGetIssuanceHeader(tx, {
        subscriptionId,
        issueMonth: '2026-06-01',
        source: KiloPassIssuanceSource.StripeInvoice,
        stripeInvoiceId: `in_${crypto.randomUUID()}`,
      });
      await issueBaseCreditsForIssuance(tx, {
        subscriptionId,
        issuanceId: first.issuanceId,
        kiloUserId: user.id,
        amountUsd: 19,
        stripeInvoiceId: `first_${crypto.randomUUID()}`,
        description: 'Annual first base',
        paidCredit: { source: 'pass', purchasedAt: '2026-06-01T00:00:00.000Z', terms },
      });
      const next = await createOrGetIssuanceHeader(tx, {
        subscriptionId,
        issueMonth: '2026-08-01',
        source: KiloPassIssuanceSource.Cron,
      });
      const grant = await issueBaseCreditsForIssuance(tx, {
        subscriptionId,
        issuanceId: next.issuanceId,
        kiloUserId: user.id,
        amountUsd: 19,
        stripeInvoiceId: `cron_${crypto.randomUUID()}`,
        description: 'Annual later base',
        issuedAt: '2026-08-01T00:00:00.000Z',
      });
      const credit = await tx.query.credit_transactions.findFirst({
        where: eq(credit_transactions.id, grant.creditTransactionId ?? ''),
      });
      expect(credit?.paid_credit_policy).toBe(terms);
      expect(credit?.expiry_date && new Date(credit.expiry_date).toISOString()).toBe(
        terms === 'one_year' ? '2027-08-01T00:00:00.000Z' : null
      );
      const renewal = await createOrGetIssuanceHeader(tx, {
        subscriptionId,
        issueMonth: '2027-06-01',
        source: KiloPassIssuanceSource.StripeInvoice,
        stripeInvoiceId: `renewal_${crypto.randomUUID()}`,
      });
      await issueBaseCreditsForIssuance(tx, {
        subscriptionId,
        issuanceId: renewal.issuanceId,
        kiloUserId: user.id,
        amountUsd: 19,
        stripeInvoiceId: `renewal_base_${crypto.randomUUID()}`,
        description: 'Renewed annual base',
        paidCredit: { source: 'pass', purchasedAt: '2027-06-01T00:00:00.000Z', terms: 'one_year' },
      });
      const renewedMonth = await createOrGetIssuanceHeader(tx, {
        subscriptionId,
        issueMonth: '2027-07-01',
        source: KiloPassIssuanceSource.Cron,
      });
      const renewedGrant = await issueBaseCreditsForIssuance(tx, {
        subscriptionId,
        issuanceId: renewedMonth.issuanceId,
        kiloUserId: user.id,
        amountUsd: 19,
        stripeInvoiceId: `renewed_cron_${crypto.randomUUID()}`,
        description: 'Renewed later base',
        issuedAt: '2027-07-01T00:00:00.000Z',
      });
      const renewedCredit = await tx.query.credit_transactions.findFirst({
        where: eq(credit_transactions.id, renewedGrant.creditTransactionId ?? ''),
      });
      expect(renewedCredit?.paid_credit_policy).toBe('one_year');
      expect(new Date(renewedCredit?.expiry_date ?? '').toISOString()).toBe(
        '2028-07-01T00:00:00.000Z'
      );
    });
  }
);

async function createPendingKiloPassReferralReward(params: {
  beneficiaryUserId: string;
  beneficiaryRole?: ImpactReferralBeneficiaryRole;
  earnedAt: string;
  expiresAt?: string | null;
  rewardAmountUsd?: number;
  sourcePaymentId?: string;
}): Promise<{ rewardId: string; conversionId: string }> {
  const referee = await insertTestUser({ total_microdollars_acquired: 0, microdollars_used: 0 });
  const sourcePaymentId = params.sourcePaymentId ?? `inv-referral-source-${crypto.randomUUID()}`;
  const beneficiaryRole = params.beneficiaryRole ?? ImpactReferralBeneficiaryRole.Referrer;

  const [conversion] = await db
    .insert(impact_referral_conversions)
    .values({
      product: ImpactReferralProduct.KiloPass,
      referee_user_id: referee.id,
      referrer_user_id:
        beneficiaryRole === ImpactReferralBeneficiaryRole.Referrer
          ? params.beneficiaryUserId
          : null,
      winning_touch_type: ImpactReferralWinningTouchType.Referral,
      payment_provider: ImpactReferralPaymentProvider.Stripe,
      source_payment_id: sourcePaymentId,
      qualified: true,
      converted_at: params.earnedAt,
    })
    .returning({ id: impact_referral_conversions.id });
  if (!conversion) throw new Error('Failed to create impact_referral_conversion');

  const [decision] = await db
    .insert(impact_referral_reward_decisions)
    .values({
      product: ImpactReferralProduct.KiloPass,
      conversion_id: conversion.id,
      beneficiary_user_id: params.beneficiaryUserId,
      beneficiary_role: beneficiaryRole,
      outcome: ImpactReferralDecisionOutcome.Granted,
      reward_kind: ImpactReferralRewardKind.KiloPassBonus,
      reward_percent: 0.5,
      source_tier: KiloPassTier.Tier49,
      reward_amount_usd: params.rewardAmountUsd ?? 24.5,
    })
    .returning({ id: impact_referral_reward_decisions.id });
  if (!decision) throw new Error('Failed to create impact_referral_reward_decision');

  const [reward] = await db
    .insert(impact_referral_rewards)
    .values({
      product: ImpactReferralProduct.KiloPass,
      conversion_id: conversion.id,
      decision_id: decision.id,
      beneficiary_user_id: params.beneficiaryUserId,
      beneficiary_role: beneficiaryRole,
      reward_kind: ImpactReferralRewardKind.KiloPassBonus,
      months_granted: 0,
      reward_percent: 0.5,
      source_tier: KiloPassTier.Tier49,
      reward_amount_usd: params.rewardAmountUsd ?? 24.5,
      status: ImpactReferralRewardStatus.Pending,
      earned_at: params.earnedAt,
      expires_at: params.expiresAt ?? new Date(Date.now() + 30 * 86_400_000).toISOString(),
    })
    .returning({ id: impact_referral_rewards.id });
  if (!reward) throw new Error('Failed to create impact_referral_reward');

  return { rewardId: reward.id, conversionId: conversion.id };
}

test('base issuance is idempotent: calling twice only creates one credit_transaction', async () => {
  const user = await insertTestUser({ total_microdollars_acquired: 0, microdollars_used: 0 });
  const { subscriptionId } = await createTestSubscription({
    kiloUserId: user.id,
    tier: KiloPassTier.Tier49,
    cadence: KiloPassCadence.Monthly,
  });

  const issueMonth = computeIssueMonth(dayjs('2026-01-15T12:00:00.000Z'));
  const stripeInvoiceId = `inv-${Date.now()}-${Math.random()}`;
  const { issuanceId } = await db.transaction(async tx => {
    return await createOrGetIssuanceHeader(tx, {
      subscriptionId,
      issueMonth,
      source: KiloPassIssuanceSource.StripeInvoice,
      stripeInvoiceId,
    });
  });

  const description = `kilo-pass-base-${Date.now()}-${Math.random()}`;
  const amountUsd = KILO_PASS_TIER_CONFIG.tier_49.monthlyPriceUsd;

  const first = await db.transaction(async tx => {
    return await issueBaseCreditsForIssuance(tx, {
      issuanceId,
      subscriptionId,
      kiloUserId: user.id,
      amountUsd,
      stripeInvoiceId,
      description,
    });
  });
  expect(first.wasIssued).toBe(true);

  const second = await db.transaction(async tx => {
    return await issueBaseCreditsForIssuance(tx, {
      issuanceId,
      subscriptionId,
      kiloUserId: user.id,
      amountUsd,
      stripeInvoiceId,
      description,
    });
  });
  await forceImmediateExpirationRecomputation(user.id);
  expect(second.wasIssued).toBe(false);

  const transactions = await db
    .select({ id: credit_transactions.id })
    .from(credit_transactions)
    .where(
      and(
        eq(credit_transactions.kilo_user_id, user.id),
        eq(credit_transactions.description, description)
      )
    );
  expect(transactions).toHaveLength(1);

  const issuanceItems = await db
    .select({ id: kilo_pass_issuance_items.id })
    .from(kilo_pass_issuance_items)
    .where(
      and(
        eq(kilo_pass_issuance_items.kilo_pass_issuance_id, issuanceId),
        eq(kilo_pass_issuance_items.kind, KiloPassIssuanceItemKind.Base)
      )
    );
  expect(issuanceItems).toHaveLength(1);

  const auditRows = await db
    .select({ result: kilo_pass_audit_log.result })
    .from(kilo_pass_audit_log)
    .where(
      and(
        eq(kilo_pass_audit_log.action, KiloPassAuditLogAction.BaseCreditsIssued),
        eq(kilo_pass_audit_log.related_monthly_issuance_id, issuanceId)
      )
    );
  expect(auditRows).toHaveLength(2);
  expect(auditRows.map(r => r.result).sort()).toEqual([
    KiloPassAuditLogResult.SkippedIdempotent,
    KiloPassAuditLogResult.Success,
  ]);
});

test('createOrGetIssuanceHeader throws if the same stripeInvoiceId is reused for a different subscription/month', async () => {
  const user = await insertTestUser({ total_microdollars_acquired: 0, microdollars_used: 0 });

  const { subscriptionId: subscriptionId1 } = await createTestSubscription({
    kiloUserId: user.id,
    tier: KiloPassTier.Tier49,
    cadence: KiloPassCadence.Monthly,
  });

  const { subscriptionId: subscriptionId2 } = await createTestSubscription({
    kiloUserId: user.id,
    tier: KiloPassTier.Tier49,
    cadence: KiloPassCadence.Monthly,
  });

  const stripeInvoiceId = `inv-reuse-${Date.now()}-${Math.random()}`;
  const issueMonth1 = computeIssueMonth(dayjs('2026-01-15T12:00:00.000Z'));
  const issueMonth2 = computeIssueMonth(dayjs('2026-02-15T12:00:00.000Z'));

  await db.transaction(async tx => {
    await createOrGetIssuanceHeader(tx, {
      subscriptionId: subscriptionId1,
      issueMonth: issueMonth1,
      source: KiloPassIssuanceSource.StripeInvoice,
      stripeInvoiceId,
    });
  });

  await expect(
    db.transaction(async tx => {
      return await createOrGetIssuanceHeader(tx, {
        subscriptionId: subscriptionId2,
        issueMonth: issueMonth2,
        source: KiloPassIssuanceSource.StripeInvoice,
        stripeInvoiceId,
      });
    })
  ).rejects.toThrow(
    `createOrGetIssuanceHeader: stripeInvoiceId=${stripeInvoiceId} already exists for subscriptionId=`
  );
});

test('createOrGetIssuanceHeader promotes an existing cron header to stripe_invoice and preserves conflict checks', async () => {
  const user = await insertTestUser({ total_microdollars_acquired: 0, microdollars_used: 0 });
  const { subscriptionId } = await createTestSubscription({
    kiloUserId: user.id,
    tier: KiloPassTier.Tier49,
    cadence: KiloPassCadence.Yearly,
  });
  const { subscriptionId: otherSubscriptionId } = await createTestSubscription({
    kiloUserId: user.id,
    tier: KiloPassTier.Tier49,
    cadence: KiloPassCadence.Yearly,
  });

  const issueMonth = '2026-12-01';
  const invoiceId = `in_promote_${crypto.randomUUID()}`;
  const secondInvoiceId = `in_second_${crypto.randomUUID()}`;

  const cronHeader = await db.transaction(async tx => {
    return await createOrGetIssuanceHeader(tx, {
      subscriptionId,
      issueMonth,
      source: KiloPassIssuanceSource.Cron,
      stripeInvoiceId: null,
    });
  });
  expect(cronHeader.wasCreated).toBe(true);

  // Promoting with a Stripe invoice updates source and stripe_invoice_id in place.
  const promoted = await db.transaction(async tx => {
    return await createOrGetIssuanceHeader(tx, {
      subscriptionId,
      issueMonth,
      source: KiloPassIssuanceSource.StripeInvoice,
      stripeInvoiceId: invoiceId,
    });
  });
  expect(promoted).toEqual({ issuanceId: cronHeader.issuanceId, wasCreated: false });

  const afterPromote = await db.query.kilo_pass_issuances.findFirst({
    where: eq(kilo_pass_issuances.id, cronHeader.issuanceId),
  });
  expect(afterPromote?.source).toBe(KiloPassIssuanceSource.StripeInvoice);
  expect(afterPromote?.stripe_invoice_id).toBe(invoiceId);

  // Once promoted, another invoice for the same (subscription, month) does not overwrite it.
  const replayWithOtherInvoice = await db.transaction(async tx => {
    return await createOrGetIssuanceHeader(tx, {
      subscriptionId,
      issueMonth,
      source: KiloPassIssuanceSource.StripeInvoice,
      stripeInvoiceId: secondInvoiceId,
    });
  });
  expect(replayWithOtherInvoice).toEqual({ issuanceId: cronHeader.issuanceId, wasCreated: false });

  const afterReplay = await db.query.kilo_pass_issuances.findFirst({
    where: eq(kilo_pass_issuances.id, cronHeader.issuanceId),
  });
  expect(afterReplay?.stripe_invoice_id).toBe(invoiceId);

  // Reusing an invoice ID bound to another subscription must still throw even when
  // the target (subscription, month) already has a cron header.
  await db.transaction(async tx => {
    await createOrGetIssuanceHeader(tx, {
      subscriptionId: otherSubscriptionId,
      issueMonth,
      source: KiloPassIssuanceSource.Cron,
      stripeInvoiceId: null,
    });
  });

  await expect(
    db.transaction(async tx => {
      return await createOrGetIssuanceHeader(tx, {
        subscriptionId: otherSubscriptionId,
        issueMonth,
        source: KiloPassIssuanceSource.StripeInvoice,
        stripeInvoiceId: invoiceId,
      });
    })
  ).rejects.toThrow(
    `createOrGetIssuanceHeader: stripeInvoiceId=${invoiceId} already exists for subscriptionId=${subscriptionId}`
  );
});

test('promoted post-cutoff cron header grants one_year on subsequent cron months without mutating prior legacy credits', async () => {
  const user = await insertTestUser({ total_microdollars_acquired: 0, microdollars_used: 0 });
  const { subscriptionId } = await createTestSubscription({
    kiloUserId: user.id,
    tier: KiloPassTier.Tier49,
    cadence: KiloPassCadence.Yearly,
    startedAt: '2026-06-01T00:00:00.000Z',
  });

  await db.transaction(async tx => {
    const initial = await createOrGetIssuanceHeader(tx, {
      subscriptionId,
      issueMonth: '2026-06-01',
      source: KiloPassIssuanceSource.StripeInvoice,
      stripeInvoiceId: `in_legacy_${crypto.randomUUID()}`,
    });
    await issueBaseCreditsForIssuance(tx, {
      subscriptionId,
      issuanceId: initial.issuanceId,
      kiloUserId: user.id,
      amountUsd: 19,
      stripeInvoiceId: `in_legacy_${crypto.randomUUID()}`,
      description: 'Legacy annual Month 1',
      paidCredit: { source: 'pass', purchasedAt: '2026-06-01T00:00:00.000Z', terms: 'legacy' },
    });

    // Simulate a raced post-cutoff cron grant (2026-11-01) that inherited legacy, then got promoted.
    const raced = await createOrGetIssuanceHeader(tx, {
      subscriptionId,
      issueMonth: '2026-11-01',
      source: KiloPassIssuanceSource.Cron,
      stripeInvoiceId: null,
    });
    const racedGrant = await issueBaseCreditsForIssuance(tx, {
      subscriptionId,
      issuanceId: raced.issuanceId,
      kiloUserId: user.id,
      amountUsd: 49,
      stripeInvoiceId: `kilo-pass-yearly-base:${subscriptionId}:2026-11-01`,
      description: 'Raced cron Month 1',
      issuedAt: '2026-11-17T08:50:28.000Z',
    });
    const racedCredit = await tx.query.credit_transactions.findFirst({
      where: eq(credit_transactions.id, racedGrant.creditTransactionId ?? ''),
    });
    expect(racedCredit?.paid_credit_policy).toBe('legacy');

    await createOrGetIssuanceHeader(tx, {
      subscriptionId,
      issueMonth: '2026-11-01',
      source: KiloPassIssuanceSource.StripeInvoice,
      stripeInvoiceId: `in_promoted_${crypto.randomUUID()}`,
    });

    // Month 2 (2026-12-01) must now receive one_year, not legacy.
    const month2 = await createOrGetIssuanceHeader(tx, {
      subscriptionId,
      issueMonth: '2026-12-01',
      source: KiloPassIssuanceSource.Cron,
      stripeInvoiceId: null,
    });
    const month2Grant = await issueBaseCreditsForIssuance(tx, {
      subscriptionId,
      issuanceId: month2.issuanceId,
      kiloUserId: user.id,
      amountUsd: 49,
      stripeInvoiceId: `kilo-pass-yearly-base:${subscriptionId}:2026-12-01`,
      description: 'Month 2 after promoted upgrade',
      issuedAt: '2026-12-17T08:50:28.000Z',
    });
    const month2Credit = await tx.query.credit_transactions.findFirst({
      where: eq(credit_transactions.id, month2Grant.creditTransactionId ?? ''),
    });
    expect(month2Credit?.paid_credit_policy).toBe('one_year');
    expect(new Date(month2Credit?.expiry_date ?? '').toISOString()).toBe(
      '2027-12-17T08:50:28.000Z'
    );
  });
});

test('promoted Oct 28 post-cutoff cron header without top-up row grants one_year on Month 2, and explicit legacy top-up is not overridden', async () => {
  // Case 1: Oct 28, 2026 (after 2026-10-27T12:00:00Z cutoff) has issue_month = 2026-10-01.
  // Backfill-promoted headers have no top-up row and must evaluate the actual timestamp, not 2026-10-01.
  const userOct = await insertTestUser({ total_microdollars_acquired: 0, microdollars_used: 0 });
  const { subscriptionId: subOct } = await createTestSubscription({
    kiloUserId: userOct.id,
    tier: KiloPassTier.Tier49,
    cadence: KiloPassCadence.Yearly,
    startedAt: '2026-06-28T00:00:00.000Z',
  });

  await db.transaction(async tx => {
    const initial = await createOrGetIssuanceHeader(tx, {
      subscriptionId: subOct,
      issueMonth: '2026-06-01',
      source: KiloPassIssuanceSource.StripeInvoice,
      stripeInvoiceId: `in_oct_legacy_${crypto.randomUUID()}`,
    });
    await issueBaseCreditsForIssuance(tx, {
      subscriptionId: subOct,
      issuanceId: initial.issuanceId,
      kiloUserId: userOct.id,
      amountUsd: 19,
      stripeInvoiceId: `in_oct_legacy_${crypto.randomUUID()}`,
      description: 'Legacy annual Month 1',
      paidCredit: { source: 'pass', purchasedAt: '2026-06-28T00:00:00.000Z', terms: 'legacy' },
    });

    const raced = await createOrGetIssuanceHeader(tx, {
      subscriptionId: subOct,
      issueMonth: '2026-10-01',
      source: KiloPassIssuanceSource.Cron,
      stripeInvoiceId: null,
    });
    await tx
      .update(kilo_pass_issuances)
      .set({ created_at: '2026-10-28T15:00:00.000Z' })
      .where(eq(kilo_pass_issuances.id, raced.issuanceId));
    await issueBaseCreditsForIssuance(tx, {
      subscriptionId: subOct,
      issuanceId: raced.issuanceId,
      kiloUserId: userOct.id,
      amountUsd: 49,
      stripeInvoiceId: `kilo-pass-yearly-base:${subOct}:2026-10-01`,
      description: 'Raced Oct 28 cron Month 1',
      issuedAt: '2026-10-28T15:00:00.000Z',
    });
    await createOrGetIssuanceHeader(tx, {
      subscriptionId: subOct,
      issueMonth: '2026-10-01',
      source: KiloPassIssuanceSource.StripeInvoice,
      stripeInvoiceId: `in_oct_promoted_${crypto.randomUUID()}`,
    });

    const month2 = await createOrGetIssuanceHeader(tx, {
      subscriptionId: subOct,
      issueMonth: '2026-11-01',
      source: KiloPassIssuanceSource.Cron,
      stripeInvoiceId: null,
    });
    const month2Grant = await issueBaseCreditsForIssuance(tx, {
      subscriptionId: subOct,
      issuanceId: month2.issuanceId,
      kiloUserId: userOct.id,
      amountUsd: 49,
      stripeInvoiceId: `kilo-pass-yearly-base:${subOct}:2026-11-01`,
      description: 'Month 2 after Oct 28 promoted upgrade',
      issuedAt: '2026-11-28T15:00:00.000Z',
    });
    const month2Credit = await tx.query.credit_transactions.findFirst({
      where: eq(credit_transactions.id, month2Grant.creditTransactionId ?? ''),
    });
    expect(month2Credit?.paid_credit_policy).toBe('one_year');
  });

  // Case 2: Explicit `legacy` upgrade top-up row in a post-cutoff month must be preserved,
  // not overridden to `one_year` by the fallback timestamp check.
  const userLegacyTopUp = await insertTestUser({
    total_microdollars_acquired: 0,
    microdollars_used: 0,
  });
  const { subscriptionId: subLegacyTopUp } = await createTestSubscription({
    kiloUserId: userLegacyTopUp.id,
    tier: KiloPassTier.Tier49,
    cadence: KiloPassCadence.Yearly,
    startedAt: '2026-06-01T00:00:00.000Z',
  });

  await db.transaction(async tx => {
    const promotedInvoiceId = `in_legacy_topup_${crypto.randomUUID()}`;
    const raced = await createOrGetIssuanceHeader(tx, {
      subscriptionId: subLegacyTopUp,
      issueMonth: '2026-11-01',
      source: KiloPassIssuanceSource.Cron,
      stripeInvoiceId: null,
    });
    await issueBaseCreditsForIssuance(tx, {
      subscriptionId: subLegacyTopUp,
      issuanceId: raced.issuanceId,
      kiloUserId: userLegacyTopUp.id,
      amountUsd: 19,
      stripeInvoiceId: `kilo-pass-yearly-base:${subLegacyTopUp}:2026-11-01`,
      description: 'Raced cron Month 1',
      paidCredit: { source: 'pass', purchasedAt: '2026-06-01T00:00:00.000Z', terms: 'legacy' },
    });
    await createOrGetIssuanceHeader(tx, {
      subscriptionId: subLegacyTopUp,
      issueMonth: '2026-11-01',
      source: KiloPassIssuanceSource.StripeInvoice,
      stripeInvoiceId: promotedInvoiceId,
    });
    await tx.insert(credit_transactions).values({
      kilo_user_id: userLegacyTopUp.id,
      is_free: false,
      amount_microdollars: 30_000_000,
      stripe_payment_id: `kilo-pass-base-upgrade-topup:${promotedInvoiceId}:2026-11-01`,
      description: 'Explicit legacy top-up',
      paid_credit_policy: 'legacy',
      original_baseline_microdollars_used: 0,
    });

    const month2 = await createOrGetIssuanceHeader(tx, {
      subscriptionId: subLegacyTopUp,
      issueMonth: '2026-12-01',
      source: KiloPassIssuanceSource.Cron,
      stripeInvoiceId: null,
    });
    const month2Grant = await issueBaseCreditsForIssuance(tx, {
      subscriptionId: subLegacyTopUp,
      issuanceId: month2.issuanceId,
      kiloUserId: userLegacyTopUp.id,
      amountUsd: 49,
      stripeInvoiceId: `kilo-pass-yearly-base:${subLegacyTopUp}:2026-12-01`,
      description: 'Month 2 after explicit legacy top-up',
      issuedAt: '2026-12-17T08:50:28.000Z',
    });
    const month2Credit = await tx.query.credit_transactions.findFirst({
      where: eq(credit_transactions.id, month2Grant.creditTransactionId ?? ''),
    });
    expect(month2Credit?.paid_credit_policy).toBe('legacy');
  });

  // Case 3: Upgrade invoice created just before cutoff (11:30Z) but webhook processed after cutoff (13:00Z).
  // Audit payload's purchasedAt/paidCreditTerms must keep Months 2-12 on legacy rather than webhook arrival time.
  const userBoundary = await insertTestUser({
    total_microdollars_acquired: 0,
    microdollars_used: 0,
  });
  const { subscriptionId: subBoundary } = await createTestSubscription({
    kiloUserId: userBoundary.id,
    tier: KiloPassTier.Tier49,
    cadence: KiloPassCadence.Yearly,
    startedAt: '2026-06-27T00:00:00.000Z',
  });

  await db.transaction(async tx => {
    const boundaryInvoiceId = `in_boundary_${crypto.randomUUID()}`;
    const raced = await createOrGetIssuanceHeader(tx, {
      subscriptionId: subBoundary,
      issueMonth: '2026-10-01',
      source: KiloPassIssuanceSource.Cron,
      stripeInvoiceId: null,
    });
    await tx
      .update(kilo_pass_issuances)
      .set({ created_at: '2026-10-27T11:30:00.000Z' })
      .where(eq(kilo_pass_issuances.id, raced.issuanceId));
    await issueBaseCreditsForIssuance(tx, {
      subscriptionId: subBoundary,
      issuanceId: raced.issuanceId,
      kiloUserId: userBoundary.id,
      amountUsd: 49,
      stripeInvoiceId: `kilo-pass-yearly-base:${subBoundary}:2026-10-01`,
      description: 'Raced boundary cron Month 1',
      paidCredit: { source: 'pass', purchasedAt: '2026-06-27T00:00:00.000Z', terms: 'legacy' },
    });
    await createOrGetIssuanceHeader(tx, {
      subscriptionId: subBoundary,
      issueMonth: '2026-10-01',
      source: KiloPassIssuanceSource.StripeInvoice,
      stripeInvoiceId: boundaryInvoiceId,
    });
    await tx.insert(kilo_pass_audit_log).values({
      action: KiloPassAuditLogAction.KiloPassInvoicePaidHandled,
      result: KiloPassAuditLogResult.Success,
      kilo_user_id: userBoundary.id,
      kilo_pass_subscription_id: subBoundary,
      stripe_invoice_id: boundaryInvoiceId,
      related_monthly_issuance_id: raced.issuanceId,
      created_at: '2026-10-27T13:00:00.000Z',
      payload_json: {
        purchasedAt: '2026-10-27T11:30:00.000Z',
        paidCreditTerms: 'legacy',
      },
    });

    const month2 = await createOrGetIssuanceHeader(tx, {
      subscriptionId: subBoundary,
      issueMonth: '2026-11-01',
      source: KiloPassIssuanceSource.Cron,
      stripeInvoiceId: null,
    });
    const month2Grant = await issueBaseCreditsForIssuance(tx, {
      subscriptionId: subBoundary,
      issuanceId: month2.issuanceId,
      kiloUserId: userBoundary.id,
      amountUsd: 49,
      stripeInvoiceId: `kilo-pass-yearly-base:${subBoundary}:2026-11-01`,
      description: 'Month 2 after pre-cutoff boundary invoice',
      issuedAt: '2026-11-27T11:30:00.000Z',
    });
    const month2Credit = await tx.query.credit_transactions.findFirst({
      where: eq(credit_transactions.id, month2Grant.creditTransactionId ?? ''),
    });
    expect(month2Credit?.paid_credit_policy).toBe('legacy');
  });
});

test('bonus issuance creates expiry and correct baseline microdollars_used', async () => {
  const user = await insertTestUser({ total_microdollars_acquired: 0, microdollars_used: 123 });
  const { subscriptionId } = await createTestSubscription({
    kiloUserId: user.id,
    tier: KiloPassTier.Tier49,
    cadence: KiloPassCadence.Monthly,
    startedAt: '2026-02-01T00:00:00.000Z',
  });

  const issueMonth = computeIssueMonth(dayjs('2026-02-15T12:00:00.000Z'));
  const { issuanceId } = await db.transaction(async tx => {
    return await createOrGetIssuanceHeader(tx, {
      subscriptionId,
      issueMonth,
      source: KiloPassIssuanceSource.Cron,
    });
  });

  const description = `kilo-pass-bonus-${Date.now()}-${Math.random()}`;

  const result = await db.transaction(async tx => {
    return await issueBonusCreditsForIssuance(tx, {
      issuanceId,
      subscriptionId,
      kiloUserId: user.id,
      baseAmountUsd: KILO_PASS_TIER_CONFIG.tier_49.monthlyPriceUsd,
      bonusPercentApplied: 0.1,
      description,
    });
  });

  await forceImmediateExpirationRecomputation(user.id);

  expect(result.wasIssued).toBe(true);
  expect(result.amountMicrodollars).toBe(4_900_000);

  const txId = result.creditTransactionId;
  expect(typeof txId).toBe('string');

  const creditRows = await db
    .select({
      id: credit_transactions.id,
      is_free: credit_transactions.is_free,
      expiry_date: credit_transactions.expiry_date,
      expiration_baseline_microdollars_used:
        credit_transactions.expiration_baseline_microdollars_used,
      original_baseline_microdollars_used: credit_transactions.original_baseline_microdollars_used,
      amount_microdollars: credit_transactions.amount_microdollars,
    })
    .from(credit_transactions)
    .where(eq(credit_transactions.id, txId ?? ''));

  const credit = creditRows[0];
  if (!credit) throw new Error('Expected bonus credit_transaction to exist');

  expect(credit.is_free).toBe(true);
  expect(credit.amount_microdollars).toBe(4_900_000);
  expect(credit.expiration_baseline_microdollars_used).toBe(0);
  expect(credit.original_baseline_microdollars_used).toBe(123);

  const expiry = credit.expiry_date ? new Date(credit.expiry_date) : null;
  expect(expiry instanceof Date).toBe(true);
  if (!expiry) throw new Error('Expected expiry_date to be set');

  expect(expiry.toISOString()).toBe(new Date('2026-03-01T00:00:00.000Z').toISOString());
});

test('bonus issuance skips when a referral bonus item already exists', async () => {
  const user = await insertTestUser({ total_microdollars_acquired: 0, microdollars_used: 0 });
  const { subscriptionId } = await createTestSubscription({
    kiloUserId: user.id,
    tier: KiloPassTier.Tier49,
    cadence: KiloPassCadence.Monthly,
  });

  const issueMonth = computeIssueMonth(dayjs('2026-02-15T12:00:00.000Z'));
  const { issuanceId } = await db.transaction(async tx => {
    return await createOrGetIssuanceHeader(tx, {
      subscriptionId,
      issueMonth,
      source: KiloPassIssuanceSource.Cron,
    });
  });

  const [referralBonusTransaction] = await db
    .insert(credit_transactions)
    .values({
      kilo_user_id: user.id,
      amount_microdollars: 10_000_000,
      is_free: true,
      description: 'Existing referral bonus',
      credit_category: 'kilo-pass-referral-bonus',
    })
    .returning({ id: credit_transactions.id });

  if (!referralBonusTransaction) throw new Error('Expected referral bonus transaction');

  await db.insert(kilo_pass_issuance_items).values({
    kilo_pass_issuance_id: issuanceId,
    kind: KiloPassIssuanceItemKind.ReferralBonus,
    credit_transaction_id: referralBonusTransaction.id,
    amount_usd: 10,
  });

  const result = await db.transaction(async tx => {
    return await issueBonusCreditsForIssuance(tx, {
      issuanceId,
      subscriptionId,
      kiloUserId: user.id,
      baseAmountUsd: KILO_PASS_TIER_CONFIG.tier_49.monthlyPriceUsd,
      bonusPercentApplied: 0.1,
      description: `kilo-pass-bonus-referral-skip-${Date.now()}-${Math.random()}`,
    });
  });

  expect(result).toEqual({
    wasIssued: false,
    issuanceItemId: null,
    creditTransactionId: null,
    amountUsd: 0,
    amountMicrodollars: 0,
  });

  const bonusItems = await db
    .select({ id: kilo_pass_issuance_items.id })
    .from(kilo_pass_issuance_items)
    .where(
      and(
        eq(kilo_pass_issuance_items.kilo_pass_issuance_id, issuanceId),
        eq(kilo_pass_issuance_items.kind, KiloPassIssuanceItemKind.Bonus)
      )
    );
  expect(bonusItems).toHaveLength(0);

  const skipAuditLogs = await db
    .select({
      result: kilo_pass_audit_log.result,
      payload: kilo_pass_audit_log.payload_json,
    })
    .from(kilo_pass_audit_log)
    .where(
      and(
        eq(kilo_pass_audit_log.related_monthly_issuance_id, issuanceId),
        eq(kilo_pass_audit_log.action, KiloPassAuditLogAction.BonusCreditsSkippedIdempotent)
      )
    );

  expect(skipAuditLogs).toHaveLength(1);
  expect(skipAuditLogs[0]).toMatchObject({ result: KiloPassAuditLogResult.SkippedIdempotent });
  expect(skipAuditLogs[0].payload).toEqual(
    expect.objectContaining({
      reason: 'existing_referral_bonus_item',
    })
  );
});

test('monthly issuance consumes the oldest pending Kilo Pass referral reward and blocks normal bonus', async () => {
  const user = await insertTestUser({ total_microdollars_acquired: 0, microdollars_used: 123 });
  const { subscriptionId } = await createTestSubscription({
    kiloUserId: user.id,
    tier: KiloPassTier.Tier49,
    cadence: KiloPassCadence.Monthly,
    startedAt: '2026-02-01T00:00:00.000Z',
  });

  const newerReward = await createPendingKiloPassReferralReward({
    beneficiaryUserId: user.id,
    earnedAt: '2026-01-15T00:00:00.000Z',
    rewardAmountUsd: 10,
  });
  const olderReward = await createPendingKiloPassReferralReward({
    beneficiaryUserId: user.id,
    earnedAt: '2026-01-10T00:00:00.000Z',
    rewardAmountUsd: 24.5,
  });

  const { issuanceId } = await db.transaction(async tx => {
    return await createOrGetIssuanceHeader(tx, {
      subscriptionId,
      issueMonth: '2026-02-01',
      source: KiloPassIssuanceSource.StripeInvoice,
      stripeInvoiceId: `inv-referral-application-${crypto.randomUUID()}`,
    });
  });

  const result = await db.transaction(async tx => {
    return await applyPendingKiloPassReferralBonusForIssuance(tx, {
      issuanceId,
      subscriptionId,
      kiloUserId: user.id,
    });
  });
  await forceImmediateExpirationRecomputation(user.id);

  expect(result).toEqual(
    expect.objectContaining({
      wasIssued: true,
      rewardId: olderReward.rewardId,
      amountUsd: 24.5,
      amountMicrodollars: 24_500_000,
    })
  );

  const [referralItem] = await db
    .select({
      id: kilo_pass_issuance_items.id,
      creditTransactionId: kilo_pass_issuance_items.credit_transaction_id,
      amountUsd: kilo_pass_issuance_items.amount_usd,
      bonusPercentApplied: kilo_pass_issuance_items.bonus_percent_applied,
    })
    .from(kilo_pass_issuance_items)
    .where(
      and(
        eq(kilo_pass_issuance_items.kilo_pass_issuance_id, issuanceId),
        eq(kilo_pass_issuance_items.kind, KiloPassIssuanceItemKind.ReferralBonus)
      )
    );
  expect(referralItem).toEqual(
    expect.objectContaining({
      creditTransactionId: result.creditTransactionId,
      amountUsd: 24.5,
      bonusPercentApplied: 0.5,
    })
  );

  const credit = await db.query.credit_transactions.findFirst({
    where: eq(credit_transactions.id, result.creditTransactionId ?? ''),
  });
  expect(credit).toEqual(
    expect.objectContaining({
      is_free: true,
      amount_microdollars: 24_500_000,
      expiration_baseline_microdollars_used: 0,
      original_baseline_microdollars_used: 123,
    })
  );
  expect(new Date(credit?.expiry_date ?? '').toISOString()).toBe('2026-03-01T00:00:00.000Z');

  const appliedReward = await db.query.impact_referral_rewards.findFirst({
    where: eq(impact_referral_rewards.id, olderReward.rewardId),
  });
  expect(appliedReward).toEqual(
    expect.objectContaining({
      status: ImpactReferralRewardStatus.Applied,
      applies_to_kilo_pass_subscription_id: subscriptionId,
      consumed_kilo_pass_issuance_id: issuanceId,
      consumed_kilo_pass_issuance_item_id: referralItem?.id,
    })
  );
  expect(appliedReward?.applied_at).toBeTruthy();

  const application = await db.query.impact_referral_reward_applications.findFirst({
    where: eq(impact_referral_reward_applications.reward_id, olderReward.rewardId),
  });
  expect(application).toEqual(
    expect.objectContaining({
      product: ImpactReferralProduct.KiloPass,
      beneficiary_user_id: user.id,
      subscription_id: subscriptionId,
      local_operation_id: result.creditTransactionId,
    })
  );

  const pendingNewerReward = await db.query.impact_referral_rewards.findFirst({
    where: eq(impact_referral_rewards.id, newerReward.rewardId),
  });
  expect(pendingNewerReward?.status).toBe(ImpactReferralRewardStatus.Pending);

  const normalBonusResult = await db.transaction(async tx => {
    return await issueBonusCreditsForIssuance(tx, {
      issuanceId,
      subscriptionId,
      kiloUserId: user.id,
      baseAmountUsd: KILO_PASS_TIER_CONFIG.tier_49.monthlyPriceUsd,
      bonusPercentApplied: 0.1,
      description: `kilo-pass-normal-bonus-after-referral-${crypto.randomUUID()}`,
    });
  });
  expect(normalBonusResult.wasIssued).toBe(false);
});

test('monthly issuance expires stale rewards, consumes one unexpired reward per issuance, and retries idempotently', async () => {
  const user = await insertTestUser({ total_microdollars_acquired: 0, microdollars_used: 0 });
  const { subscriptionId } = await createTestSubscription({
    kiloUserId: user.id,
    tier: KiloPassTier.Tier49,
    cadence: KiloPassCadence.Monthly,
    startedAt: '2026-02-01T00:00:00.000Z',
  });

  const expiredReward = await createPendingKiloPassReferralReward({
    beneficiaryUserId: user.id,
    earnedAt: '2026-01-01T00:00:00.000Z',
    expiresAt: '2026-01-31T00:00:00.000Z',
  });
  const firstReward = await createPendingKiloPassReferralReward({
    beneficiaryUserId: user.id,
    earnedAt: '2026-01-02T00:00:00.000Z',
    rewardAmountUsd: 7,
  });
  const secondReward = await createPendingKiloPassReferralReward({
    beneficiaryUserId: user.id,
    earnedAt: '2026-01-03T00:00:00.000Z',
    rewardAmountUsd: 8,
  });

  const { issuanceId: issuanceId1 } = await db.transaction(async tx => {
    return await createOrGetIssuanceHeader(tx, {
      subscriptionId,
      issueMonth: '2026-02-01',
      source: KiloPassIssuanceSource.StripeInvoice,
      stripeInvoiceId: `inv-referral-stack-1-${crypto.randomUUID()}`,
    });
  });

  const firstApply = await db.transaction(async tx => {
    return await applyPendingKiloPassReferralBonusForIssuance(tx, {
      issuanceId: issuanceId1,
      subscriptionId,
      kiloUserId: user.id,
    });
  });
  expect(firstApply.wasIssued).toBe(true);
  expect(firstApply.rewardId).toBe(firstReward.rewardId);
  expect(firstApply.expiredRewardIds).toContain(expiredReward.rewardId);

  const retry = await db.transaction(async tx => {
    return await applyPendingKiloPassReferralBonusForIssuance(tx, {
      issuanceId: issuanceId1,
      subscriptionId,
      kiloUserId: user.id,
    });
  });
  expect(retry.wasIssued).toBe(false);

  const { issuanceId: issuanceId2 } = await db.transaction(async tx => {
    return await createOrGetIssuanceHeader(tx, {
      subscriptionId,
      issueMonth: '2026-03-01',
      source: KiloPassIssuanceSource.StripeInvoice,
      stripeInvoiceId: `inv-referral-stack-2-${crypto.randomUUID()}`,
    });
  });

  const secondApply = await db.transaction(async tx => {
    return await applyPendingKiloPassReferralBonusForIssuance(tx, {
      issuanceId: issuanceId2,
      subscriptionId,
      kiloUserId: user.id,
    });
  });
  expect(secondApply.wasIssued).toBe(true);
  expect(secondApply.rewardId).toBe(secondReward.rewardId);

  const rewards = await db
    .select({ id: impact_referral_rewards.id, status: impact_referral_rewards.status })
    .from(impact_referral_rewards)
    .where(
      inArray(impact_referral_rewards.id, [
        expiredReward.rewardId,
        firstReward.rewardId,
        secondReward.rewardId,
      ])
    );
  expect(rewards).toEqual(
    expect.arrayContaining([
      { id: expiredReward.rewardId, status: ImpactReferralRewardStatus.Expired },
      { id: firstReward.rewardId, status: ImpactReferralRewardStatus.Applied },
      { id: secondReward.rewardId, status: ImpactReferralRewardStatus.Applied },
    ])
  );

  const items1 = await db
    .select({ id: kilo_pass_issuance_items.id })
    .from(kilo_pass_issuance_items)
    .where(
      and(
        eq(kilo_pass_issuance_items.kilo_pass_issuance_id, issuanceId1),
        eq(kilo_pass_issuance_items.kind, KiloPassIssuanceItemKind.ReferralBonus)
      )
    );
  expect(items1).toHaveLength(1);
});

test('monthly issuance does not apply a referral reward to its source conversion issuance', async () => {
  const user = await insertTestUser({ total_microdollars_acquired: 0, microdollars_used: 0 });
  const { subscriptionId } = await createTestSubscription({
    kiloUserId: user.id,
    tier: KiloPassTier.Tier49,
    cadence: KiloPassCadence.Monthly,
    startedAt: '2026-02-01T00:00:00.000Z',
  });
  const sourceInvoiceId = `inv-referral-source-${crypto.randomUUID()}`;
  const reward = await createPendingKiloPassReferralReward({
    beneficiaryUserId: user.id,
    earnedAt: '2026-01-01T00:00:00.000Z',
    sourcePaymentId: sourceInvoiceId,
  });

  const { issuanceId } = await db.transaction(async tx => {
    return await createOrGetIssuanceHeader(tx, {
      subscriptionId,
      issueMonth: '2026-02-01',
      source: KiloPassIssuanceSource.StripeInvoice,
      stripeInvoiceId: sourceInvoiceId,
    });
  });

  const result = await db.transaction(async tx => {
    return await applyPendingKiloPassReferralBonusForIssuance(tx, {
      issuanceId,
      subscriptionId,
      kiloUserId: user.id,
      stripeInvoiceId: sourceInvoiceId,
    });
  });

  expect(result.wasIssued).toBe(false);
  const rewardAfter = await db.query.impact_referral_rewards.findFirst({
    where: eq(impact_referral_rewards.id, reward.rewardId),
  });
  expect(rewardAfter?.status).toBe(ImpactReferralRewardStatus.Pending);
});

test('monthly cadence: bonus expiry is end of the subscription month (period end), not month end', async () => {
  const user = await insertTestUser({ total_microdollars_acquired: 0, microdollars_used: 0 });
  const startedAt = '2025-04-04T00:00:00.000Z';

  const { subscriptionId } = await createTestSubscription({
    kiloUserId: user.id,
    tier: KiloPassTier.Tier49,
    cadence: KiloPassCadence.Monthly,
    startedAt,
  });

  const issueMonth = computeIssueMonth(dayjs('2025-04-04T00:00:00.000Z'));
  const { issuanceId } = await db.transaction(async tx => {
    return await createOrGetIssuanceHeader(tx, {
      subscriptionId,
      issueMonth,
      source: KiloPassIssuanceSource.Cron,
    });
  });

  const result = await db.transaction(async tx => {
    return await issueBonusCreditsForIssuance(tx, {
      issuanceId,
      subscriptionId,
      kiloUserId: user.id,
      baseAmountUsd: KILO_PASS_TIER_CONFIG.tier_49.monthlyPriceUsd,
      bonusPercentApplied: 0.1,
      description: `kilo-pass-bonus-expiry-monthly-${Date.now()}-${Math.random()}`,
    });
  });

  expect(result.wasIssued).toBe(true);
  expect(result.creditTransactionId).toBeTruthy();
  if (!result.creditTransactionId) throw new Error('Expected creditTransactionId to be set');

  const rows = await db
    .select({ expiry_date: credit_transactions.expiry_date })
    .from(credit_transactions)
    .where(eq(credit_transactions.id, result.creditTransactionId))
    .limit(1);

  const expiryIso = rows[0]?.expiry_date ?? null;
  expect(expiryIso).toBeTruthy();
  if (!expiryIso) throw new Error('Expected expiry_date to be set');

  // Monthly cadence credits should expire at the next Stripe billing boundary.
  // This is anchored to `started_at` (e.g. start_date), not the calendar month end.
  expect(new Date(expiryIso).toISOString()).toBe(
    new Date('2025-05-04T00:00:00.000Z').toISOString()
  );
});

test('monthly cadence: bonus expiry matches next billing boundary for every month across 5 years', async () => {
  const user = await insertTestUser({ total_microdollars_acquired: 0, microdollars_used: 0 });

  // Use dates far in the past so the promo grant logic always prefers the explicit
  // subscription-anchored expiry date over the fallback (expiry_hours based on Date.now()).
  const startedAt = '2000-01-14T00:00:00.000Z';

  const { subscriptionId } = await createTestSubscription({
    kiloUserId: user.id,
    tier: KiloPassTier.Tier49,
    cadence: KiloPassCadence.Monthly,
    startedAt,
  });

  const results = await db.transaction(async tx => {
    const start = dayjs(startedAt).utc();
    const expiries: { monthIndex: number; issueMonth: string; expiryIso: string }[] = [];

    for (let monthIndex = 0; monthIndex < 60; monthIndex += 1) {
      const issueMonth = computeIssueMonth(start.add(monthIndex, 'month'));

      const { issuanceId } = await createOrGetIssuanceHeader(tx, {
        subscriptionId,
        issueMonth,
        source: KiloPassIssuanceSource.Cron,
      });

      const result = await issueBonusCreditsForIssuance(tx, {
        issuanceId,
        subscriptionId,
        kiloUserId: user.id,
        baseAmountUsd: KILO_PASS_TIER_CONFIG.tier_49.monthlyPriceUsd,
        bonusPercentApplied: 0.1,
        description: `kilo-pass-bonus-expiry-monthly-5y:${monthIndex}:${Date.now()}:${Math.random()}`,
      });

      if (!result.creditTransactionId) {
        throw new Error(`Expected creditTransactionId to be set (monthIndex=${monthIndex})`);
      }

      const creditRow = await tx
        .select({ expiry_date: credit_transactions.expiry_date })
        .from(credit_transactions)
        .where(eq(credit_transactions.id, result.creditTransactionId))
        .limit(1);

      const expiryIso = creditRow[0]?.expiry_date ?? null;
      if (!expiryIso) {
        throw new Error(`Expected expiry_date to be set (monthIndex=${monthIndex})`);
      }

      expiries.push({ monthIndex, issueMonth, expiryIso });
    }

    return expiries;
  });

  const start = dayjs(startedAt).utc();

  for (const { monthIndex, issueMonth, expiryIso } of results) {
    const expectedIssueMonth = computeIssueMonth(start.add(monthIndex, 'month'));
    const expectedExpiryIso = start.add(monthIndex + 1, 'month').toISOString();

    expect(issueMonth).toBe(expectedIssueMonth);
    expect(new Date(expiryIso).toISOString()).toBe(new Date(expectedExpiryIso).toISOString());
  }
});

test('yearly cadence: bonus expiry is next_yearly_issue_at (end of the subscription month window)', async () => {
  const user = await insertTestUser({ total_microdollars_acquired: 0, microdollars_used: 0 });
  const startedAt = '2024-02-29T00:00:00.000Z';
  const nextYearlyIssueAt = '2024-03-29T00:00:00.000Z';

  const { subscriptionId } = await createTestSubscription({
    kiloUserId: user.id,
    tier: KiloPassTier.Tier49,
    cadence: KiloPassCadence.Yearly,
    startedAt,
    nextYearlyIssueAt,
  });

  const issueMonth = computeIssueMonth(dayjs(startedAt));
  const { issuanceId } = await db.transaction(async tx => {
    return await createOrGetIssuanceHeader(tx, {
      subscriptionId,
      issueMonth,
      source: KiloPassIssuanceSource.Cron,
    });
  });

  const result = await db.transaction(async tx => {
    return await issueBonusCreditsForIssuance(tx, {
      issuanceId,
      subscriptionId,
      kiloUserId: user.id,
      baseAmountUsd: KILO_PASS_TIER_CONFIG.tier_49.monthlyPriceUsd,
      bonusPercentApplied: 0.1,
      description: `kilo-pass-bonus-expiry-yearly-${Date.now()}-${Math.random()}`,
    });
  });

  expect(result.wasIssued).toBe(true);
  expect(result.creditTransactionId).toBeTruthy();
  if (!result.creditTransactionId) throw new Error('Expected creditTransactionId to be set');

  const rows = await db
    .select({ expiry_date: credit_transactions.expiry_date })
    .from(credit_transactions)
    .where(eq(credit_transactions.id, result.creditTransactionId))
    .limit(1);

  const expiryIso = rows[0]?.expiry_date ?? null;
  expect(expiryIso).toBeTruthy();
  if (!expiryIso) throw new Error('Expected expiry_date to be set');
  expect(new Date(expiryIso).toISOString()).toBe(new Date(nextYearlyIssueAt).toISOString());
});

test('promo 50% bonus can be issued for multiple streak months (different issuance)', async () => {
  const user = await insertTestUser({ total_microdollars_acquired: 0, microdollars_used: 0 });
  const { subscriptionId } = await createTestSubscription({
    kiloUserId: user.id,
    tier: KiloPassTier.Tier19,
    cadence: KiloPassCadence.Monthly,
  });

  const now1 = new Date('2026-03-01T00:00:00.000Z');
  const { issuanceId: issuanceId1 } = await db.transaction(async tx => {
    return await createOrGetIssuanceHeader(tx, {
      subscriptionId,
      issueMonth: computeIssueMonth(dayjs(now1)),
      source: KiloPassIssuanceSource.StripeInvoice,
      stripeInvoiceId: `inv-${Date.now()}-${Math.random()}`,
    });
  });

  const desc1 = `kilo-pass-promo-${Date.now()}-${Math.random()}`;
  const r1 = await db.transaction(async tx => {
    return await issueBonusCreditsForIssuance(tx, {
      issuanceId: issuanceId1,
      subscriptionId,
      kiloUserId: user.id,
      baseAmountUsd: KILO_PASS_TIER_CONFIG.tier_19.monthlyPriceUsd,
      bonusPercentApplied: 0.5,
      description: desc1,
      auditPayload: { bonusKind: 'promo-50pct', streakMonths: 1 },
    });
  });
  await forceImmediateExpirationRecomputation(user.id);
  expect(r1.wasIssued).toBe(true);

  const bonusItemsAfter1 = await db
    .select({ id: kilo_pass_issuance_items.id })
    .from(kilo_pass_issuance_items)
    .where(
      and(
        eq(kilo_pass_issuance_items.kilo_pass_issuance_id, issuanceId1),
        eq(kilo_pass_issuance_items.kind, KiloPassIssuanceItemKind.Bonus)
      )
    );
  expect(bonusItemsAfter1).toHaveLength(1);

  const now2 = new Date('2026-04-01T00:00:00.000Z');
  const { issuanceId: issuanceId2 } = await db.transaction(async tx => {
    return await createOrGetIssuanceHeader(tx, {
      subscriptionId,
      issueMonth: computeIssueMonth(dayjs(now2)),
      source: KiloPassIssuanceSource.Cron,
    });
  });

  const desc2 = `kilo-pass-promo-repeat-${Date.now()}-${Math.random()}`;
  const r2 = await db.transaction(async tx => {
    return await issueBonusCreditsForIssuance(tx, {
      issuanceId: issuanceId2,
      subscriptionId,
      kiloUserId: user.id,
      baseAmountUsd: KILO_PASS_TIER_CONFIG.tier_19.monthlyPriceUsd,
      bonusPercentApplied: 0.5,
      description: desc2,
      auditPayload: { bonusKind: 'promo-50pct', streakMonths: 2 },
    });
  });
  await forceImmediateExpirationRecomputation(user.id);
  expect(r2.wasIssued).toBe(true);
  expect(r2.creditTransactionId).toBeTruthy();

  const promoTransactions = await db
    .select({ id: credit_transactions.id })
    .from(credit_transactions)
    .where(
      and(eq(credit_transactions.kilo_user_id, user.id), eq(credit_transactions.description, desc2))
    );
  expect(promoTransactions).toHaveLength(1);

  const issuance2Items = await db
    .select({ id: kilo_pass_issuance_items.id })
    .from(kilo_pass_issuance_items)
    .where(
      and(
        eq(kilo_pass_issuance_items.kilo_pass_issuance_id, issuanceId2),
        eq(kilo_pass_issuance_items.kind, KiloPassIssuanceItemKind.Bonus)
      )
    );
  expect(issuance2Items).toHaveLength(1);

  const bonusItemsForIssuance1After2 = await db
    .select({ id: kilo_pass_issuance_items.id })
    .from(kilo_pass_issuance_items)
    .where(
      and(
        eq(kilo_pass_issuance_items.kilo_pass_issuance_id, issuanceId1),
        eq(kilo_pass_issuance_items.kind, KiloPassIssuanceItemKind.Bonus)
      )
    );
  expect(bonusItemsForIssuance1After2).toHaveLength(1);

  const bonusItemsForIssuance2After2 = await db
    .select({ id: kilo_pass_issuance_items.id })
    .from(kilo_pass_issuance_items)
    .where(
      and(
        eq(kilo_pass_issuance_items.kilo_pass_issuance_id, issuanceId2),
        eq(kilo_pass_issuance_items.kind, KiloPassIssuanceItemKind.Bonus)
      )
    );
  expect(bonusItemsForIssuance2After2).toHaveLength(1);

  const issuedAudits = await db
    .select({
      result: kilo_pass_audit_log.result,
      related_monthly_issuance_id: kilo_pass_audit_log.related_monthly_issuance_id,
    })
    .from(kilo_pass_audit_log)
    .where(eq(kilo_pass_audit_log.action, KiloPassAuditLogAction.BonusCreditsIssued));

  const issuedForThisUser = issuedAudits.filter(
    r =>
      r.related_monthly_issuance_id === issuanceId1 || r.related_monthly_issuance_id === issuanceId2
  );
  expect(issuedForThisUser).toHaveLength(2);
  expect(issuedForThisUser.map(r => r.result).sort()).toEqual([
    KiloPassAuditLogResult.Success,
    KiloPassAuditLogResult.Success,
  ]);
});

test('promo and bonus are mutually exclusive: parallel calls issue only one', async () => {
  // This test verifies that when promo and bonus issuance are called concurrently
  // for the same issuance, only one of them succeeds (the other is skipped).
  //
  // The concern from the code review report:
  // "Promo + bonus can both be issued under concurrent webhook delivery (non-atomic exclusivity)"
  //
  // The protection mechanism:
  // - Both `issueBonusCreditsForIssuance()` and `issueFirstMonthPromoForIssuance()` call
  //   `lockIssuanceRow()` which does `SELECT ... FOR UPDATE` on the issuance row.
  // - After acquiring the lock, each function checks for the existence of the other type.
  // - This serializes access and prevents both from being issued.
  //
  // NOTE: This test uses Promise.all() to start both transactions concurrently.
  // The FOR UPDATE lock ensures only one transaction can proceed at a time.
  // The second transaction will block until the first commits, then see the
  // first's insert and skip.

  const user = await insertTestUser({ total_microdollars_acquired: 0, microdollars_used: 0 });
  const { subscriptionId } = await createTestSubscription({
    kiloUserId: user.id,
    tier: KiloPassTier.Tier49,
    cadence: KiloPassCadence.Monthly,
  });

  const now = new Date('2026-01-15T12:00:00.000Z');
  const issueMonth = computeIssueMonth(dayjs(now));
  const { issuanceId } = await db.transaction(async tx => {
    return await createOrGetIssuanceHeader(tx, {
      subscriptionId,
      issueMonth,
      source: KiloPassIssuanceSource.StripeInvoice,
      stripeInvoiceId: `inv-concurrent-${Date.now()}-${Math.random()}`,
    });
  });

  const baseAmountUsd = KILO_PASS_TIER_CONFIG.tier_49.monthlyPriceUsd;
  const promoDescription = `kilo-pass-concurrent-promo-${Date.now()}-${Math.random()}`;
  const bonusDescription = `kilo-pass-concurrent-bonus-${Date.now()}-${Math.random()}`;

  // Run promo and bonus issuance concurrently using separate transactions.
  // Each transaction uses a different connection from the pool, allowing true concurrency.
  // The FOR UPDATE lock in lockIssuanceRow() serializes access to the issuance row.
  const [promoResult, bonusResult] = await Promise.all([
    db.transaction(async tx => {
      return await issueBonusCreditsForIssuance(tx, {
        issuanceId,
        subscriptionId,
        kiloUserId: user.id,
        baseAmountUsd,
        bonusPercentApplied: 0.5,
        description: promoDescription,
        auditPayload: { bonusKind: 'promo-50pct' },
      });
    }),
    db.transaction(async tx => {
      return await issueBonusCreditsForIssuance(tx, {
        issuanceId,
        subscriptionId,
        kiloUserId: user.id,
        baseAmountUsd,
        bonusPercentApplied: 0.1,
        description: bonusDescription,
      });
    }),
  ]);

  await forceImmediateExpirationRecomputation(user.id);

  // Exactly one should have been issued, the other should have been skipped.
  const issuedCount = [promoResult.wasIssued, bonusResult.wasIssued].filter(Boolean).length;
  expect(issuedCount).toBe(1);

  // Verify at the database level: only one of promo or bonus should exist.
  const bonusItems = await db
    .select({ id: kilo_pass_issuance_items.id })
    .from(kilo_pass_issuance_items)
    .where(
      and(
        eq(kilo_pass_issuance_items.kilo_pass_issuance_id, issuanceId),
        eq(kilo_pass_issuance_items.kind, KiloPassIssuanceItemKind.Bonus)
      )
    );

  // Mutual exclusivity is now enforced by kind-level idempotency: only one Bonus issuance item.
  expect(bonusItems).toHaveLength(1);

  const bonusAuditLogs = await db
    .select({ result: kilo_pass_audit_log.result, action: kilo_pass_audit_log.action })
    .from(kilo_pass_audit_log)
    .where(
      and(
        eq(kilo_pass_audit_log.related_monthly_issuance_id, issuanceId),
        eq(kilo_pass_audit_log.action, KiloPassAuditLogAction.BonusCreditsIssued)
      )
    );

  const bonusSkipAuditLogs = await db
    .select({ result: kilo_pass_audit_log.result })
    .from(kilo_pass_audit_log)
    .where(
      and(
        eq(kilo_pass_audit_log.related_monthly_issuance_id, issuanceId),
        eq(kilo_pass_audit_log.action, KiloPassAuditLogAction.BonusCreditsSkippedIdempotent)
      )
    );

  const bonusSucceeded = bonusAuditLogs.some(l => l.result === KiloPassAuditLogResult.Success);

  expect(bonusSucceeded).toBe(true);
  expect(bonusSkipAuditLogs.length).toBeGreaterThanOrEqual(1);
});
