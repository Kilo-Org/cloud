import 'server-only';

import {
  credit_transactions,
  kilo_pass_audit_log,
  kilo_pass_issuance_items,
  kilo_pass_issuances,
  kilocode_users,
} from '@kilocode/db/schema';
import { db as defaultDb, type DrizzleConnection } from '@kilocode/web-shared/lib/drizzle';
import {
  KiloPassAuditLogAction,
  KiloPassAuditLogResult,
  KiloPassCadence,
  KiloPassIssuanceItemKind,
  KiloPassIssuanceSource,
  KiloPassPaymentProvider,
  type KiloPassWelcomePromoEligibilityReason,
} from '@kilocode/web-shared/lib/kilo-pass/enums';
import {
  KILO_PASS_BONUS_LIKE_ITEM_KINDS,
  issueBonusCreditsForIssuance,
} from '@kilocode/web-shared/lib/kilo-pass/issuance';
import { computeIssueMonth } from '@kilocode/web-shared/lib/kilo-pass/issue-month';
import {
  KILO_PASS_TIER_CONFIG,
  KILO_PASS_YEARLY_MONTHLY_BONUS_PERCENT,
} from '@kilocode/web-shared/lib/kilo-pass/constants';
import { computeMonthlyKiloPassBonusDecision } from '@kilocode/web-shared/lib/kilo-pass/bonus-decision';
import { dayjs } from '@kilocode/web-shared/lib/kilo-pass/dayjs';
import {
  getKiloPassStateForUser,
  type KiloPassSubscriptionState,
} from '@kilocode/web-shared/lib/kilo-pass/state';
import { getEffectiveKiloPassThreshold } from '@kilocode/web-shared/lib/kilo-pass/threshold';
import {
  getMonthlyWelcomePromoAccountContext,
  type KiloPassWelcomePromoPolicy,
  type MonthlyWelcomePromoAccountContext,
} from '@kilocode/web-shared/lib/kilo-pass/welcome-promo-context';
import { and, desc, eq, inArray, like, lte } from 'drizzle-orm';

type Db = typeof defaultDb;
type Tx = Parameters<Db['transaction']>[0] extends (tx: infer T) => unknown ? T : never;

export type UsageTriggeredMonthlyBonusDecision = {
  bonusPercentApplied: number;
  shouldIssueFirstMonthPromo: boolean;
  description: string;
  auditPayload: Record<string, unknown>;
};

export function computeUsageTriggeredMonthlyBonusDecision(params: {
  tier: KiloPassSubscriptionState['tier'];
  startedAtIso: string | null;
  currentStreakMonths: number;
  isFirstTimeSubscriberEver: boolean;
  welcomePromoPolicy: KiloPassWelcomePromoPolicy;
  welcomePromoEligibilityReason?: KiloPassWelcomePromoEligibilityReason | null;
  issueMonth: string;
}): UsageTriggeredMonthlyBonusDecision {
  return computeMonthlyKiloPassBonusDecision({
    tier: params.tier,
    startedAtIso: params.startedAtIso,
    streakMonths: params.currentStreakMonths,
    isFirstTimeSubscriberEver: params.isFirstTimeSubscriberEver,
    welcomePromoPolicy: params.welcomePromoPolicy,
    welcomePromoEligibilityReason: params.welcomePromoEligibilityReason,
    issueMonth: params.issueMonth,
  });
}

export function computeUsageTriggeredYearlyIssueMonth(params: {
  nextYearlyIssueAtIso: string | null;
  startedAtIso: string | null;
}): { currentPeriodStartIso: string | null; issueMonth: string | null } {
  const currentPeriodStartIso =
    params.nextYearlyIssueAtIso != null
      ? dayjs(params.nextYearlyIssueAtIso).utc().subtract(1, 'month').toISOString()
      : params.startedAtIso;

  if (currentPeriodStartIso == null) {
    return { currentPeriodStartIso: null, issueMonth: null };
  }

  const issueMonth = computeIssueMonth(dayjs(currentPeriodStartIso).utc());
  return { currentPeriodStartIso, issueMonth };
}

async function clearKiloPassThreshold(tx: Tx, params: { kiloUserId: string }): Promise<void> {
  await tx
    .update(kilocode_users)
    .set({ kilo_pass_threshold: null })
    .where(eq(kilocode_users.id, params.kiloUserId));
}

async function issueBonusCredits(params: {
  tx: Tx;
  issuanceId: string;
  subscriptionId: string;
  kiloUserId: string;
  baseAmountUsd: number;
  bonusPercentApplied: number;
  stripeInvoiceId: string | null;
  description: string;
  auditPayload?: Record<string, unknown>;
}): Promise<{ wasIssued: boolean }> {
  const bonusResult = await issueBonusCreditsForIssuance(params.tx, {
    issuanceId: params.issuanceId,
    subscriptionId: params.subscriptionId,
    kiloUserId: params.kiloUserId,
    baseAmountUsd: params.baseAmountUsd,
    bonusPercentApplied: params.bonusPercentApplied,
    stripeInvoiceId: params.stripeInvoiceId,
    description: params.description,
    auditPayload: params.auditPayload,
  });

  return { wasIssued: bonusResult.wasIssued };
}

type UsageTriggeredBonusDecision = {
  bonusPercentApplied: number;
  description: string;
  auditPayload?: Record<string, unknown>;
};

async function getLatestIssuanceForMonthlyCadence(
  db: DrizzleConnection,
  params: { subscriptionId: string }
): Promise<{
  issuanceId: string;
  issueMonth: string;
  stripeInvoiceId: string | null;
} | null> {
  const issuanceRows = await db
    .select({
      issuanceId: kilo_pass_issuances.id,
      issueMonth: kilo_pass_issuances.issue_month,
      stripeInvoiceId: kilo_pass_issuances.stripe_invoice_id,
    })
    .from(kilo_pass_issuances)
    .where(eq(kilo_pass_issuances.kilo_pass_subscription_id, params.subscriptionId))
    .orderBy(desc(kilo_pass_issuances.issue_month))
    .limit(1);

  const latestIssuance = issuanceRows[0];
  if (!latestIssuance) return null;

  return {
    issuanceId: latestIssuance.issuanceId,
    issueMonth: latestIssuance.issueMonth,
    stripeInvoiceId: latestIssuance.stripeInvoiceId,
  };
}

async function getIssuanceForYearlyCadence(
  db: DrizzleConnection,
  params: {
    subscriptionId: string;
    nextYearlyIssueAtIso: string | null;
    startedAtIso: string | null;
  }
): Promise<{
  issuanceId: string;
  issueMonth: string;
  stripeInvoiceId: string | null;
} | null> {
  const { issueMonth } = computeUsageTriggeredYearlyIssueMonth({
    nextYearlyIssueAtIso: params.nextYearlyIssueAtIso,
    startedAtIso: params.startedAtIso,
  });

  if (issueMonth == null) return null;

  const issuanceRows = await db
    .select({
      issuanceId: kilo_pass_issuances.id,
      issueMonth: kilo_pass_issuances.issue_month,
      stripeInvoiceId: kilo_pass_issuances.stripe_invoice_id,
    })
    .from(kilo_pass_issuances)
    .where(
      and(
        eq(kilo_pass_issuances.kilo_pass_subscription_id, params.subscriptionId),
        eq(kilo_pass_issuances.issue_month, issueMonth)
      )
    )
    .limit(1);

  const issuance = issuanceRows[0];
  if (!issuance) return null;

  return {
    issuanceId: issuance.issuanceId,
    issueMonth: issuance.issueMonth,
    stripeInvoiceId: issuance.stripeInvoiceId,
  };
}

type UsageTriggeredBonusExecutionPlan = {
  subscription: KiloPassSubscriptionState | null;
  issuance: {
    issuanceId: string;
    issueMonth: string;
    stripeInvoiceId: string | null;
  } | null;
  baseItem: {
    id: string;
    creditTransactionId: string;
    amountUsd: number;
  } | null;
  alreadyIssuedItem: boolean;
  hasGooglePlayRefund: boolean;
  hasStripeAdversePayment: boolean;
  welcomePromoAccountContext: MonthlyWelcomePromoAccountContext | null;
};

async function loadIssuanceItemsForBonus(
  db: DrizzleConnection,
  params: { issuanceId: string }
): Promise<{
  baseItem: UsageTriggeredBonusExecutionPlan['baseItem'];
  alreadyIssuedItem: boolean;
}> {
  // Base and bonus-like issuance items are checked in one read.
  const issuanceItems = await db
    .select({
      id: kilo_pass_issuance_items.id,
      kind: kilo_pass_issuance_items.kind,
      creditTransactionId: kilo_pass_issuance_items.credit_transaction_id,
      amountUsd: kilo_pass_issuance_items.amount_usd,
    })
    .from(kilo_pass_issuance_items)
    .where(
      and(
        eq(kilo_pass_issuance_items.kilo_pass_issuance_id, params.issuanceId),
        inArray(kilo_pass_issuance_items.kind, [
          KiloPassIssuanceItemKind.Base,
          ...KILO_PASS_BONUS_LIKE_ITEM_KINDS,
        ])
      )
    );

  const baseItemRow = issuanceItems.find(row => row.kind === KiloPassIssuanceItemKind.Base);
  const baseItem = baseItemRow
    ? {
        id: baseItemRow.id,
        creditTransactionId: baseItemRow.creditTransactionId,
        amountUsd: baseItemRow.amountUsd,
      }
    : null;
  const alreadyIssuedItem = issuanceItems.some(row => row.kind !== KiloPassIssuanceItemKind.Base);

  return { baseItem, alreadyIssuedItem };
}

async function hasGooglePlayBaseRefund(
  db: DrizzleConnection,
  params: { kiloUserId: string; baseCreditTransactionId: string }
): Promise<boolean> {
  const refundRows = await db
    .select({ id: credit_transactions.id })
    .from(credit_transactions)
    .where(
      and(
        eq(credit_transactions.kilo_user_id, params.kiloUserId),
        like(
          credit_transactions.credit_category,
          `kilo-pass-store-refund:google_play:%:base:${params.baseCreditTransactionId}`
        )
      )
    )
    .limit(1);
  return refundRows.length > 0;
}

async function hasRecordedStripeAdversePayment(
  db: DrizzleConnection,
  params: { stripeInvoiceId: string | null }
): Promise<boolean> {
  if (!params.stripeInvoiceId) return false;
  const adverseRows = await db
    .select({ id: kilo_pass_audit_log.id })
    .from(kilo_pass_audit_log)
    .where(
      and(
        eq(kilo_pass_audit_log.action, KiloPassAuditLogAction.StripeAdversePaymentRecorded),
        eq(kilo_pass_audit_log.result, KiloPassAuditLogResult.Success),
        eq(kilo_pass_audit_log.stripe_invoice_id, params.stripeInvoiceId)
      )
    )
    .limit(1);
  return adverseRows.length > 0;
}

async function getYearlyPeriodPayingStripeInvoiceId(
  db: DrizzleConnection,
  params: { subscriptionId: string; issueMonth: string }
): Promise<string | null> {
  const rows = await db
    .select({ stripeInvoiceId: kilo_pass_issuances.stripe_invoice_id })
    .from(kilo_pass_issuances)
    .where(
      and(
        eq(kilo_pass_issuances.kilo_pass_subscription_id, params.subscriptionId),
        eq(kilo_pass_issuances.source, KiloPassIssuanceSource.StripeInvoice),
        lte(kilo_pass_issuances.issue_month, params.issueMonth)
      )
    )
    .orderBy(desc(kilo_pass_issuances.issue_month))
    .limit(1);

  return rows[0]?.stripeInvoiceId ?? null;
}

type UserThresholdSnapshot = {
  microdollarsUsed: number;
  kiloPassThreshold: number | null;
};

function isThresholdMet(user: UserThresholdSnapshot): boolean {
  const effectiveThreshold = getEffectiveKiloPassThreshold(user.kiloPassThreshold);
  return effectiveThreshold !== null && user.microdollarsUsed >= effectiveThreshold;
}

async function loadUserThresholdSnapshot(
  db: DrizzleConnection,
  params: { kiloUserId: string }
): Promise<UserThresholdSnapshot | null> {
  const userRows = await db
    .select({
      microdollarsUsed: kilocode_users.microdollars_used,
      kiloPassThreshold: kilocode_users.kilo_pass_threshold,
    })
    .from(kilocode_users)
    .where(eq(kilocode_users.id, params.kiloUserId))
    .limit(1);

  return userRows[0] ?? null;
}

async function loadUsageTriggeredBonusExecutionPlan(
  db: DrizzleConnection,
  params: { kiloUserId: string }
): Promise<UsageTriggeredBonusExecutionPlan> {
  const subscription = await getKiloPassStateForUser(db, params.kiloUserId);
  if (!subscription || subscription.status !== 'active') {
    return {
      subscription,
      issuance: null,
      baseItem: null,
      alreadyIssuedItem: false,
      hasGooglePlayRefund: false,
      hasStripeAdversePayment: false,
      welcomePromoAccountContext: null,
    };
  }

  const issuance =
    subscription.cadence === KiloPassCadence.Monthly
      ? await getLatestIssuanceForMonthlyCadence(db, {
          subscriptionId: subscription.subscriptionId,
        })
      : await getIssuanceForYearlyCadence(db, {
          subscriptionId: subscription.subscriptionId,
          nextYearlyIssueAtIso: subscription.nextYearlyIssueAt,
          startedAtIso: subscription.startedAt,
        });

  if (!issuance) {
    return {
      subscription,
      issuance: null,
      baseItem: null,
      alreadyIssuedItem: false,
      hasGooglePlayRefund: false,
      hasStripeAdversePayment: false,
      welcomePromoAccountContext: null,
    };
  }

  const { baseItem, alreadyIssuedItem } = await loadIssuanceItemsForBonus(db, {
    issuanceId: issuance.issuanceId,
  });

  let hasGooglePlayRefund = false;
  if (subscription.paymentProvider === KiloPassPaymentProvider.GooglePlay && baseItem != null) {
    hasGooglePlayRefund = await hasGooglePlayBaseRefund(db, {
      kiloUserId: params.kiloUserId,
      baseCreditTransactionId: baseItem.creditTransactionId,
    });
  }

  let hasStripeAdversePayment = false;
  if (subscription.paymentProvider === KiloPassPaymentProvider.Stripe) {
    const stripeInvoiceId =
      subscription.cadence === KiloPassCadence.Monthly
        ? issuance.stripeInvoiceId
        : await getYearlyPeriodPayingStripeInvoiceId(db, {
            subscriptionId: subscription.subscriptionId,
            issueMonth: issuance.issueMonth,
          });
    hasStripeAdversePayment = await hasRecordedStripeAdversePayment(db, { stripeInvoiceId });
  }

  let welcomePromoAccountContext: MonthlyWelcomePromoAccountContext | null = null;
  if (
    subscription.cadence === KiloPassCadence.Monthly &&
    baseItem != null &&
    !alreadyIssuedItem &&
    !hasGooglePlayRefund &&
    !hasStripeAdversePayment
  ) {
    welcomePromoAccountContext = await getMonthlyWelcomePromoAccountContext(db, {
      kiloUserId: params.kiloUserId,
      subscriptionId: subscription.subscriptionId,
      paymentProvider: subscription.paymentProvider,
    });
  }

  return {
    subscription,
    issuance,
    baseItem,
    alreadyIssuedItem,
    hasGooglePlayRefund,
    hasStripeAdversePayment,
    welcomePromoAccountContext,
  };
}

async function maybeIssueBonusFromUsageThreshold(
  tx: Tx,
  params: {
    plan: UsageTriggeredBonusExecutionPlan;
    kiloUserId: string;
  }
): Promise<void> {
  const { plan, kiloUserId } = params;
  const {
    subscription,
    issuance,
    baseItem,
    alreadyIssuedItem,
    hasGooglePlayRefund,
    hasStripeAdversePayment,
    welcomePromoAccountContext,
  } = plan;

  if (
    !subscription ||
    subscription.status !== 'active' ||
    !issuance ||
    !baseItem ||
    hasGooglePlayRefund ||
    hasStripeAdversePayment ||
    alreadyIssuedItem
  ) {
    await clearKiloPassThreshold(tx, { kiloUserId });
    return;
  }

  // The bonus follows the base this issuance credited. A store plan switch can move the
  // subscription tier above it before the new price is paid.
  const baseAmountUsd = Math.min(
    KILO_PASS_TIER_CONFIG[subscription.tier].monthlyPriceUsd,
    baseItem.amountUsd
  );

  const decision: UsageTriggeredBonusDecision = await (async () => {
    if (subscription.cadence !== KiloPassCadence.Monthly) {
      return {
        bonusPercentApplied: KILO_PASS_YEARLY_MONTHLY_BONUS_PERCENT,
        description: `Kilo Pass yearly monthly bonus (${subscription.tier}, ${issuance.issueMonth})`,
      };
    }

    const monthlyWelcomePromoAccountContext =
      welcomePromoAccountContext ??
      (await getMonthlyWelcomePromoAccountContext(tx, {
        kiloUserId,
        subscriptionId: subscription.subscriptionId,
        paymentProvider: subscription.paymentProvider,
      }));
    const monthlyDecision = computeUsageTriggeredMonthlyBonusDecision({
      tier: subscription.tier,
      startedAtIso: subscription.startedAt,
      currentStreakMonths: subscription.currentStreakMonths,
      ...monthlyWelcomePromoAccountContext,
      issueMonth: issuance.issueMonth,
    });

    return {
      bonusPercentApplied: monthlyDecision.bonusPercentApplied,
      description: monthlyDecision.description,
      auditPayload: monthlyDecision.auditPayload,
    };
  })();

  await issueBonusCredits({
    tx,
    issuanceId: issuance.issuanceId,
    subscriptionId: subscription.subscriptionId,
    kiloUserId,
    baseAmountUsd,
    bonusPercentApplied: decision.bonusPercentApplied,
    stripeInvoiceId: issuance.stripeInvoiceId,
    description: decision.description,
    auditPayload: decision.auditPayload,
  });

  await clearKiloPassThreshold(tx, { kiloUserId });
}

export async function maybeIssueKiloPassBonusFromUsageThreshold(params: {
  kiloUserId: string;
  nowIso: string;
  db?: Db;
}): Promise<void> {
  const { kiloUserId } = params;
  const db = params.db ?? defaultDb;

  const thresholdSnapshot = await loadUserThresholdSnapshot(db, { kiloUserId });
  if (!thresholdSnapshot || !isThresholdMet(thresholdSnapshot)) return;

  await db.transaction(async tx => {
    const userRows = await tx
      .select({
        microdollarsUsed: kilocode_users.microdollars_used,
        kiloPassThreshold: kilocode_users.kilo_pass_threshold,
      })
      .from(kilocode_users)
      .where(eq(kilocode_users.id, kiloUserId))
      .for('update')
      .limit(1);

    const lockedUser = userRows[0];
    if (!lockedUser || !isThresholdMet(lockedUser)) return;

    const plan = await loadUsageTriggeredBonusExecutionPlan(tx, { kiloUserId });

    await maybeIssueBonusFromUsageThreshold(tx, {
      plan,
      kiloUserId,
    });
  });
}
