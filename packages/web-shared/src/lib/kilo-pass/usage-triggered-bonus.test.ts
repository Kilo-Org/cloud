import { beforeEach, describe, expect, test } from '@jest/globals';

import {
  credit_transactions,
  kilo_pass_audit_log,
  kilo_pass_issuance_items,
  kilo_pass_issuances,
  kilo_pass_subscriptions,
  kilocode_users,
  stripe_dispute_cases,
} from '@kilocode/db/schema';
import * as dbSchema from '@kilocode/db/schema';
import { drizzle } from 'drizzle-orm/node-postgres';
import {
  db,
  cleanupDbForTest,
  pool,
  type DrizzleTransaction,
} from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import {
  KiloPassAuditLogAction,
  KiloPassAuditLogResult,
  KiloPassCadence,
  KiloPassIssuanceItemKind,
  KiloPassIssuanceSource,
  KiloPassPaymentProvider,
  KiloPassTier,
  KiloPassWelcomePromoEligibilityReason,
} from '@kilocode/web-shared/lib/kilo-pass/enums';
import {
  computeMonthlyCadenceBonusPercent,
  getMonthlyPriceUsd,
} from '@kilocode/web-shared/lib/kilo-pass/bonus';
import { KILO_PASS_MONTHLY_WELCOME_PROMO_SECOND_MONTH_CUTOFF } from '@kilocode/web-shared/lib/kilo-pass/constants';
import { maybeIssueKiloPassBonusFromUsageThreshold } from '@kilocode/web-shared/lib/kilo-pass/usage-triggered-bonus';
import { getMonthlyWelcomePromoAccountContext } from '@kilocode/web-shared/lib/kilo-pass/welcome-promo-context';
import {
  StripeDisputeCaseStatus,
  StripeDisputeOwnerClassification,
} from '@kilocode/db/schema-types';
import { and, eq } from 'drizzle-orm';

beforeEach(async () => {
  await cleanupDbForTest();
});

async function seedBaseIssuance(params: {
  kiloUserId: string;
  cadence: KiloPassCadence;
  tier: KiloPassTier;
  issueMonth: string;
  stripeInvoiceId: string | null;
  currentStreakMonths: number;
  nextYearlyIssueAt: string | null;
  startedAtIso?: string | null;
  paymentProvider?: KiloPassPaymentProvider;
  welcomePromoEligibilityReason?: KiloPassWelcomePromoEligibilityReason | null;
  initialWelcomePromoEligibilityReason?: KiloPassWelcomePromoEligibilityReason;
  initialIssuanceCreatedAt?: string;
  issuanceCreatedAt?: string;
  baseAmountUsd?: number;
}) {
  const {
    kiloUserId,
    cadence,
    tier,
    issueMonth,
    stripeInvoiceId,
    currentStreakMonths,
    nextYearlyIssueAt,
    startedAtIso,
    paymentProvider = KiloPassPaymentProvider.Stripe,
    welcomePromoEligibilityReason,
    initialWelcomePromoEligibilityReason,
    initialIssuanceCreatedAt,
    issuanceCreatedAt,
    baseAmountUsd = getMonthlyPriceUsd(tier),
  } = params;

  const providerSubscriptionId = `sub_${Math.random()}`;
  const subscriptionRow = await db
    .insert(kilo_pass_subscriptions)
    .values({
      kilo_user_id: kiloUserId,
      payment_provider: paymentProvider,
      provider_subscription_id: providerSubscriptionId,
      stripe_subscription_id:
        paymentProvider === KiloPassPaymentProvider.Stripe ? providerSubscriptionId : null,
      tier,
      cadence,
      status: 'active',
      cancel_at_period_end: false,
      started_at: startedAtIso ?? new Date('2026-01-01T00:00:00.000Z').toISOString(),
      ended_at: null,
      current_streak_months: currentStreakMonths,
      next_yearly_issue_at: nextYearlyIssueAt,
    })
    .returning({ id: kilo_pass_subscriptions.id });

  const subscriptionId = subscriptionRow[0]?.id;
  if (!subscriptionId) throw new Error('Failed to insert subscription');

  if (initialWelcomePromoEligibilityReason != null && issueMonth !== '2026-01-01') {
    await db.insert(kilo_pass_issuances).values({
      kilo_pass_subscription_id: subscriptionId,
      issue_month: '2026-01-01',
      source: KiloPassIssuanceSource.StripeInvoice,
      stripe_invoice_id: `${stripeInvoiceId ?? 'inv_test'}_initial`,
      initial_welcome_promo_eligibility_reason: initialWelcomePromoEligibilityReason,
      ...(initialIssuanceCreatedAt ? { created_at: initialIssuanceCreatedAt } : {}),
    });
  }

  const issuanceRow = await db
    .insert(kilo_pass_issuances)
    .values({
      kilo_pass_subscription_id: subscriptionId,
      issue_month: issueMonth,
      source: KiloPassIssuanceSource.StripeInvoice,
      stripe_invoice_id: stripeInvoiceId,
      initial_welcome_promo_eligibility_reason:
        welcomePromoEligibilityReason !== undefined
          ? welcomePromoEligibilityReason
          : cadence === KiloPassCadence.Monthly
            ? KiloPassWelcomePromoEligibilityReason.FirstPaymentFingerprintClaim
            : undefined,
      ...(issuanceCreatedAt ? { created_at: issuanceCreatedAt } : {}),
    })
    .returning({ id: kilo_pass_issuances.id });

  const issuanceId = issuanceRow[0]?.id;
  if (!issuanceId) throw new Error('Failed to insert issuance');

  const baseCreditTxId = crypto.randomUUID();
  await db.insert(credit_transactions).values({
    id: baseCreditTxId,
    kilo_user_id: kiloUserId,
    is_free: false,
    amount_microdollars: baseAmountUsd * 1_000_000,
    description: 'seed base credits',
    original_baseline_microdollars_used: 0,
    stripe_payment_id: stripeInvoiceId ?? null,
  });

  await db.insert(kilo_pass_issuance_items).values({
    kilo_pass_issuance_id: issuanceId,
    kind: KiloPassIssuanceItemKind.Base,
    credit_transaction_id: baseCreditTxId,
    amount_usd: baseAmountUsd,
    bonus_percent_applied: null,
  });

  return { subscriptionId, issuanceId };
}

async function seedStripeDisputeCase(params: {
  kiloUserId: string;
  disputeId: string;
  stripeStatus: string | null;
}) {
  await db.insert(stripe_dispute_cases).values({
    stripe_dispute_id: params.disputeId,
    owner_classification: StripeDisputeOwnerClassification.Personal,
    kilo_user_id: params.kiloUserId,
    status: StripeDisputeCaseStatus.NeedsAction,
    stripe_status: params.stripeStatus,
  });
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

describe('maybeIssueKiloPassBonusFromUsageThreshold', () => {
  test('monthly: issues regular bonus once and clears kilo_pass_threshold', async () => {
    const user = await insertTestUser({
      microdollars_used: 20_000_000,
      kilo_pass_threshold: 19_000_000,
    });

    const { issuanceId } = await seedBaseIssuance({
      kiloUserId: user.id,
      cadence: KiloPassCadence.Monthly,
      tier: KiloPassTier.Tier19,
      issueMonth: '2026-01-01',
      stripeInvoiceId: 'inv_test_monthly',
      currentStreakMonths: 2,
      nextYearlyIssueAt: null,
      startedAtIso: '2026-05-01T00:00:00.000Z',
    });

    await maybeIssueKiloPassBonusFromUsageThreshold({
      kiloUserId: user.id,
      nowIso: new Date('2026-01-15T00:00:00.000Z').toISOString(),
      db,
    });

    const bonusItem = await db.query.kilo_pass_issuance_items.findFirst({
      where: and(
        eq(kilo_pass_issuance_items.kilo_pass_issuance_id, issuanceId),
        eq(kilo_pass_issuance_items.kind, KiloPassIssuanceItemKind.Bonus)
      ),
    });
    expect(bonusItem).toBeTruthy();

    const bonusTx = await db.query.credit_transactions.findFirst({
      where: eq(credit_transactions.id, bonusItem?.credit_transaction_id ?? ''),
    });
    expect(bonusTx?.is_free).toBe(true);
    // tier_19 at streak=2 => base 5% + step 5% * 1 = 10% of $19.00 = $1.90.
    expect(bonusTx?.amount_microdollars).toBe(1_900_000);

    const userRow = await db.query.kilocode_users.findFirst({
      where: eq(kilocode_users.id, user.id),
    });
    expect(userRow?.kilo_pass_threshold).toBeNull();
  });

  test.each([
    [1, '2026-10-01', 1_900_000],
    [2, '2026-11-01', 9_500_000],
  ])(
    'new monthly subscription issues the month %s bonus after usage',
    async (currentStreakMonths, issueMonth, expectedMicrodollars) => {
      const user = await insertTestUser({
        microdollars_used: 20_000_000,
        kilo_pass_threshold: 19_000_000,
      });
      const { issuanceId } = await seedBaseIssuance({
        kiloUserId: user.id,
        cadence: KiloPassCadence.Monthly,
        tier: KiloPassTier.Tier19,
        issueMonth,
        stripeInvoiceId: `inv_new_monthly_${currentStreakMonths}`,
        currentStreakMonths,
        nextYearlyIssueAt: null,
        startedAtIso: '2026-10-09T00:00:00.000Z',
        initialWelcomePromoEligibilityReason:
          KiloPassWelcomePromoEligibilityReason.FirstPaymentFingerprintClaim,
      });

      await maybeIssueKiloPassBonusFromUsageThreshold({
        kiloUserId: user.id,
        nowIso: currentStreakMonths === 1 ? '2026-10-15T00:00:00Z' : '2026-11-15T00:00:00Z',
        db,
      });

      const bonusItem = await db.query.kilo_pass_issuance_items.findFirst({
        where: and(
          eq(kilo_pass_issuance_items.kilo_pass_issuance_id, issuanceId),
          eq(kilo_pass_issuance_items.kind, KiloPassIssuanceItemKind.Bonus)
        ),
      });
      const bonusTx = await db.query.credit_transactions.findFirst({
        where: eq(credit_transactions.id, bonusItem?.credit_transaction_id ?? ''),
      });
      expect(bonusTx?.amount_microdollars).toBe(expectedMicrodollars);
    }
  );

  test('monthly: bases the bonus on the credited base when the subscription tier is higher', async () => {
    const user = await insertTestUser({
      microdollars_used: 20_000_000,
      kilo_pass_threshold: 19_000_000,
    });

    // A Google Play switch to tier_199 that Play bills only at renewal: the month credited $19.
    const { issuanceId } = await seedBaseIssuance({
      kiloUserId: user.id,
      cadence: KiloPassCadence.Monthly,
      tier: KiloPassTier.Tier199,
      baseAmountUsd: getMonthlyPriceUsd(KiloPassTier.Tier19),
      issueMonth: '2026-01-01',
      stripeInvoiceId: null,
      currentStreakMonths: 1,
      nextYearlyIssueAt: null,
      paymentProvider: KiloPassPaymentProvider.GooglePlay,
    });

    await maybeIssueKiloPassBonusFromUsageThreshold({
      kiloUserId: user.id,
      nowIso: new Date('2026-01-15T00:00:00.000Z').toISOString(),
      db,
    });

    const bonusItem = await db.query.kilo_pass_issuance_items.findFirst({
      where: and(
        eq(kilo_pass_issuance_items.kilo_pass_issuance_id, issuanceId),
        eq(kilo_pass_issuance_items.kind, KiloPassIssuanceItemKind.Bonus)
      ),
    });
    const bonusTx = await db.query.credit_transactions.findFirst({
      where: eq(credit_transactions.id, bonusItem?.credit_transaction_id ?? ''),
    });
    // First month promo: 50% of the credited $19.00, not of tier_199's $199.00.
    expect(bonusTx?.amount_microdollars).toBe(9_500_000);
  });

  test('monthly: skips usage-triggered bonus when referral_bonus item already exists and clears threshold', async () => {
    const user = await insertTestUser({
      microdollars_used: 55_000_000,
      kilo_pass_threshold: 49_000_000,
    });

    const { issuanceId } = await seedBaseIssuance({
      kiloUserId: user.id,
      cadence: KiloPassCadence.Monthly,
      tier: KiloPassTier.Tier49,
      issueMonth: '2026-01-01',
      stripeInvoiceId: 'inv_test_monthly_referral_bonus_blocks_usage_bonus',
      currentStreakMonths: 1,
      nextYearlyIssueAt: null,
      welcomePromoEligibilityReason: null,
      issuanceCreatedAt: '2026-05-28T12:06:19.999Z',
    });

    const [referralCredit] = await db
      .insert(credit_transactions)
      .values({
        kilo_user_id: user.id,
        amount_microdollars: 24_500_000,
        is_free: true,
        description: 'seed referral bonus credits',
        credit_category: `test-kilo-pass-referral-bonus-${crypto.randomUUID()}`,
      })
      .returning({ id: credit_transactions.id });
    if (!referralCredit) throw new Error('Failed to insert referral credit transaction');

    await db.insert(kilo_pass_issuance_items).values({
      kilo_pass_issuance_id: issuanceId,
      kind: KiloPassIssuanceItemKind.ReferralBonus,
      credit_transaction_id: referralCredit.id,
      amount_usd: 24.5,
      bonus_percent_applied: 0.5,
    });

    await maybeIssueKiloPassBonusFromUsageThreshold({
      kiloUserId: user.id,
      nowIso: new Date('2026-01-15T00:00:00.000Z').toISOString(),
      db,
    });

    const bonusItem = await db.query.kilo_pass_issuance_items.findFirst({
      where: and(
        eq(kilo_pass_issuance_items.kilo_pass_issuance_id, issuanceId),
        eq(kilo_pass_issuance_items.kind, KiloPassIssuanceItemKind.Bonus)
      ),
    });
    expect(bonusItem).toBeFalsy();

    const userRow = await db.query.kilocode_users.findFirst({
      where: eq(kilocode_users.id, user.id),
    });
    expect(userRow?.kilo_pass_threshold).toBeNull();
  });

  test('monthly: pre-May 7 start uses the 10% month-2 ramp (tier_49, streak=2)', async () => {
    const user = await insertTestUser({
      microdollars_used: 55_000_000,
      kilo_pass_threshold: 49_000_000,
    });

    const { issuanceId } = await seedBaseIssuance({
      kiloUserId: user.id,
      cadence: KiloPassCadence.Monthly,
      tier: KiloPassTier.Tier49,
      issueMonth: '2026-02-01',
      stripeInvoiceId: 'inv_test_monthly_month2_legacy',
      currentStreakMonths: 2,
      nextYearlyIssueAt: null,
      startedAtIso: '2026-01-26T23:59:59.000Z',
      initialWelcomePromoEligibilityReason:
        KiloPassWelcomePromoEligibilityReason.FirstPaymentFingerprintClaim,
    });

    await maybeIssueKiloPassBonusFromUsageThreshold({
      kiloUserId: user.id,
      nowIso: new Date('2026-02-15T00:00:00.000Z').toISOString(),
      db,
    });

    const bonusItem = await db.query.kilo_pass_issuance_items.findFirst({
      where: and(
        eq(kilo_pass_issuance_items.kilo_pass_issuance_id, issuanceId),
        eq(kilo_pass_issuance_items.kind, KiloPassIssuanceItemKind.Bonus)
      ),
    });
    expect(bonusItem).toBeTruthy();

    const bonusTx = await db.query.credit_transactions.findFirst({
      where: eq(credit_transactions.id, bonusItem?.credit_transaction_id ?? ''),
    });
    expect(bonusTx?.amount_microdollars).toBe(4_900_000);

    const auditRows = await db
      .select({ payload: kilo_pass_audit_log.payload_json })
      .from(kilo_pass_audit_log)
      .where(
        and(
          eq(kilo_pass_audit_log.action, KiloPassAuditLogAction.BonusCreditsIssued),
          eq(kilo_pass_audit_log.related_monthly_issuance_id, issuanceId)
        )
      );

    const payload = auditRows[0]?.payload ?? null;
    expect(isRecord(payload)).toBe(true);
    if (!isRecord(payload))
      throw new Error('Expected bonus issuance audit payload to be an object');

    const decision = payload.monthlyBonusDecision;
    expect(isRecord(decision)).toBe(true);
    if (!isRecord(decision)) {
      throw new Error('Expected audit payload to include monthlyBonusDecision object');
    }

    expect(decision.streakMonths).toBe(2);
    expect(decision.issueMonth).toBe('2026-02-01');
  });

  test('monthly: first-time start at cutoff => month 2 welcome promo', async () => {
    const user = await insertTestUser({
      microdollars_used: 55_000_000,
      kilo_pass_threshold: 49_000_000,
    });

    const { issuanceId } = await seedBaseIssuance({
      kiloUserId: user.id,
      cadence: KiloPassCadence.Monthly,
      tier: KiloPassTier.Tier49,
      issueMonth: '2026-02-01',
      stripeInvoiceId: 'inv_test_monthly_month2_at_cutoff',
      currentStreakMonths: 2,
      nextYearlyIssueAt: null,
      startedAtIso: KILO_PASS_MONTHLY_WELCOME_PROMO_SECOND_MONTH_CUTOFF.toISOString(),
      initialWelcomePromoEligibilityReason:
        KiloPassWelcomePromoEligibilityReason.FirstPaymentFingerprintClaim,
    });

    await maybeIssueKiloPassBonusFromUsageThreshold({
      kiloUserId: user.id,
      nowIso: new Date('2026-02-15T00:00:00.000Z').toISOString(),
      db,
    });

    const bonusItem = await db.query.kilo_pass_issuance_items.findFirst({
      where: and(
        eq(kilo_pass_issuance_items.kilo_pass_issuance_id, issuanceId),
        eq(kilo_pass_issuance_items.kind, KiloPassIssuanceItemKind.Bonus)
      ),
    });
    expect(bonusItem).toBeTruthy();

    const bonusTx = await db.query.credit_transactions.findFirst({
      where: eq(credit_transactions.id, bonusItem?.credit_transaction_id ?? ''),
    });
    expect(bonusTx?.amount_microdollars).toBe(24_500_000);
  });

  test('monthly: first-time start after cutoff => month 2 welcome promo', async () => {
    const user = await insertTestUser({
      microdollars_used: 55_000_000,
      kilo_pass_threshold: 49_000_000,
    });

    const tier = KiloPassTier.Tier49;
    const streakMonths = 2;
    const startedAtIso = new Date(
      KILO_PASS_MONTHLY_WELCOME_PROMO_SECOND_MONTH_CUTOFF.valueOf() + 1
    ).toISOString();

    const { issuanceId } = await seedBaseIssuance({
      kiloUserId: user.id,
      cadence: KiloPassCadence.Monthly,
      tier,
      issueMonth: '2026-02-01',
      stripeInvoiceId: 'inv_test_monthly_month2_after_cutoff',
      currentStreakMonths: streakMonths,
      nextYearlyIssueAt: null,
      startedAtIso,
      initialWelcomePromoEligibilityReason:
        KiloPassWelcomePromoEligibilityReason.FirstPaymentFingerprintClaim,
    });

    await maybeIssueKiloPassBonusFromUsageThreshold({
      kiloUserId: user.id,
      nowIso: new Date('2026-02-15T00:00:00.000Z').toISOString(),
      db,
    });

    const bonusItem = await db.query.kilo_pass_issuance_items.findFirst({
      where: and(
        eq(kilo_pass_issuance_items.kilo_pass_issuance_id, issuanceId),
        eq(kilo_pass_issuance_items.kind, KiloPassIssuanceItemKind.Bonus)
      ),
    });
    expect(bonusItem).toBeTruthy();

    const bonusTx = await db.query.credit_transactions.findFirst({
      where: eq(credit_transactions.id, bonusItem?.credit_transaction_id ?? ''),
    });

    const expectedBonusPercent = computeMonthlyCadenceBonusPercent({
      tier,
      streakMonths,
      isFirstTimeSubscriberEver: true,
      subscriptionStartedAtIso: startedAtIso,
    });
    const expectedMonthlyPriceUsd = getMonthlyPriceUsd(tier);
    const expectedBonusMicrodollars = Math.round(
      expectedMonthlyPriceUsd * expectedBonusPercent * 1_000_000
    );

    expect(bonusTx?.amount_microdollars).toBe(expectedBonusMicrodollars);
    expect(bonusTx?.amount_microdollars).toBe(24_500_000);

    const auditRows = await db
      .select({ payload: kilo_pass_audit_log.payload_json })
      .from(kilo_pass_audit_log)
      .where(
        and(
          eq(kilo_pass_audit_log.action, KiloPassAuditLogAction.BonusCreditsIssued),
          eq(kilo_pass_audit_log.related_monthly_issuance_id, issuanceId)
        )
      );

    const payload = auditRows[0]?.payload ?? null;
    expect(isRecord(payload)).toBe(true);
    if (!isRecord(payload))
      throw new Error('Expected bonus issuance audit payload to be an object');

    const decision = payload.monthlyBonusDecision;
    expect(isRecord(decision)).toBe(true);
    if (!isRecord(decision)) {
      throw new Error('Expected audit payload to include monthlyBonusDecision object');
    }

    expect(decision.streakMonths).toBe(2);
    expect(decision.startedAt).toBe(startedAtIso);
    expect(decision.issueMonth).toBe('2026-02-01');
  });

  test('monthly: month-3 regression (started before cutoff) => ramp applies', async () => {
    const user = await insertTestUser({
      microdollars_used: 55_000_000,
      kilo_pass_threshold: 49_000_000,
    });

    const { issuanceId } = await seedBaseIssuance({
      kiloUserId: user.id,
      cadence: KiloPassCadence.Monthly,
      tier: KiloPassTier.Tier49,
      issueMonth: '2026-03-01',
      stripeInvoiceId: 'inv_test_monthly_month3_regression',
      currentStreakMonths: 3,
      nextYearlyIssueAt: null,
      startedAtIso: '2026-01-01T00:00:00.000Z',
      initialWelcomePromoEligibilityReason:
        KiloPassWelcomePromoEligibilityReason.FirstPaymentFingerprintClaim,
    });

    await maybeIssueKiloPassBonusFromUsageThreshold({
      kiloUserId: user.id,
      nowIso: new Date('2026-03-15T00:00:00.000Z').toISOString(),
      db,
    });

    const bonusItem = await db.query.kilo_pass_issuance_items.findFirst({
      where: and(
        eq(kilo_pass_issuance_items.kilo_pass_issuance_id, issuanceId),
        eq(kilo_pass_issuance_items.kind, KiloPassIssuanceItemKind.Bonus)
      ),
    });
    expect(bonusItem).toBeTruthy();

    const bonusTx = await db.query.credit_transactions.findFirst({
      where: eq(credit_transactions.id, bonusItem?.credit_transaction_id ?? ''),
    });
    // tier_49 at streak=3 => base 5% + step 5% * 2 = 15% of $49.00 = $7.35.
    expect(bonusTx?.amount_microdollars).toBe(7_350_000);
  });

  test('monthly: issues first-month promo when eligible and clears kilo_pass_threshold', async () => {
    const user = await insertTestUser({
      microdollars_used: 20_000_000,
      kilo_pass_threshold: 19_000_000,
    });

    const { issuanceId } = await seedBaseIssuance({
      kiloUserId: user.id,
      cadence: KiloPassCadence.Monthly,
      tier: KiloPassTier.Tier19,
      issueMonth: '2026-01-01',
      stripeInvoiceId: 'inv_test_monthly_promo',
      currentStreakMonths: 1,
      nextYearlyIssueAt: null,
    });

    await maybeIssueKiloPassBonusFromUsageThreshold({
      kiloUserId: user.id,
      nowIso: new Date('2026-01-15T00:00:00.000Z').toISOString(),
      db,
    });

    const bonusItem = await db.query.kilo_pass_issuance_items.findFirst({
      where: and(
        eq(kilo_pass_issuance_items.kilo_pass_issuance_id, issuanceId),
        eq(kilo_pass_issuance_items.kind, KiloPassIssuanceItemKind.Bonus)
      ),
    });
    expect(bonusItem).toBeTruthy();

    const bonusTx = await db.query.credit_transactions.findFirst({
      where: eq(credit_transactions.id, bonusItem?.credit_transaction_id ?? ''),
    });
    expect(bonusTx?.is_free).toBe(true);
    expect(bonusTx?.description).toBe('Kilo Pass promo 50% bonus (tier_19, streak=1)');
    expect(bonusTx?.amount_microdollars).toBe(9_500_000);

    const auditRows = await db
      .select({ payload: kilo_pass_audit_log.payload_json })
      .from(kilo_pass_audit_log)
      .where(
        and(
          eq(kilo_pass_audit_log.action, KiloPassAuditLogAction.BonusCreditsIssued),
          eq(kilo_pass_audit_log.related_monthly_issuance_id, issuanceId)
        )
      );

    const payload = auditRows[0]?.payload ?? null;
    expect(isRecord(payload)).toBe(true);
    if (!isRecord(payload))
      throw new Error('Expected bonus issuance audit payload to be an object');
    expect(payload.bonusKind).toBe('promo-50pct');

    const userRow = await db.query.kilocode_users.findFirst({
      where: eq(kilocode_users.id, user.id),
    });
    expect(userRow?.kilo_pass_threshold).toBeNull();
  });

  test('monthly: pre-gate Stripe issuance with no decision receives first-month promo', async () => {
    const user = await insertTestUser({
      microdollars_used: 20_000_000,
      kilo_pass_threshold: 19_000_000,
    });
    const { issuanceId } = await seedBaseIssuance({
      kiloUserId: user.id,
      cadence: KiloPassCadence.Monthly,
      tier: KiloPassTier.Tier19,
      issueMonth: '2026-05-01',
      stripeInvoiceId: 'inv_test_pre_gate_null_reason',
      currentStreakMonths: 1,
      nextYearlyIssueAt: null,
      welcomePromoEligibilityReason: null,
      issuanceCreatedAt: '2026-05-28T12:06:19.999Z',
    });

    await maybeIssueKiloPassBonusFromUsageThreshold({
      kiloUserId: user.id,
      nowIso: '2026-06-01T00:00:00.000Z',
      db,
    });

    const bonusItem = await db.query.kilo_pass_issuance_items.findFirst({
      where: and(
        eq(kilo_pass_issuance_items.kilo_pass_issuance_id, issuanceId),
        eq(kilo_pass_issuance_items.kind, KiloPassIssuanceItemKind.Bonus)
      ),
    });
    const bonusTx = await db.query.credit_transactions.findFirst({
      where: eq(credit_transactions.id, bonusItem?.credit_transaction_id ?? ''),
    });
    expect(bonusTx?.amount_microdollars).toBe(9_500_000);

    const audit = await db.query.kilo_pass_audit_log.findFirst({
      where: and(
        eq(kilo_pass_audit_log.action, KiloPassAuditLogAction.BonusCreditsIssued),
        eq(kilo_pass_audit_log.related_monthly_issuance_id, issuanceId)
      ),
    });
    const monthlyDecision = isRecord(audit?.payload_json)
      ? audit.payload_json.monthlyBonusDecision
      : null;
    expect(monthlyDecision).toEqual(
      expect.objectContaining({ welcomePromoPolicy: 'account-history-only' })
    );
  });

  test('monthly: Stripe issuance at gate boundary with no decision receives ramp bonus', async () => {
    const user = await insertTestUser({
      microdollars_used: 20_000_000,
      kilo_pass_threshold: 19_000_000,
    });
    const { issuanceId } = await seedBaseIssuance({
      kiloUserId: user.id,
      cadence: KiloPassCadence.Monthly,
      tier: KiloPassTier.Tier19,
      issueMonth: '2026-05-01',
      stripeInvoiceId: 'inv_test_at_gate_null_reason',
      currentStreakMonths: 1,
      nextYearlyIssueAt: null,
      welcomePromoEligibilityReason: null,
      issuanceCreatedAt: '2026-05-28T12:06:20.000Z',
    });

    await maybeIssueKiloPassBonusFromUsageThreshold({
      kiloUserId: user.id,
      nowIso: '2026-06-01T00:00:00.000Z',
      db,
    });

    const bonusItem = await db.query.kilo_pass_issuance_items.findFirst({
      where: and(
        eq(kilo_pass_issuance_items.kilo_pass_issuance_id, issuanceId),
        eq(kilo_pass_issuance_items.kind, KiloPassIssuanceItemKind.Bonus)
      ),
    });
    const bonusTx = await db.query.credit_transactions.findFirst({
      where: eq(credit_transactions.id, bonusItem?.credit_transaction_id ?? ''),
    });
    expect(bonusTx?.amount_microdollars).toBe(950_000);
  });

  test('monthly: reused card eligibility issues regular ramp bonus instead of first-month promo', async () => {
    const user = await insertTestUser({
      microdollars_used: 20_000_000,
      kilo_pass_threshold: 19_000_000,
    });

    const { issuanceId } = await seedBaseIssuance({
      kiloUserId: user.id,
      cadence: KiloPassCadence.Monthly,
      tier: KiloPassTier.Tier19,
      issueMonth: '2026-01-01',
      stripeInvoiceId: 'inv_test_reused_card',
      currentStreakMonths: 1,
      nextYearlyIssueAt: null,
      welcomePromoEligibilityReason:
        KiloPassWelcomePromoEligibilityReason.FingerprintPreviouslyClaimed,
    });

    await maybeIssueKiloPassBonusFromUsageThreshold({
      kiloUserId: user.id,
      nowIso: new Date('2026-01-15T00:00:00.000Z').toISOString(),
      db,
    });

    const bonusItem = await db.query.kilo_pass_issuance_items.findFirst({
      where: and(
        eq(kilo_pass_issuance_items.kilo_pass_issuance_id, issuanceId),
        eq(kilo_pass_issuance_items.kind, KiloPassIssuanceItemKind.Bonus)
      ),
    });
    const bonusTx = await db.query.credit_transactions.findFirst({
      where: eq(credit_transactions.id, bonusItem?.credit_transaction_id ?? ''),
    });

    expect(bonusTx?.description).toBe('Kilo Pass monthly bonus (tier_19, streak=1)');
    expect(bonusTx?.amount_microdollars).toBe(950_000);

    const audit = await db.query.kilo_pass_audit_log.findFirst({
      where: and(
        eq(kilo_pass_audit_log.action, KiloPassAuditLogAction.BonusCreditsIssued),
        eq(kilo_pass_audit_log.related_monthly_issuance_id, issuanceId)
      ),
    });
    const payload = audit?.payload_json;
    expect(isRecord(payload)).toBe(true);
    if (!isRecord(payload)) throw new Error('Expected audit payload to be an object');
    expect(payload.bonusKind).toBe('monthly-ramp');
  });

  test('monthly: tier_19 with prior subscription and streak=1 issues regular bonus (no first-time promo) and clears kilo_pass_threshold', async () => {
    const user = await insertTestUser({
      microdollars_used: 20_000_000,
      kilo_pass_threshold: 19_000_000,
    });

    // Prior subscription makes the user ineligible for the first-month promo.
    const priorStripeSubscriptionId = `sub_prior_${Math.random()}`;
    await db.insert(kilo_pass_subscriptions).values({
      kilo_user_id: user.id,
      provider_subscription_id: priorStripeSubscriptionId,
      stripe_subscription_id: priorStripeSubscriptionId,
      tier: KiloPassTier.Tier19,
      cadence: KiloPassCadence.Monthly,
      status: 'canceled',
      cancel_at_period_end: false,
      started_at: new Date('2025-01-01T00:00:00.000Z').toISOString(),
      ended_at: new Date('2025-02-01T00:00:00.000Z').toISOString(),
      current_streak_months: 0,
      next_yearly_issue_at: null,
    });

    const { issuanceId } = await seedBaseIssuance({
      kiloUserId: user.id,
      cadence: KiloPassCadence.Monthly,
      tier: KiloPassTier.Tier19,
      issueMonth: '2026-01-01',
      stripeInvoiceId: 'inv_test_monthly_zero',
      currentStreakMonths: 1,
      nextYearlyIssueAt: null,
      welcomePromoEligibilityReason: null,
      issuanceCreatedAt: '2026-05-28T12:06:19.999Z',
    });

    await maybeIssueKiloPassBonusFromUsageThreshold({
      kiloUserId: user.id,
      nowIso: new Date('2026-01-15T00:00:00.000Z').toISOString(),
      db,
    });

    const bonusItem = await db.query.kilo_pass_issuance_items.findFirst({
      where: and(
        eq(kilo_pass_issuance_items.kilo_pass_issuance_id, issuanceId),
        eq(kilo_pass_issuance_items.kind, KiloPassIssuanceItemKind.Bonus)
      ),
    });
    expect(bonusItem).toBeTruthy();

    const bonusTx = await db.query.credit_transactions.findFirst({
      where: eq(credit_transactions.id, bonusItem?.credit_transaction_id ?? ''),
    });
    // tier_19 at streak=1 => 5% of $19.00 = $0.95.
    expect(bonusTx?.amount_microdollars).toBe(950_000);

    const promoItems = await db
      .select({ id: kilo_pass_issuance_items.id })
      .from(kilo_pass_issuance_items)
      .where(
        and(
          eq(kilo_pass_issuance_items.kilo_pass_issuance_id, issuanceId),
          eq(kilo_pass_issuance_items.kind, KiloPassIssuanceItemKind.PromoFirstMonth50Pct)
        )
      );
    expect(promoItems).toHaveLength(0);

    const userRow = await db.query.kilocode_users.findFirst({
      where: eq(kilocode_users.id, user.id),
    });
    expect(userRow?.kilo_pass_threshold).toBeNull();
  });

  test('welcome promo account context loads prior-subscription and initial-issuance data in one query', async () => {
    const user = await insertTestUser();
    const { subscriptionId } = await seedBaseIssuance({
      kiloUserId: user.id,
      cadence: KiloPassCadence.Monthly,
      tier: KiloPassTier.Tier19,
      issueMonth: '2026-10-01',
      stripeInvoiceId: 'inv_test_welcome_promo_single_query',
      currentStreakMonths: 1,
      nextYearlyIssueAt: null,
      initialWelcomePromoEligibilityReason:
        KiloPassWelcomePromoEligibilityReason.FirstPaymentFingerprintClaim,
      initialIssuanceCreatedAt: '2026-05-28T12:06:19.999Z',
      welcomePromoEligibilityReason: null,
    });

    const statements: string[] = [];
    const countingDb = drizzle(pool, {
      schema: dbSchema,
      logger: { logQuery: query => statements.push(query) },
    });
    const context = await getMonthlyWelcomePromoAccountContext(countingDb, {
      kiloUserId: user.id,
      subscriptionId,
      paymentProvider: KiloPassPaymentProvider.Stripe,
    });

    expect(statements).toHaveLength(1);
    expect(context).toEqual({
      isFirstTimeSubscriberEver: true,
      welcomePromoPolicy: 'account-history-only',
      welcomePromoEligibilityReason:
        KiloPassWelcomePromoEligibilityReason.FirstPaymentFingerprintClaim,
    });
  });

  test('welcome promo account context ignores Stripe issuance eligibility for app store subscriptions', async () => {
    const user = await insertTestUser();
    const { subscriptionId } = await seedBaseIssuance({
      kiloUserId: user.id,
      cadence: KiloPassCadence.Monthly,
      tier: KiloPassTier.Tier19,
      issueMonth: '2026-01-01',
      stripeInvoiceId: null,
      currentStreakMonths: 1,
      nextYearlyIssueAt: null,
      paymentProvider: KiloPassPaymentProvider.AppStore,
      welcomePromoEligibilityReason:
        KiloPassWelcomePromoEligibilityReason.FirstPaymentFingerprintClaim,
    });

    const context = await getMonthlyWelcomePromoAccountContext(db, {
      kiloUserId: user.id,
      subscriptionId,
      paymentProvider: KiloPassPaymentProvider.AppStore,
    });

    expect(context).toEqual({
      isFirstTimeSubscriberEver: true,
      welcomePromoPolicy: 'account-history-only',
      welcomePromoEligibilityReason: null,
    });
  });

  test('loads the bonus execution plan once inside the transaction after locking kilocode_users', async () => {
    const user = await insertTestUser({
      microdollars_used: 20_000_000,
      kilo_pass_threshold: 19_000_000,
    });
    await seedBaseIssuance({
      kiloUserId: user.id,
      cadence: KiloPassCadence.Monthly,
      tier: KiloPassTier.Tier19,
      issueMonth: '2026-01-01',
      stripeInvoiceId: 'inv_test_preload_ordering',
      currentStreakMonths: 1,
      nextYearlyIssueAt: null,
    });

    const statements: string[] = [];
    const countingDb = drizzle(pool, {
      schema: dbSchema,
      logger: { logQuery: query => statements.push(query) },
    });

    await maybeIssueKiloPassBonusFromUsageThreshold({
      kiloUserId: user.id,
      nowIso: new Date('2026-01-15T00:00:00.000Z').toISOString(),
      db: countingDb,
    });

    const userLockIndex = statements.findIndex(
      query => /kilocode_users/i.test(query) && /for update/i.test(query)
    );
    expect(userLockIndex).toBeGreaterThanOrEqual(0);

    const subscriptionStateIndices = statements
      .map((query, index) => ({ query, index }))
      .filter(
        ({ query }) =>
          /kilo_pass_subscriptions/i.test(query) && /kilo_pass_pause_events/i.test(query)
      )
      .map(({ index }) => index);
    expect(subscriptionStateIndices).toHaveLength(1);
    expect(subscriptionStateIndices[0]).toBeGreaterThan(userLockIndex);

    const welcomePromoIndex = statements.findIndex(query => /prior_subscription/i.test(query));
    expect(welcomePromoIndex).toBeGreaterThan(userLockIndex);

    const preLockPlanQueries = statements
      .slice(0, userLockIndex)
      .filter(
        query =>
          /kilo_pass_subscriptions/i.test(query) ||
          /kilo_pass_issuance_items/i.test(query) ||
          /prior_subscription/i.test(query)
      );
    expect(preLockPlanQueries).toHaveLength(0);
  });

  test.each([
    ['null threshold', null],
    ['unmet threshold', 50_000_000],
  ] as const)(
    'does not acquire FOR UPDATE or open a transaction on %s no-op',
    async (_label, kiloPassThreshold) => {
      const user = await insertTestUser({
        microdollars_used: 20_000_000,
        kilo_pass_threshold: kiloPassThreshold,
      });

      const statements: string[] = [];
      const countingDb = drizzle(pool, {
        schema: dbSchema,
        logger: { logQuery: query => statements.push(query) },
      });

      await maybeIssueKiloPassBonusFromUsageThreshold({
        kiloUserId: user.id,
        nowIso: new Date('2026-01-15T00:00:00.000Z').toISOString(),
        db: countingDb,
      });

      expect(statements.some(query => /kilocode_users/i.test(query))).toBe(true);
      expect(statements.some(query => /for update/i.test(query))).toBe(false);
      expect(statements.some(query => /^\s*(begin|commit|rollback)\b/i.test(query))).toBe(false);
    }
  );

  test('re-checks kilo_pass_threshold inside the transaction and aborts when it rises above usage concurrently', async () => {
    const user = await insertTestUser({
      microdollars_used: 55_000_000,
      kilo_pass_threshold: 49_000_000,
    });
    const { issuanceId } = await seedBaseIssuance({
      kiloUserId: user.id,
      cadence: KiloPassCadence.Monthly,
      tier: KiloPassTier.Tier49,
      issueMonth: '2026-02-01',
      stripeInvoiceId: 'inv_test_threshold_change_reload',
      currentStreakMonths: 2,
      nextYearlyIssueAt: null,
    });

    const statements: string[] = [];
    const countingDb = drizzle(pool, {
      schema: dbSchema,
      logger: { logQuery: query => statements.push(query) },
    });
    const racingDb = new Proxy(countingDb, {
      get(target, prop) {
        if (prop === 'transaction') {
          return async (callback: (tx: DrizzleTransaction) => Promise<unknown>) => {
            await db
              .update(kilocode_users)
              .set({ kilo_pass_threshold: 60_000_000 })
              .where(eq(kilocode_users.id, user.id));
            return target.transaction(callback);
          };
        }
        const value = Reflect.get(target, prop);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as typeof countingDb;

    await maybeIssueKiloPassBonusFromUsageThreshold({
      kiloUserId: user.id,
      nowIso: new Date('2026-02-15T00:00:00.000Z').toISOString(),
      db: racingDb,
    });

    const userLockIndex = statements.findIndex(
      query => /kilocode_users/i.test(query) && /for update/i.test(query)
    );
    expect(userLockIndex).toBeGreaterThanOrEqual(0);

    const subscriptionStateIndices = statements
      .map((query, index) => ({ query, index }))
      .filter(
        ({ query }) =>
          /kilo_pass_subscriptions/i.test(query) && /kilo_pass_pause_events/i.test(query)
      )
      .map(({ index }) => index);
    expect(subscriptionStateIndices).toHaveLength(0);

    const bonusItems = await db.query.kilo_pass_issuance_items.findMany({
      where: and(
        eq(kilo_pass_issuance_items.kilo_pass_issuance_id, issuanceId),
        eq(kilo_pass_issuance_items.kind, KiloPassIssuanceItemKind.Bonus)
      ),
    });
    expect(bonusItems).toHaveLength(0);

    const userRow = await db.query.kilocode_users.findFirst({
      where: eq(kilocode_users.id, user.id),
    });
    expect(userRow?.kilo_pass_threshold).toBe(60_000_000);
  });

  test('applies a concurrent subscription change made before the transaction', async () => {
    const user = await insertTestUser({
      microdollars_used: 55_000_000,
      kilo_pass_threshold: 49_000_000,
    });
    const { subscriptionId, issuanceId } = await seedBaseIssuance({
      kiloUserId: user.id,
      cadence: KiloPassCadence.Monthly,
      tier: KiloPassTier.Tier49,
      issueMonth: '2026-02-01',
      stripeInvoiceId: 'inv_test_subscription_change_revalidation',
      currentStreakMonths: 2,
      nextYearlyIssueAt: null,
    });

    const racingDb = new Proxy(db, {
      get(target, prop) {
        if (prop === 'transaction') {
          return async (callback: (tx: DrizzleTransaction) => Promise<unknown>) => {
            await db
              .update(kilo_pass_subscriptions)
              .set({ status: 'canceled' })
              .where(eq(kilo_pass_subscriptions.id, subscriptionId));
            return target.transaction(callback);
          };
        }
        const value = Reflect.get(target, prop);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as typeof db;

    await maybeIssueKiloPassBonusFromUsageThreshold({
      kiloUserId: user.id,
      nowIso: new Date('2026-02-15T00:00:00.000Z').toISOString(),
      db: racingDb,
    });

    const bonusItems = await db.query.kilo_pass_issuance_items.findMany({
      where: and(
        eq(kilo_pass_issuance_items.kilo_pass_issuance_id, issuanceId),
        eq(kilo_pass_issuance_items.kind, KiloPassIssuanceItemKind.Bonus)
      ),
    });
    expect(bonusItems).toHaveLength(0);

    const userRow = await db.query.kilocode_users.findFirst({
      where: eq(kilocode_users.id, user.id),
    });
    expect(userRow?.kilo_pass_threshold).toBeNull();
  });

  test('applies a concurrent bonus-like issuance item made before the transaction', async () => {
    const user = await insertTestUser({
      microdollars_used: 20_000_000,
      kilo_pass_threshold: 19_000_000,
    });
    const { issuanceId } = await seedBaseIssuance({
      kiloUserId: user.id,
      cadence: KiloPassCadence.Monthly,
      tier: KiloPassTier.Tier19,
      issueMonth: '2026-01-01',
      stripeInvoiceId: 'inv_test_item_change_revalidation',
      currentStreakMonths: 1,
      nextYearlyIssueAt: null,
    });

    const racingDb = new Proxy(db, {
      get(target, prop) {
        if (prop === 'transaction') {
          return async (callback: (tx: DrizzleTransaction) => Promise<unknown>) => {
            const [referralCredit] = await db
              .insert(credit_transactions)
              .values({
                kilo_user_id: user.id,
                amount_microdollars: 1_900_000,
                is_free: true,
                description: 'concurrent referral bonus credits',
                credit_category: `test-kilo-pass-race-referral-${crypto.randomUUID()}`,
              })
              .returning({ id: credit_transactions.id });
            if (!referralCredit) throw new Error('Failed to insert referral credit transaction');
            await db.insert(kilo_pass_issuance_items).values({
              kilo_pass_issuance_id: issuanceId,
              kind: KiloPassIssuanceItemKind.ReferralBonus,
              credit_transaction_id: referralCredit.id,
              amount_usd: 1.9,
              bonus_percent_applied: 0.5,
            });
            return target.transaction(callback);
          };
        }
        const value = Reflect.get(target, prop);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as typeof db;

    await maybeIssueKiloPassBonusFromUsageThreshold({
      kiloUserId: user.id,
      nowIso: new Date('2026-01-15T00:00:00.000Z').toISOString(),
      db: racingDb,
    });

    const bonusItems = await db.query.kilo_pass_issuance_items.findMany({
      where: and(
        eq(kilo_pass_issuance_items.kilo_pass_issuance_id, issuanceId),
        eq(kilo_pass_issuance_items.kind, KiloPassIssuanceItemKind.Bonus)
      ),
    });
    expect(bonusItems).toHaveLength(0);

    const userRow = await db.query.kilocode_users.findFirst({
      where: eq(kilocode_users.id, user.id),
    });
    expect(userRow?.kilo_pass_threshold).toBeNull();
  });

  test('applies a concurrent Google Play base refund made before the transaction', async () => {
    const user = await insertTestUser({
      microdollars_used: 20_000_000,
      kilo_pass_threshold: 19_000_000,
    });
    const { issuanceId } = await seedBaseIssuance({
      kiloUserId: user.id,
      cadence: KiloPassCadence.Monthly,
      tier: KiloPassTier.Tier19,
      issueMonth: '2026-01-01',
      stripeInvoiceId: null,
      currentStreakMonths: 1,
      nextYearlyIssueAt: null,
      paymentProvider: KiloPassPaymentProvider.GooglePlay,
    });
    const baseItem = await db.query.kilo_pass_issuance_items.findFirst({
      where: and(
        eq(kilo_pass_issuance_items.kilo_pass_issuance_id, issuanceId),
        eq(kilo_pass_issuance_items.kind, KiloPassIssuanceItemKind.Base)
      ),
    });
    if (!baseItem) throw new Error('Failed to load seeded base issuance item');
    const baseCreditTransactionId = baseItem.credit_transaction_id;

    const racingDb = new Proxy(db, {
      get(target, prop) {
        if (prop === 'transaction') {
          return async (callback: (tx: DrizzleTransaction) => Promise<unknown>) => {
            await db.insert(credit_transactions).values({
              kilo_user_id: user.id,
              amount_microdollars: -1_900_000,
              is_free: false,
              description: 'concurrent Google Play base refund',
              credit_category: `kilo-pass-store-refund:google_play:test:base:${baseCreditTransactionId}`,
            });
            return target.transaction(callback);
          };
        }
        const value = Reflect.get(target, prop);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as typeof db;

    await maybeIssueKiloPassBonusFromUsageThreshold({
      kiloUserId: user.id,
      nowIso: new Date('2026-01-15T00:00:00.000Z').toISOString(),
      db: racingDb,
    });

    const bonusItems = await db.query.kilo_pass_issuance_items.findMany({
      where: and(
        eq(kilo_pass_issuance_items.kilo_pass_issuance_id, issuanceId),
        eq(kilo_pass_issuance_items.kind, KiloPassIssuanceItemKind.Bonus)
      ),
    });
    expect(bonusItems).toHaveLength(0);

    const userRow = await db.query.kilocode_users.findFirst({
      where: eq(kilocode_users.id, user.id),
    });
    expect(userRow?.kilo_pass_threshold).toBeNull();
  });

  test('applies a concurrent welcome-promo context change made before the transaction', async () => {
    const user = await insertTestUser({
      microdollars_used: 20_000_000,
      kilo_pass_threshold: 19_000_000,
    });
    const { issuanceId } = await seedBaseIssuance({
      kiloUserId: user.id,
      cadence: KiloPassCadence.Monthly,
      tier: KiloPassTier.Tier19,
      issueMonth: '2026-01-01',
      stripeInvoiceId: 'inv_test_promo_context_revalidation',
      currentStreakMonths: 1,
      nextYearlyIssueAt: null,
      startedAtIso: '2026-01-01T00:00:00.000Z',
    });

    const racingDb = new Proxy(db, {
      get(target, prop) {
        if (prop === 'transaction') {
          return async (callback: (tx: DrizzleTransaction) => Promise<unknown>) => {
            const priorProviderSubscriptionId = `sub_prior_race_${Math.random()}`;
            await db.insert(kilo_pass_subscriptions).values({
              kilo_user_id: user.id,
              payment_provider: KiloPassPaymentProvider.Stripe,
              provider_subscription_id: priorProviderSubscriptionId,
              stripe_subscription_id: priorProviderSubscriptionId,
              tier: KiloPassTier.Tier19,
              cadence: KiloPassCadence.Monthly,
              status: 'canceled',
              cancel_at_period_end: false,
              started_at: '2025-01-01T00:00:00.000Z',
              ended_at: '2025-02-01T00:00:00.000Z',
              current_streak_months: 0,
              next_yearly_issue_at: null,
            });
            return target.transaction(callback);
          };
        }
        const value = Reflect.get(target, prop);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as typeof db;

    await maybeIssueKiloPassBonusFromUsageThreshold({
      kiloUserId: user.id,
      nowIso: new Date('2026-01-15T00:00:00.000Z').toISOString(),
      db: racingDb,
    });

    const bonusItem = await db.query.kilo_pass_issuance_items.findFirst({
      where: and(
        eq(kilo_pass_issuance_items.kilo_pass_issuance_id, issuanceId),
        eq(kilo_pass_issuance_items.kind, KiloPassIssuanceItemKind.Bonus)
      ),
    });
    expect(bonusItem).toBeTruthy();
    const bonusTx = await db.query.credit_transactions.findFirst({
      where: eq(credit_transactions.id, bonusItem?.credit_transaction_id ?? ''),
    });
    // The concurrent prior subscription makes the user ineligible for the 50% promo,
    // so the regular 5% month-1 ramp applies instead.
    expect(bonusTx?.amount_microdollars).toBe(950_000);

    const userRow = await db.query.kilocode_users.findFirst({
      where: eq(kilocode_users.id, user.id),
    });
    expect(userRow?.kilo_pass_threshold).toBeNull();
  });

  test('yearly: does not create an empty issuance header when no base issuance exists', async () => {
    const user = await insertTestUser({
      microdollars_used: 55_000_000,
      kilo_pass_threshold: 49_000_000,
    });
    const providerSubscriptionId = `sub_yearly_missing_${Math.random()}`;
    const [subscription] = await db
      .insert(kilo_pass_subscriptions)
      .values({
        kilo_user_id: user.id,
        payment_provider: KiloPassPaymentProvider.Stripe,
        provider_subscription_id: providerSubscriptionId,
        stripe_subscription_id: providerSubscriptionId,
        tier: KiloPassTier.Tier49,
        cadence: KiloPassCadence.Yearly,
        status: 'active',
        cancel_at_period_end: false,
        started_at: '2026-01-01T00:00:00.000Z',
        ended_at: null,
        current_streak_months: 0,
        next_yearly_issue_at: '2026-02-01T00:00:00.000Z',
      })
      .returning({ id: kilo_pass_subscriptions.id });
    if (!subscription) throw new Error('Failed to insert yearly subscription');

    const issuancesBefore = await db
      .select({ id: kilo_pass_issuances.id })
      .from(kilo_pass_issuances)
      .where(eq(kilo_pass_issuances.kilo_pass_subscription_id, subscription.id));

    await maybeIssueKiloPassBonusFromUsageThreshold({
      kiloUserId: user.id,
      nowIso: new Date('2026-01-15T00:00:00.000Z').toISOString(),
      db,
    });

    const issuancesAfter = await db
      .select({ id: kilo_pass_issuances.id })
      .from(kilo_pass_issuances)
      .where(eq(kilo_pass_issuances.kilo_pass_subscription_id, subscription.id));
    expect(issuancesAfter).toHaveLength(issuancesBefore.length);

    const userRow = await db.query.kilocode_users.findFirst({
      where: eq(kilocode_users.id, user.id),
    });
    expect(userRow?.kilo_pass_threshold).toBeNull();
  });

  test('yearly: issues month-1 bonus (invoice issuance) when threshold is exceeded', async () => {
    const user = await insertTestUser({
      microdollars_used: 55_000_000,
      kilo_pass_threshold: 49_000_000,
    });

    const { issuanceId } = await seedBaseIssuance({
      kiloUserId: user.id,
      cadence: KiloPassCadence.Yearly,
      tier: KiloPassTier.Tier49,
      issueMonth: '2026-01-01',
      stripeInvoiceId: 'inv_test_yearly',
      currentStreakMonths: 0,
      nextYearlyIssueAt: new Date('2026-02-01T00:00:00.000Z').toISOString(),
    });

    await maybeIssueKiloPassBonusFromUsageThreshold({
      kiloUserId: user.id,
      nowIso: new Date('2026-01-15T00:00:00.000Z').toISOString(),
      db,
    });

    const bonusItem = await db.query.kilo_pass_issuance_items.findFirst({
      where: and(
        eq(kilo_pass_issuance_items.kilo_pass_issuance_id, issuanceId),
        eq(kilo_pass_issuance_items.kind, KiloPassIssuanceItemKind.Bonus)
      ),
    });
    expect(bonusItem).toBeTruthy();

    const bonusTx = await db.query.credit_transactions.findFirst({
      where: eq(credit_transactions.id, bonusItem?.credit_transaction_id ?? ''),
    });
    expect(bonusTx?.is_free).toBe(true);
    expect(bonusTx?.amount_microdollars).toBe(24_500_000);

    const userRow = await db.query.kilocode_users.findFirst({
      where: eq(kilocode_users.id, user.id),
    });
    expect(userRow?.kilo_pass_threshold).toBeNull();
  });

  test.each(['refund', 'fraud'] as const)(
    'monthly: Stripe %s adverse payment event blocks bonus and clears threshold',
    async adverseEvent => {
      const user = await insertTestUser({
        microdollars_used: 20_000_000,
        kilo_pass_threshold: 19_000_000,
      });
      const invoiceId = `inv_test_stripe_${adverseEvent}`;
      const { issuanceId } = await seedBaseIssuance({
        kiloUserId: user.id,
        cadence: KiloPassCadence.Monthly,
        tier: KiloPassTier.Tier19,
        issueMonth: '2026-01-01',
        stripeInvoiceId: invoiceId,
        currentStreakMonths: 2,
        nextYearlyIssueAt: null,
        startedAtIso: '2026-05-01T00:00:00.000Z',
      });
      await db.insert(kilo_pass_audit_log).values({
        action: KiloPassAuditLogAction.StripeWebhookReceived,
        result: KiloPassAuditLogResult.Success,
        kilo_user_id: user.id,
        stripe_invoice_id: invoiceId,
        payload_json: {
          scope: 'personal_kilo_pass_adverse_payment',
          adverseEvent,
          type: adverseEvent === 'refund' ? 'charge.refunded' : 'charge.updated',
        },
      });

      await maybeIssueKiloPassBonusFromUsageThreshold({
        kiloUserId: user.id,
        nowIso: new Date('2026-01-15T00:00:00.000Z').toISOString(),
        db,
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

      const userRow = await db.query.kilocode_users.findFirst({
        where: eq(kilocode_users.id, user.id),
      });
      expect(userRow?.kilo_pass_threshold).toBeNull();
    }
  );

  test.each([null, 'needs_response', 'under_review', 'lost', 'prevented'])(
    'monthly: Stripe dispute with status %s blocks bonus and clears threshold',
    async stripeStatus => {
      const user = await insertTestUser({
        microdollars_used: 20_000_000,
        kilo_pass_threshold: 19_000_000,
      });
      const { issuanceId } = await seedBaseIssuance({
        kiloUserId: user.id,
        cadence: KiloPassCadence.Monthly,
        tier: KiloPassTier.Tier19,
        issueMonth: '2026-01-01',
        stripeInvoiceId: `inv_test_dispute_${stripeStatus ?? 'null'}`,
        currentStreakMonths: 2,
        nextYearlyIssueAt: null,
        startedAtIso: '2026-05-01T00:00:00.000Z',
      });
      await seedStripeDisputeCase({
        kiloUserId: user.id,
        disputeId: `dp_test_${stripeStatus ?? 'null'}`,
        stripeStatus,
      });

      await maybeIssueKiloPassBonusFromUsageThreshold({
        kiloUserId: user.id,
        nowIso: new Date('2026-01-15T00:00:00.000Z').toISOString(),
        db,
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

      const userRow = await db.query.kilocode_users.findFirst({
        where: eq(kilocode_users.id, user.id),
      });
      expect(userRow?.kilo_pass_threshold).toBeNull();
    }
  );

  test.each(['won', 'warning_closed'] as const)(
    'monthly: Stripe dispute with status %s does not block bonus',
    async stripeStatus => {
      const user = await insertTestUser({
        microdollars_used: 20_000_000,
        kilo_pass_threshold: 19_000_000,
      });
      const invoiceId = `inv_test_won_dispute_${stripeStatus}`;
      const { issuanceId } = await seedBaseIssuance({
        kiloUserId: user.id,
        cadence: KiloPassCadence.Monthly,
        tier: KiloPassTier.Tier19,
        issueMonth: '2026-01-01',
        stripeInvoiceId: invoiceId,
        currentStreakMonths: 2,
        nextYearlyIssueAt: null,
        startedAtIso: '2026-05-01T00:00:00.000Z',
      });
      const disputeId = `dp_test_${stripeStatus}`;
      await seedStripeDisputeCase({
        kiloUserId: user.id,
        disputeId,
        stripeStatus,
      });
      await db.insert(kilo_pass_audit_log).values({
        action: KiloPassAuditLogAction.StripeWebhookReceived,
        result: KiloPassAuditLogResult.Success,
        kilo_user_id: user.id,
        stripe_invoice_id: invoiceId,
        payload_json: {
          scope: 'personal_kilo_pass_adverse_payment',
          type: 'charge.dispute.created',
          adverseEvent: 'chargeback',
          stripeDisputeId: disputeId,
        },
      });

      await maybeIssueKiloPassBonusFromUsageThreshold({
        kiloUserId: user.id,
        nowIso: new Date('2026-01-15T00:00:00.000Z').toISOString(),
        db,
      });

      const bonusItem = await db.query.kilo_pass_issuance_items.findFirst({
        where: and(
          eq(kilo_pass_issuance_items.kilo_pass_issuance_id, issuanceId),
          eq(kilo_pass_issuance_items.kind, KiloPassIssuanceItemKind.Bonus)
        ),
      });
      expect(bonusItem).toBeTruthy();

      const userRow = await db.query.kilocode_users.findFirst({
        where: eq(kilocode_users.id, user.id),
      });
      expect(userRow?.kilo_pass_threshold).toBeNull();
    }
  );

  test('yearly: cron issuance checks the yearly funding Stripe invoice for adverse events', async () => {
    const user = await insertTestUser({
      microdollars_used: 55_000_000,
      kilo_pass_threshold: 49_000_000,
    });
    const fundingInvoiceId = 'inv_test_yearly_funding';
    const { subscriptionId } = await seedBaseIssuance({
      kiloUserId: user.id,
      cadence: KiloPassCadence.Yearly,
      tier: KiloPassTier.Tier49,
      issueMonth: '2026-01-01',
      stripeInvoiceId: fundingInvoiceId,
      currentStreakMonths: 0,
      nextYearlyIssueAt: new Date('2026-03-01T00:00:00.000Z').toISOString(),
    });

    const cronIssuanceRows = await db
      .insert(kilo_pass_issuances)
      .values({
        kilo_pass_subscription_id: subscriptionId,
        issue_month: '2026-02-01',
        source: KiloPassIssuanceSource.Cron,
        stripe_invoice_id: null,
      })
      .returning({ id: kilo_pass_issuances.id });
    const cronIssuanceId = cronIssuanceRows[0]?.id;
    if (!cronIssuanceId) throw new Error('Failed to insert yearly cron issuance');

    const baseCreditTxId = crypto.randomUUID();
    await db.insert(credit_transactions).values({
      id: baseCreditTxId,
      kilo_user_id: user.id,
      is_free: false,
      amount_microdollars: getMonthlyPriceUsd(KiloPassTier.Tier49) * 1_000_000,
      description: 'seed yearly cron base credits',
      original_baseline_microdollars_used: 0,
    });
    await db.insert(kilo_pass_issuance_items).values({
      kilo_pass_issuance_id: cronIssuanceId,
      kind: KiloPassIssuanceItemKind.Base,
      credit_transaction_id: baseCreditTxId,
      amount_usd: getMonthlyPriceUsd(KiloPassTier.Tier49),
      bonus_percent_applied: null,
    });
    await db.insert(kilo_pass_audit_log).values({
      action: KiloPassAuditLogAction.StripeWebhookReceived,
      result: KiloPassAuditLogResult.Success,
      kilo_user_id: user.id,
      stripe_invoice_id: fundingInvoiceId,
      payload_json: {
        scope: 'personal_kilo_pass_adverse_payment',
        type: 'charge.refunded',
        adverseEvent: 'refund',
      },
    });

    await maybeIssueKiloPassBonusFromUsageThreshold({
      kiloUserId: user.id,
      nowIso: new Date('2026-02-15T00:00:00.000Z').toISOString(),
      db,
    });

    const bonusItems = await db
      .select({ id: kilo_pass_issuance_items.id })
      .from(kilo_pass_issuance_items)
      .where(
        and(
          eq(kilo_pass_issuance_items.kilo_pass_issuance_id, cronIssuanceId),
          eq(kilo_pass_issuance_items.kind, KiloPassIssuanceItemKind.Bonus)
        )
      );
    expect(bonusItems).toHaveLength(0);

    const userRow = await db.query.kilocode_users.findFirst({
      where: eq(kilocode_users.id, user.id),
    });
    expect(userRow?.kilo_pass_threshold).toBeNull();
  });

  test('yearly: includes audit-linked base upgrade top-up when computing the 50% usage-triggered bonus', async () => {
    const user = await insertTestUser({
      total_microdollars_acquired: 100_000_000,
      microdollars_used: 50_000_000,
      kilo_pass_threshold: 49_000_000,
    });
    const fundingInvoiceId = `inv_topup_bonus_${crypto.randomUUID()}`;
    const { subscriptionId, issuanceId } = await seedBaseIssuance({
      kiloUserId: user.id,
      cadence: KiloPassCadence.Yearly,
      tier: KiloPassTier.Tier49,
      issueMonth: '2026-12-01',
      stripeInvoiceId: fundingInvoiceId,
      currentStreakMonths: 1,
      nextYearlyIssueAt: new Date('2027-01-10T00:00:00.000Z').toISOString(),
    });

    // Simulate raced $19 cron Base item left immutable, plus a $30 audit-linked upgrade top-up.
    await db
      .update(kilo_pass_issuance_items)
      .set({ amount_usd: 19 })
      .where(
        and(
          eq(kilo_pass_issuance_items.kilo_pass_issuance_id, issuanceId),
          eq(kilo_pass_issuance_items.kind, KiloPassIssuanceItemKind.Base)
        )
      );

    const topUpTxId = crypto.randomUUID();
    await db.insert(credit_transactions).values({
      id: topUpTxId,
      kilo_user_id: user.id,
      is_free: false,
      amount_microdollars: 30_000_000,
      stripe_payment_id: `kilo-pass-base-upgrade-topup:${fundingInvoiceId}:2026-12-01`,
      description: 'Kilo Pass base credit top-up (tier49, yearly, 2026-12-01)',
      original_baseline_microdollars_used: 0,
    });
    await db.insert(kilo_pass_audit_log).values({
      action: KiloPassAuditLogAction.BaseCreditsIssued,
      result: KiloPassAuditLogResult.Success,
      kilo_user_id: user.id,
      kilo_pass_subscription_id: subscriptionId,
      stripe_invoice_id: fundingInvoiceId,
      related_credit_transaction_id: topUpTxId,
      related_monthly_issuance_id: issuanceId,
      payload_json: { kind: 'base_upgrade_topup' },
    });

    await maybeIssueKiloPassBonusFromUsageThreshold({
      kiloUserId: user.id,
      nowIso: new Date('2026-12-15T00:00:00.000Z').toISOString(),
      db,
    });

    const bonusItem = await db.query.kilo_pass_issuance_items.findFirst({
      where: and(
        eq(kilo_pass_issuance_items.kilo_pass_issuance_id, issuanceId),
        eq(kilo_pass_issuance_items.kind, KiloPassIssuanceItemKind.Bonus)
      ),
    });
    expect(bonusItem?.amount_usd).toBe(24.5);
  });
});
