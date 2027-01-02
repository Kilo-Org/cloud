import { KILO_API_UTS_SCOPES } from '@kilocode/uts-contracts';
import {
  baseProcedure,
  createTRPCRouter,
  type TRPCContext,
} from '@kilocode/web-shared/lib/trpc/init';
import { assertSignedOrganizationScope } from '@kilocode/web-shared/routers/organizations/utils';
import { getPaidCreditTerms } from '@kilocode/web-shared/lib/paidCreditPolicy.server';
import type { PaidCreditTerms } from '@kilocode/web-shared/lib/paidCreditPolicy';
import { captureException } from '@sentry/nextjs';
import { db, readDb } from '@kilocode/web-shared/lib/drizzle';
import {
  CreditEnrollmentError,
  enrollWithCredits,
  type CreditEnrollmentErrorReason,
} from '@/lib/kiloclaw/credit-billing';
import {
  KILO_PASS_HOSTING_RECOVERY_ACTION_REQUIRED_REASONS,
  KILO_PASS_HOSTING_RECOVERY_RETRYABLE_REASONS,
} from '@/lib/kilo-pass/hosting-recovery';
import {
  isBeforeKiloClawCommitSalesCutoff,
  isKiloClawPriceVersion,
  resolveKiloClawEnrollmentPriceVersion,
  type KiloClawPriceVersion,
} from '@kilocode/db';
import {
  getKiloPassStateForUser,
  type KiloPassSubscriptionState,
} from '@kilocode/web-shared/lib/kilo-pass/state';
import { getStripeClient } from '@kilocode/web-shared/lib/stripe-client';
import { getStripePriceIdForKiloPass } from '@kilocode/web-shared/lib/kilo-pass/stripe-price-ids.server';
import { getAffiliateAttribution } from '@/lib/affiliate-attribution';
import {
  createTopUpCheckoutSession,
  mergeServiceFeeCommercialMetadata,
  prepareTopUpCheckoutFee,
  resolveFixedUsdPriceDetails,
  type CheckoutSessionCreateFn,
  type CheckoutSessionLike,
  type ServiceFeeCheckoutDependencies,
  type TopUpPriceReader,
  type resolveFixedUsdPriceUnitAmount,
} from '@kilocode/web-shared/lib/service-fees/checkout';
import { createServiceFeeStores } from '@kilocode/web-shared/lib/service-fees/drizzle-store';
import { APP_URL } from '@kilocode/web-shared/lib/constants';
import {
  enqueueChargeAttempted,
  ipCountryFromHeaders,
  ja4FromHeaders,
} from '@kilocode/web-shared/lib/bouncer/credit-events';
import { assertChargeAllowed } from '@kilocode/web-shared/lib/bouncer/charge-gate';
import { KILO_PASS_REFERRER_REWARD_CAP } from '@/lib/impact/kilo-pass-referrals';
import { TRPCError } from '@trpc/server';
import { isKiloClawPaidHostingAvailable } from '@kilocode/db/kiloclaw-paid-hosting';
import {
  compute_usage_charge,
  credit_transactions,
  exa_usage_log,
  impact_referral_reward_decisions,
  impact_referral_rewards,
  kilo_pass_audit_log,
  kilo_pass_issuance_items,
  kilo_pass_issuances,
  kilo_pass_scheduled_changes,
  kilo_pass_store_purchases,
  kilo_pass_subscriptions,
  kilocode_users,
  kiloclaw_instances,
  kiloclaw_subscriptions,
} from '@kilocode/db/schema';
import {
  KiloPassCadence,
  KiloPassAuditLogAction,
  KiloPassAuditLogResult,
  KiloPassIssuanceSource,
  KiloPassScheduledChangeStatus,
  KiloPassTier,
  KiloPassPaymentProvider,
  KiloPassWelcomePromoEligibilityReason,
} from '@kilocode/web-shared/lib/kilo-pass/enums';
import {
  ImpactReferralBeneficiaryRole,
  ImpactReferralDecisionOutcome,
  ImpactReferralProduct,
  ImpactReferralRewardKind,
  ImpactReferralRewardStatus,
} from '@kilocode/db/schema-types';
import { KiloPassIssuanceItemKind } from '@kilocode/web-shared/lib/kilo-pass/enums';
import {
  and,
  asc,
  desc,
  eq,
  exists,
  gte,
  inArray,
  isNull,
  ne,
  sql,
  sum,
  type SQL,
  type SQLWrapper,
} from 'drizzle-orm';
import * as z from 'zod';
import { getMonthlyPriceUsd } from '@kilocode/web-shared/lib/kilo-pass/bonus';
import { computeKiloPassBonusCreditsUsd } from '@kilocode/web-shared/lib/kilo-pass/bonus-decision';
import { KiloPassError } from '@/lib/kilo-pass/errors';
import { getKiloPassPlanChangeBlockedReason } from '@/lib/kilo-pass/plan-change-eligibility';
import { readKiloPassPeriodInferenceMicrodollars } from '@/lib/kilo-pass/admin-period-usage';
import { isKiloPassSubscriptionEndedStatus } from '@kilocode/worker-utils/kilo-pass-bonus-projection';
import { computeIssueMonth } from '@kilocode/web-shared/lib/kilo-pass/issue-month';
import { getStripeReportedEndedAtIso } from '@kilocode/web-shared/lib/kilo-pass/stripe-handlers-utils';
import { createOrReuseKiloPassCheckoutSession } from '@/lib/kilo-pass/checkout-session';
import { buildKiloPassCheckoutMetadata } from '@/lib/kilo-pass/checkout-metadata';
import {
  hasPaidScheduledChangeInvoice,
  invoiceMatchesScheduledChangeId,
  isTerminalKiloPassScheduleStatus,
  listAllStripeSubscriptionInvoicesByStatus,
  maybeMapStripeScheduleStatusToDb,
  reconcileKiloPassScheduledChangeTerminalStatus,
  releaseScheduledChangeForSubscription,
} from '@/lib/kilo-pass/scheduled-change-release';
import {
  KILO_PASS_BONUS_LIKE_ITEM_KINDS,
  appendKiloPassAuditLog,
} from '@kilocode/web-shared/lib/kilo-pass/issuance';
import { KILO_PASS_TIER_CONFIG } from '@kilocode/web-shared/lib/kilo-pass/constants';
import { fromMicrodollars } from '@kilocode/app-shared/utils';
import { readProfileUsage } from '@/lib/profile-usage';
import { getUsageCoverage } from '@/lib/usage-analytics/coverage';
import { currentUsageReadScope } from '@/lib/usage-analytics/read-scope';
import { timedUsageQuery } from '@/lib/usage-query';
import {
  billingHistoryResponseSchema,
  mapKiloPassInvoiceLine,
  mapStripeInvoiceToBillingHistoryEntry,
} from '@/lib/subscriptions/subscription-center';
import type Stripe from 'stripe';
import { dayjs } from '@kilocode/web-shared/lib/kilo-pass/dayjs';
import { computeChurnkeyAuthHash } from '@/lib/churnkey/auth';
import { closePauseEvent } from '@kilocode/web-shared/lib/kilo-pass/pause-events';
import { abandonCollectibleInvoicesForStripeSubscription } from '@/lib/kilo-pass/abandon-collectible-invoices';
import { computeMonthlyKiloPassStreak } from '@/lib/kilo-pass/subscription-accounting';
import { getPurchasePresentationForUser } from '@/lib/kilo-pass/purchase-presentation';
import {
  canCancelKiloPassSubscription,
  canResumePausedKiloPassSubscription,
  PURCHASE_CTA_ACTIONS,
  PURCHASE_PLATFORMS,
  PURCHASE_PRESENTATION_KINDS,
  PURCHASE_PRESENTATION_REASONS,
  PURCHASE_PRODUCTS,
  PURCHASE_STATUS_CLASSES,
  PURCHASE_STOREFRONTS,
} from '@kilocode/app-shared/commerce';
import {
  getMonthlyWelcomePromoAccountContext,
  type KiloPassWelcomePromoPolicy,
} from '@kilocode/web-shared/lib/kilo-pass/welcome-promo-context';
import { sentryLogger } from '@kilocode/web-shared/lib/utils.server';
import { isValidCreditTransactionsCursor } from '@kilocode/web-shared/lib/creditTransactions';

const logHostingActivationInfo = sentryLogger('kilo-pass-hosting-activation', 'info');
const logHostingActivationWarning = sentryLogger('kilo-pass-hosting-activation', 'warning');

function preservedSchedulePhaseSettings(
  phase: Stripe.SubscriptionSchedule.Phase | undefined
): Pick<
  Stripe.SubscriptionScheduleUpdateParams.Phase,
  'discounts' | 'default_tax_rates' | 'automatic_tax'
> {
  if (!phase) return {};

  const discounts: Stripe.SubscriptionScheduleUpdateParams.Phase.Discount[] = [];
  for (const entry of phase.discounts ?? []) {
    const discountId =
      typeof entry.discount === 'string' ? entry.discount : (entry.discount?.id ?? null);
    if (discountId) {
      discounts.push({ discount: discountId });
      continue;
    }
    const couponId = typeof entry.coupon === 'string' ? entry.coupon : (entry.coupon?.id ?? null);
    if (couponId) {
      discounts.push({ coupon: couponId });
      continue;
    }
    const promoId =
      typeof entry.promotion_code === 'string'
        ? entry.promotion_code
        : (entry.promotion_code?.id ?? null);
    if (promoId) {
      discounts.push({ promotion_code: promoId });
    }
  }
  const defaultTaxRateIds = (phase.default_tax_rates ?? [])
    .map(rate => rate.id)
    .filter(id => id.length > 0);

  const liability = phase.automatic_tax?.liability;
  return {
    discounts: discounts.length > 0 ? discounts : '',
    default_tax_rates: defaultTaxRateIds.length > 0 ? defaultTaxRateIds : '',
    ...(phase.automatic_tax
      ? {
          automatic_tax: {
            enabled: phase.automatic_tax.enabled,
            ...(liability
              ? {
                  liability: {
                    type: liability.type,
                    ...(liability.account
                      ? {
                          account:
                            typeof liability.account === 'string'
                              ? liability.account
                              : liability.account.id,
                        }
                      : {}),
                  },
                }
              : {}),
          },
        }
      : {}),
  };
}

const logScheduledChangeWarning = sentryLogger('kilo-pass-scheduled-change', 'warning');

const CursorInputSchema = z.object({
  cursor: z.string().nullable().optional(),
  limit: z.number().int().min(1).max(100).optional(),
});

const KiloPassCreditHistoryEntrySchema = z.object({
  id: z.string(),
  date: z.string(),
  amountUsd: z.number(),
  expiryDate: z.string().nullable(),
  kind: z.enum([
    KiloPassIssuanceItemKind.Base,
    KiloPassIssuanceItemKind.Bonus,
    KiloPassIssuanceItemKind.PromoFirstMonth50Pct,
    KiloPassIssuanceItemKind.ReferralBonus,
  ]),
  description: z.string(),
});

const KiloPassCreditHistoryResponseSchema = z.object({
  entries: z.array(KiloPassCreditHistoryEntrySchema),
  hasMore: z.boolean(),
  cursor: z.string().nullable(),
});

function parseCreditHistoryCursor(
  cursor: string | null | undefined
): { createdAt: string; id: string } | null {
  // Malformed and legacy numeric cursors fall back to the first page instead of failing.
  if (!cursor || !isValidCreditTransactionsCursor(cursor)) return null;

  const separator = cursor.indexOf('|');
  if (separator <= 0) return null;

  return {
    createdAt: cursor.slice(0, separator),
    id: cursor.slice(separator + 1),
  };
}

const KiloPassTierSchema = z.enum(KiloPassTier);

const KiloPassCadenceSchema = z.enum(KiloPassCadence);
const KiloPassPaymentProviderSchema = z.enum(KiloPassPaymentProvider);

// The provider reports subscription statuses as an open set, so the response
// carries the stored value unchanged.
const KiloPassSubscriptionStatusSchema = z.string();

type KiloPassBonusKind =
  | KiloPassIssuanceItemKind.Bonus
  | KiloPassIssuanceItemKind.ReferralBonus
  | KiloPassIssuanceItemKind.PromoFirstMonth50Pct;

const ScheduledChangeStatusSchema = z.enum(KiloPassScheduledChangeStatus);

const KiloPassScheduledChangeSchema = z.object({
  id: z.string(),
  fromTier: KiloPassTierSchema,
  fromCadence: KiloPassCadenceSchema,
  toTier: KiloPassTierSchema,
  toCadence: KiloPassCadenceSchema,
  effectiveAt: z.string(),
  status: ScheduledChangeStatusSchema,
});

const KiloPassSubscriptionStateBaseSchema = z.object({
  subscriptionId: z.string(),
  stripeSubscriptionId: z.string().nullable(),
  paymentProvider: KiloPassPaymentProviderSchema,
  providerSubscriptionId: z.string().nullable(),
  tier: KiloPassTierSchema,
  cadence: KiloPassCadenceSchema,
  status: KiloPassSubscriptionStatusSchema,
  cancelAtPeriodEnd: z.boolean(),
  currentStreakMonths: z.number(),
  nextYearlyIssueAt: z.string().nullable(),
  startedAt: z.string().nullable(),
  /** The date the pass stopped, for a pass that already ended. */
  endedAt: z.string().nullable(),
  resumesAt: z.string().nullable(),
});

const KiloPassSubscriptionStateSchema = KiloPassSubscriptionStateBaseSchema.extend({
  nextBonusCreditsUsd: z.number().nullable(),
  nextBillingAt: z.string().nullable(),

  /** True if the user has never had any other Kilo Pass subscription. */
  isFirstTimeSubscriberEver: z.boolean(),

  /** Derived, per-current-period values used for the profile card UI */
  currentPeriodBaseCreditsUsd: z.number(),
  currentPeriodUsageUsd: z.number(),
  currentPeriodHostingCostUsd: z.number(),
  currentPeriodBonusCreditsUsd: z.number().nullable(),
  currentPeriodBonus: z.object({
    status: z.enum(['available', 'issued']),
    kind: z
      .enum([
        KiloPassIssuanceItemKind.Bonus,
        KiloPassIssuanceItemKind.ReferralBonus,
        KiloPassIssuanceItemKind.PromoFirstMonth50Pct,
      ])
      .nullable(),
    actualAmountUsd: z.number().nullable(),
    projectedAmountUsd: z.number().nullable(),
  }),
  isBonusUnlocked: z.boolean(),
  isBonusAvailableToUnlock: z.boolean(),
  refillAt: z.string().nullable(),
  scheduledChange: KiloPassScheduledChangeSchema.nullable(),
});

const GetStateInputSchema = z
  .object({
    includeAverageMonthlyUsageLast3Months: z.boolean().optional(),
  })
  .optional();

const GetStateOutputSchema = z.object({
  subscription: KiloPassSubscriptionStateSchema.nullable(),
  isEligibleForFirstMonthPromo: z.boolean(),
  averageMonthlyUsageUsd: z.number().nullable().optional(),
});

const GetAverageMonthlyUsageLast3MonthsOutputSchema = z.object({
  averageMonthlyUsageUsd: z.number(),
});

const SidebarPromoEligibilityOutputSchema = z.object({
  showPromoBanner: z.boolean(),
});

const KiloPassReferralRewardSummaryOutputSchema = z.object({
  subscriptionContext: z
    .object({
      status: KiloPassSubscriptionStatusSchema,
      cadence: KiloPassCadenceSchema,
      cancelAtPeriodEnd: z.boolean(),
    })
    .nullable(),
  totals: z.object({
    totalRewards: z.number(),
    pendingRewards: z.number(),
    appliedRewards: z.number(),
    totalRewardAmountUsd: z.number(),
    pendingRewardAmountUsd: z.number(),
    appliedRewardAmountUsd: z.number(),
  }),
  referrerCap: z.object({
    grantedRewards: z.number(),
    limit: z.number(),
    reached: z.boolean(),
  }),
  rewards: z.array(
    z.object({
      id: z.string(),
      role: z.enum(ImpactReferralBeneficiaryRole),
      status: z.enum(ImpactReferralRewardStatus),
      rewardAmountUsd: z.number(),
      earnedAt: z.string(),
      appliedAt: z.string().nullable(),
      expiresAt: z.string().nullable(),
      sourceTier: z.string().nullable(),
      reviewReason: z.string().nullable(),
    })
  ),
});

type KiloPassSubscriptionStateResponse = z.infer<typeof KiloPassSubscriptionStateSchema>;

type KiloPassCreditHistoryPageRow = {
  id: string;
  kind: KiloPassIssuanceItemKind;
  amount_value: number;
  amount_is_microdollars: boolean;
  created_at: string;
  description: string | null;
  expiry_date: string | null;
};

type StripeManagedKiloPassSubscription = KiloPassSubscriptionState & {
  paymentProvider: typeof KiloPassPaymentProvider.Stripe;
  stripeSubscriptionId: string;
};

const KILO_PASS_PENDING_REFERRAL_REWARD_STATUSES = new Set<string>([
  ImpactReferralRewardStatus.Pending,
  ImpactReferralRewardStatus.Earned,
]);

function roundToCents(usd: number): number {
  return Math.round(usd * 100) / 100;
}

function secondsToIso(seconds: number): string {
  return dayjs.unix(seconds).utc().toISOString();
}

function normalizeTimestampToIso(timestamp: string | null | undefined): string | null {
  if (!timestamp) return null;
  const parsed = dayjs(timestamp).utc();
  return parsed.isValid() ? parsed.toISOString() : timestamp;
}

function getNextBillingAtFromSubscriptionStart(subscription: {
  cadence: KiloPassCadence;
  startedAt: string | null;
}): string | null {
  const startedAtUtc = subscription.startedAt ? dayjs(subscription.startedAt).utc() : null;
  if (startedAtUtc?.isValid() !== true) return null;

  return startedAtUtc
    .add(1, subscription.cadence === KiloPassCadence.Yearly ? 'year' : 'month')
    .toISOString();
}

async function getNextKiloPassBonusCreditsUsd(params: {
  subscription: KiloPassSubscriptionState;
  scheduledChange: KiloPassSubscriptionStateResponse['scheduledChange'];
  refillAt: string | null;
  isFirstTimeSubscriberEver: boolean;
  welcomePromoPolicy: KiloPassWelcomePromoPolicy;
  welcomePromoEligibilityReason: KiloPassWelcomePromoEligibilityReason | null;
}): Promise<number> {
  const shouldApplyScheduledChangeToNextRenew =
    params.scheduledChange !== null &&
    (params.subscription.cadence === KiloPassCadence.Monthly ||
      (params.refillAt !== null &&
        dayjs(params.scheduledChange.effectiveAt).utc().isValid() &&
        dayjs(params.scheduledChange.effectiveAt).utc().isSame(dayjs(params.refillAt).utc())));

  const tier =
    shouldApplyScheduledChangeToNextRenew && params.scheduledChange?.toTier
      ? params.scheduledChange.toTier
      : params.subscription.tier;
  const cadence =
    shouldApplyScheduledChangeToNextRenew && params.scheduledChange?.toCadence
      ? params.scheduledChange.toCadence
      : params.subscription.cadence;

  const switchesToMonthly =
    cadence === KiloPassCadence.Monthly &&
    params.subscription.cadence !== KiloPassCadence.Monthly &&
    params.refillAt !== null &&
    dayjs(params.refillAt).utc().isValid();
  const streakMonths = switchesToMonthly
    ? await computeMonthlyKiloPassStreak(db, {
        subscriptionId: params.subscription.subscriptionId,
        issueMonth: computeIssueMonth(dayjs(params.refillAt).utc()),
        assumeIssueMonthIssued: true,
      })
    : Math.max(1, params.subscription.currentStreakMonths + 1);

  return computeKiloPassBonusCreditsUsd({
    tier,
    cadence,
    startedAtIso: params.subscription.startedAt,
    streakMonths,
    isFirstTimeSubscriberEver: params.isFirstTimeSubscriberEver,
    welcomePromoPolicy: params.welcomePromoPolicy,
    welcomePromoEligibilityReason: params.welcomePromoEligibilityReason,
  });
}

function getCurrentKiloPassBonusCreditsUsd(params: {
  subscription: KiloPassSubscriptionState;
  isFirstTimeSubscriberEver: boolean;
  welcomePromoPolicy: KiloPassWelcomePromoPolicy;
  welcomePromoEligibilityReason: KiloPassWelcomePromoEligibilityReason | null;
}): number {
  return computeKiloPassBonusCreditsUsd({
    tier: params.subscription.tier,
    cadence: params.subscription.cadence,
    startedAtIso: params.subscription.startedAt,
    streakMonths: Math.max(1, params.subscription.currentStreakMonths),
    isFirstTimeSubscriberEver: params.isFirstTimeSubscriberEver,
    welcomePromoPolicy: params.welcomePromoPolicy,
    welcomePromoEligibilityReason: params.welcomePromoEligibilityReason,
  });
}

function getUsageStartInclusiveIso(params: {
  subscription: KiloPassSubscriptionState;
  baseCreditsIssuedAtIso: string | null;
  periodStartIso: string;
  nowUtc: ReturnType<typeof dayjs>;
}): string {
  let usageStartInclusiveIso = params.baseCreditsIssuedAtIso ?? params.periodStartIso;
  if (params.subscription.cadence !== KiloPassCadence.Yearly) {
    return usageStartInclusiveIso;
  }

  const nextYearlyIssueAtUtc =
    params.subscription.nextYearlyIssueAt != null
      ? dayjs(params.subscription.nextYearlyIssueAt).utc()
      : null;

  if (nextYearlyIssueAtUtc?.isValid() && params.nowUtc.isBefore(nextYearlyIssueAtUtc)) {
    usageStartInclusiveIso = nextYearlyIssueAtUtc.subtract(1, 'month').toISOString();
  } else if (params.subscription.startedAt != null) {
    const startedAtUtc = dayjs(params.subscription.startedAt).utc();
    if (startedAtUtc.isValid()) {
      const monthsElapsed = Math.max(0, params.nowUtc.diff(startedAtUtc, 'month'));
      usageStartInclusiveIso = startedAtUtc.add(monthsElapsed, 'month').toISOString();
    }
  }

  return usageStartInclusiveIso;
}

function isAtOrAfterIso(timestampIso: string, boundaryIso: string): boolean {
  const timestamp = dayjs(timestampIso).utc();
  const boundary = dayjs(boundaryIso).utc();
  return timestamp.isValid() && boundary.isValid() && !timestamp.isBefore(boundary);
}

function getStripePeriodEndSeconds(subscription: Stripe.Subscription): number | null {
  return subscription.items.data[0]?.current_period_end ?? null;
}

function getStripePeriodStartSeconds(subscription: Stripe.Subscription): number | null {
  return subscription.items.data[0]?.current_period_start ?? null;
}

async function getIsFirstTimeSubscriberEver(params: {
  kiloUserId: string;
  subscriptionId: string;
}): Promise<boolean> {
  const otherSubscriptions = await db
    .select({ id: kilo_pass_subscriptions.id })
    .from(kilo_pass_subscriptions)
    .where(
      and(
        eq(kilo_pass_subscriptions.kilo_user_id, params.kiloUserId),
        ne(kilo_pass_subscriptions.id, params.subscriptionId)
      )
    )
    .limit(1);

  return otherSubscriptions.length === 0;
}

function assertStripeManagedSubscription(
  subscription: KiloPassSubscriptionState
): asserts subscription is StripeManagedKiloPassSubscription {
  if (
    subscription.paymentProvider !== KiloPassPaymentProvider.Stripe ||
    !subscription.stripeSubscriptionId
  ) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'Manage this Kilo Pass subscription through the mobile app store.',
    });
  }
}

async function getLatestBonusLikeItemForSubscriptionId(params: {
  subscriptionId: string;
  periodStartIso: string;
}): Promise<{
  kind: KiloPassBonusKind;
  amountUsd: number;
} | null> {
  // Keep the existing latest-issuance interpretation; the id tie-breaker
  // makes duplicate issue months deterministic.
  const latestIssuance = db
    .select({ id: kilo_pass_issuances.id })
    .from(kilo_pass_issuances)
    .where(eq(kilo_pass_issuances.kilo_pass_subscription_id, params.subscriptionId))
    .orderBy(desc(kilo_pass_issuances.issue_month), desc(kilo_pass_issuances.id))
    .limit(1)
    .as('latest_issuance');

  // A bonus written after renewal can still belong to the previous base issuance.
  const currentPeriodBase = db
    .select({ id: kilo_pass_issuance_items.id })
    .from(kilo_pass_issuance_items)
    .innerJoin(
      credit_transactions,
      eq(kilo_pass_issuance_items.credit_transaction_id, credit_transactions.id)
    )
    .where(
      and(
        eq(kilo_pass_issuance_items.kilo_pass_issuance_id, latestIssuance.id),
        eq(kilo_pass_issuance_items.kind, KiloPassIssuanceItemKind.Base),
        gte(credit_transactions.created_at, params.periodStartIso)
      )
    );

  const unlockedItems = await db
    .select({
      kind: kilo_pass_issuance_items.kind,
      amountUsd: kilo_pass_issuance_items.amount_usd,
    })
    .from(kilo_pass_issuance_items)
    .innerJoin(
      latestIssuance,
      eq(kilo_pass_issuance_items.kilo_pass_issuance_id, latestIssuance.id)
    )
    .where(
      and(
        inArray(kilo_pass_issuance_items.kind, KILO_PASS_BONUS_LIKE_ITEM_KINDS),
        gte(kilo_pass_issuance_items.created_at, params.periodStartIso),
        exists(currentPeriodBase)
      )
    )
    .orderBy(asc(kilo_pass_issuance_items.kind))
    .limit(1);

  const unlockedItem = unlockedItems[0];
  if (!unlockedItem) {
    return null;
  }

  switch (unlockedItem.kind) {
    case KiloPassIssuanceItemKind.Bonus:
    case KiloPassIssuanceItemKind.ReferralBonus:
    case KiloPassIssuanceItemKind.PromoFirstMonth50Pct:
      return { kind: unlockedItem.kind, amountUsd: unlockedItem.amountUsd };
    default:
      return null;
  }
}

interface KiloPassUserBillingSnapshot {
  hasKiloPassThreshold: boolean;
  microdollarsUsed: number | undefined;
}

async function getKiloPassUserBillingSnapshot(
  kiloUserId: string
): Promise<KiloPassUserBillingSnapshot> {
  const rows = await db
    .select({
      kiloPassThreshold: kilocode_users.kilo_pass_threshold,
      microdollarsUsed: kilocode_users.microdollars_used,
    })
    .from(kilocode_users)
    .where(eq(kilocode_users.id, kiloUserId))
    .limit(1);
  const row = rows[0];
  return {
    hasKiloPassThreshold: row?.kiloPassThreshold != null,
    microdollarsUsed: row?.microdollarsUsed,
  };
}

/**
 * Get the credit transaction for the most recent base issuance of a subscription.
 *
 * The Kilo Pass usage window should start from when base credits were actually issued (via the
 * invoice.paid webhook), not from Stripe's `current_period_start`. There is often a gap between
 * these two timestamps during which usage is served from pre-existing credits, not pass credits.
 * Its cumulative-usage baseline is the canonical start for bonus-qualifying usage.
 */
async function getLatestBaseCreditsForSubscription(subscriptionId: string): Promise<{
  issuedAtIso: string;
  usageBaselineMicrodollars: number | null;
} | null> {
  const rows = await db
    .select({
      createdAt: credit_transactions.created_at,
      usageBaselineMicrodollars: credit_transactions.original_baseline_microdollars_used,
    })
    .from(kilo_pass_issuance_items)
    .innerJoin(
      kilo_pass_issuances,
      eq(kilo_pass_issuance_items.kilo_pass_issuance_id, kilo_pass_issuances.id)
    )
    .innerJoin(
      credit_transactions,
      eq(kilo_pass_issuance_items.credit_transaction_id, credit_transactions.id)
    )
    .where(
      and(
        eq(kilo_pass_issuances.kilo_pass_subscription_id, subscriptionId),
        eq(kilo_pass_issuance_items.kind, KiloPassIssuanceItemKind.Base)
      )
    )
    .orderBy(
      desc(kilo_pass_issuances.issue_month),
      desc(credit_transactions.created_at),
      desc(kilo_pass_issuances.id)
    )
    .limit(1);

  const row = rows[0];
  if (!row?.createdAt) return null;

  const parsed = dayjs(row.createdAt).utc();
  if (!parsed.isValid()) return null;

  return {
    issuedAtIso: parsed.toISOString(),
    usageBaselineMicrodollars: row.usageBaselineMicrodollars,
  };
}

async function getKiloPassCreditHistoryPage(params: {
  kiloUserId: string;
  subscriptionId: string;
  paymentProvider: KiloPassPaymentProvider;
  limit: number;
  cursor: { createdAt: string; id: string } | null;
}): Promise<{ rows: KiloPassCreditHistoryPageRow[]; hasMore: boolean }> {
  const pageSize = params.limit + 1;
  const cursor = params.cursor;
  const cursorCondition = (createdAt: SQLWrapper, id: SQLWrapper): SQL =>
    cursor
      ? sql`AND (${createdAt}, ${id}) < (${cursor.createdAt}::timestamptz, ${cursor.id}::uuid)`
      : sql``;

  const branches: SQL[] = [
    sql`(
      SELECT
        ${kilo_pass_issuance_items.id} AS id,
        ${kilo_pass_issuance_items.kind} AS kind,
        ${kilo_pass_issuance_items.amount_usd}::double precision AS amount_value,
        false AS amount_is_microdollars,
        ${credit_transactions.created_at} AS created_at,
        ${credit_transactions.description} AS description,
        ${credit_transactions.expiry_date} AS expiry_date
      FROM ${kilo_pass_issuance_items}
      INNER JOIN ${kilo_pass_issuances}
        ON ${kilo_pass_issuance_items.kilo_pass_issuance_id} = ${kilo_pass_issuances.id}
      INNER JOIN ${credit_transactions}
        ON ${kilo_pass_issuance_items.credit_transaction_id} = ${credit_transactions.id}
      WHERE ${kilo_pass_issuances.kilo_pass_subscription_id} = ${params.subscriptionId}
        ${cursorCondition(credit_transactions.created_at, kilo_pass_issuance_items.id)}
      ORDER BY ${credit_transactions.created_at} DESC, ${kilo_pass_issuance_items.id} DESC
      LIMIT ${pageSize}
    )`,
    sql`(
      SELECT
        ${credit_transactions.id} AS id,
        ${KiloPassIssuanceItemKind.Base}::text AS kind,
        ${credit_transactions.amount_microdollars}::double precision AS amount_value,
        true AS amount_is_microdollars,
        ${credit_transactions.created_at} AS created_at,
        ${credit_transactions.description} AS description,
        ${credit_transactions.expiry_date} AS expiry_date
      FROM ${kilo_pass_audit_log}
      INNER JOIN ${credit_transactions}
        ON ${kilo_pass_audit_log.related_credit_transaction_id} = ${credit_transactions.id}
      WHERE ${kilo_pass_audit_log.kilo_pass_subscription_id} = ${params.subscriptionId}
        AND ${kilo_pass_audit_log.action} = ${KiloPassAuditLogAction.BaseCreditsIssued}
        AND ${kilo_pass_audit_log.result} = ${KiloPassAuditLogResult.Success}
        AND starts_with(${credit_transactions.stripe_payment_id}, 'kilo-pass-base-upgrade-topup:')
        ${cursorCondition(credit_transactions.created_at, credit_transactions.id)}
      ORDER BY ${credit_transactions.created_at} DESC, ${credit_transactions.id} DESC
      LIMIT ${pageSize}
    )`,
  ];

  if (params.paymentProvider !== KiloPassPaymentProvider.Stripe) {
    const providerTransactionCreditPrefix = sql<string>`('kilo-pass:' || ${kilo_pass_store_purchases.payment_provider} || ':' || ${kilo_pass_store_purchases.provider_transaction_id})`;
    const upgradeRefundCategory = sql<string>`('kilo-pass-upgrade-refund:' || ${kilo_pass_store_purchases.payment_provider} || ':' || ${kilo_pass_store_purchases.provider_transaction_id})`;
    const upgradeBonusCategoryPrefix = sql<string>`('kilo-pass-upgrade-bonus-reversal:' || ${kilo_pass_store_purchases.payment_provider} || ':' || ${kilo_pass_store_purchases.provider_transaction_id} || ':%')`;
    const upgradePromoCategoryPrefix = sql<string>`('kilo-pass-upgrade-bonus-reversal:' || ${kilo_pass_store_purchases.payment_provider} || ':' || ${kilo_pass_store_purchases.provider_transaction_id} || ':' || ${KiloPassIssuanceItemKind.PromoFirstMonth50Pct} || ':%')`;

    branches.push(
      sql`(
        SELECT
          ${credit_transactions.id} AS id,
          ${KiloPassIssuanceItemKind.Base}::text AS kind,
          ${credit_transactions.amount_microdollars}::double precision AS amount_value,
          true AS amount_is_microdollars,
          ${credit_transactions.created_at} AS created_at,
          ${credit_transactions.description} AS description,
          ${credit_transactions.expiry_date} AS expiry_date
        FROM ${credit_transactions}
        INNER JOIN ${kilo_pass_store_purchases}
          ON ${kilo_pass_store_purchases.kilo_pass_subscription_id} = ${params.subscriptionId}
          AND ${kilo_pass_store_purchases.kilo_user_id} = ${params.kiloUserId}
          AND ${kilo_pass_store_purchases.payment_provider} = ${params.paymentProvider}
          AND ${credit_transactions.stripe_payment_id} = ${providerTransactionCreditPrefix}
        WHERE ${credit_transactions.kilo_user_id} = ${params.kiloUserId}
          AND ${credit_transactions.organization_id} IS NULL
          AND ${credit_transactions.amount_microdollars} > 0
          AND NOT EXISTS (
            SELECT 1
            FROM ${kilo_pass_issuance_items}
            WHERE ${kilo_pass_issuance_items.credit_transaction_id} = ${credit_transactions.id}
          )
          ${cursorCondition(credit_transactions.created_at, credit_transactions.id)}
        ORDER BY ${credit_transactions.created_at} DESC, ${credit_transactions.id} DESC
        LIMIT ${pageSize}
      )`
    );

    branches.push(
      sql`(
        SELECT
          ${credit_transactions.id} AS id,
          CASE
            WHEN ${credit_transactions.credit_category} LIKE ${upgradePromoCategoryPrefix}
              THEN ${KiloPassIssuanceItemKind.PromoFirstMonth50Pct}::text
            WHEN ${credit_transactions.credit_category} LIKE ${upgradeBonusCategoryPrefix}
              THEN ${KiloPassIssuanceItemKind.Bonus}::text
            ELSE ${KiloPassIssuanceItemKind.Base}::text
          END AS kind,
          ${credit_transactions.amount_microdollars}::double precision AS amount_value,
          true AS amount_is_microdollars,
          ${credit_transactions.created_at} AS created_at,
          ${credit_transactions.description} AS description,
          ${credit_transactions.expiry_date} AS expiry_date
        FROM ${credit_transactions}
        INNER JOIN ${kilo_pass_store_purchases}
          ON ${kilo_pass_store_purchases.kilo_pass_subscription_id} = ${params.subscriptionId}
          AND ${kilo_pass_store_purchases.kilo_user_id} = ${params.kiloUserId}
          AND ${kilo_pass_store_purchases.payment_provider} = ${params.paymentProvider}
          AND (${credit_transactions.credit_category} = ${upgradeRefundCategory}
            OR ${credit_transactions.credit_category} LIKE ${upgradeBonusCategoryPrefix})
        WHERE ${credit_transactions.kilo_user_id} = ${params.kiloUserId}
          AND ${credit_transactions.organization_id} IS NULL
          ${cursorCondition(credit_transactions.created_at, credit_transactions.id)}
        ORDER BY ${credit_transactions.created_at} DESC, ${credit_transactions.id} DESC
        LIMIT ${pageSize}
      )`
    );
  }

  const { rows: pageRows } = await db.execute<KiloPassCreditHistoryPageRow>(sql`
    SELECT
      page.id AS id,
      page.kind AS kind,
      page.amount_value AS amount_value,
      page.amount_is_microdollars AS amount_is_microdollars,
      page.created_at::text AS created_at,
      page.description AS description,
      page.expiry_date::text AS expiry_date
    FROM (${sql.join(branches, sql` UNION ALL `)}) AS page
    ORDER BY page.created_at DESC, page.id DESC
    LIMIT ${pageSize}
  `);

  const hasMore = pageRows.length > params.limit;
  return {
    rows: hasMore ? pageRows.slice(0, params.limit) : pageRows,
    hasMore,
  };
}

async function getCurrentPeriodInferenceMicrodollars(params: {
  kiloUserId: string;
  startInclusiveIso: string;
  endExclusiveIso: string;
}): Promise<number> {
  // Use primary (db) not replica: this drives the subscription-state response
  // shown immediately after usage writes, so staleness would misstate billing.
  return timedUsageQuery(
    {
      db,
      route: 'kiloPass.getState',
      queryLabel: 'kilo_pass_period_usage',
      scope: 'user',
      period: `${params.startInclusiveIso}/${params.endExclusiveIso}`,
      snapshot: true,
    },
    tx =>
      readKiloPassPeriodInferenceMicrodollars(tx, {
        userId: params.kiloUserId,
        startInclusiveIso: params.startInclusiveIso,
        endExclusiveIso: params.endExclusiveIso,
      })
  );
}

/**
 * Sum KiloClaw credit deductions (negative credit_transactions with a
 * `kiloclaw-subscription` category prefix) within a time window. Returns a
 * positive value in microdollars.
 */
async function getCurrentPeriodHostingMicrodollars(params: {
  kiloUserId: string;
  startInclusiveIso: string;
  endExclusiveIso: string;
}): Promise<number> {
  const result = await db
    .select({
      totalDeduction_mUsd: sql<unknown>`COALESCE(${sum(
        sql`ABS(${credit_transactions.amount_microdollars})`
      )}, 0)`,
    })
    .from(credit_transactions)
    .where(
      and(
        eq(credit_transactions.kilo_user_id, params.kiloUserId),
        isNull(credit_transactions.organization_id),
        sql`${credit_transactions.amount_microdollars} < 0`,
        sql`${credit_transactions.credit_category} LIKE 'kiloclaw-subscription%'`,
        sql`${credit_transactions.created_at} >= ${params.startInclusiveIso}`,
        sql`${credit_transactions.created_at} < ${params.endExclusiveIso}`
      )
    );

  return Number(result[0]?.totalDeduction_mUsd ?? 0);
}

async function getCurrentPeriodExaAndComputeMicrodollars(params: {
  kiloUserId: string;
  startInclusiveIso: string;
  endExclusiveIso: string;
}): Promise<number> {
  const [exaRows, computeRows] = await Promise.all([
    db
      .select({
        totalCost_mUsd: sql<unknown>`COALESCE(${sum(exa_usage_log.cost_microdollars)}, 0)`,
      })
      .from(exa_usage_log)
      .where(
        and(
          eq(exa_usage_log.kilo_user_id, params.kiloUserId),
          isNull(exa_usage_log.organization_id),
          eq(exa_usage_log.charged_to_balance, true),
          sql`${exa_usage_log.created_at} >= ${params.startInclusiveIso}`,
          sql`${exa_usage_log.created_at} < ${params.endExclusiveIso}`
        )
      ),
    db
      .select({
        totalCost_mUsd: sql<unknown>`COALESCE(${sum(compute_usage_charge.amount_microdollars)}, 0)`,
      })
      .from(compute_usage_charge)
      .where(
        and(
          eq(compute_usage_charge.user_id, params.kiloUserId),
          isNull(compute_usage_charge.organization_id),
          sql`${compute_usage_charge.created_at} >= ${params.startInclusiveIso}`,
          sql`${compute_usage_charge.created_at} < ${params.endExclusiveIso}`
        )
      ),
  ]);

  return Number(exaRows[0]?.totalCost_mUsd ?? 0) + Number(computeRows[0]?.totalCost_mUsd ?? 0);
}

async function getCurrentPeriodSpendUsd(params: {
  kiloUserId: string;
  startInclusiveIso: string;
  endExclusiveIso: string;
  usageBaselineMicrodollars: number | null;
  currentMicrodollarsUsed: number | undefined;
}): Promise<{
  currentPeriodUsageUsd: number;
  currentPeriodHostingCostUsd: number;
}> {
  const {
    kiloUserId,
    startInclusiveIso,
    endExclusiveIso,
    usageBaselineMicrodollars,
    currentMicrodollarsUsed,
  } = params;
  const usageWindow = { kiloUserId, startInclusiveIso, endExclusiveIso };
  const hostingMicrodollars = await getCurrentPeriodHostingMicrodollars(usageWindow);
  // Bonus issuance uses the cumulative counter. Without a current baseline, the display
  // counts only personal inference, KiloClaw hosting, balance-charged Exa, and settled compute.
  const usageMicrodollars =
    usageBaselineMicrodollars !== null && currentMicrodollarsUsed !== undefined
      ? Math.max(0, currentMicrodollarsUsed - usageBaselineMicrodollars)
      : await Promise.all([
          getCurrentPeriodInferenceMicrodollars(usageWindow),
          getCurrentPeriodExaAndComputeMicrodollars(usageWindow),
        ]).then(
          ([inferenceMicrodollars, exaAndComputeMicrodollars]) =>
            inferenceMicrodollars + exaAndComputeMicrodollars + hostingMicrodollars
        );

  return {
    currentPeriodUsageUsd: roundToCents(fromMicrodollars(usageMicrodollars)),
    currentPeriodHostingCostUsd: roundToCents(fromMicrodollars(hostingMicrodollars)),
  };
}

async function resolveKiloPassScheduledChangeForStripeSubscription(params: {
  stripeSubscriptionId: string;
}): Promise<z.infer<typeof KiloPassScheduledChangeSchema> | null> {
  let scheduledChange = await db.query.kilo_pass_scheduled_changes.findFirst({
    columns: {
      id: true,
      from_tier: true,
      from_cadence: true,
      to_tier: true,
      to_cadence: true,
      stripe_schedule_id: true,
      effective_at: true,
      status: true,
    },
    where: and(
      eq(kilo_pass_scheduled_changes.stripe_subscription_id, params.stripeSubscriptionId),
      isNull(kilo_pass_scheduled_changes.deleted_at)
    ),
  });

  if (!scheduledChange) {
    return null;
  }

  const isPending =
    scheduledChange.status === KiloPassScheduledChangeStatus.NotStarted ||
    scheduledChange.status === KiloPassScheduledChangeStatus.Active;
  if (isPending && !dayjs(scheduledChange.effective_at).isAfter(dayjs())) {
    const stripe = await getStripeClient();
    try {
      const stripeSchedule = await stripe.subscriptionSchedules.retrieve(
        scheduledChange.stripe_schedule_id
      );
      const providerStatus = maybeMapStripeScheduleStatusToDb(stripeSchedule.status);

      if (providerStatus && isTerminalKiloPassScheduleStatus(providerStatus)) {
        const reconciled = await reconcileKiloPassScheduledChangeTerminalStatus({
          dbOrTx: db,
          scheduledChangeId: scheduledChange.id,
          status: providerStatus,
        });
        if (reconciled) return null;

        const currentScheduledChange = await db.query.kilo_pass_scheduled_changes.findFirst({
          columns: {
            id: true,
            from_tier: true,
            from_cadence: true,
            to_tier: true,
            to_cadence: true,
            stripe_schedule_id: true,
            effective_at: true,
            status: true,
          },
          where: and(
            eq(kilo_pass_scheduled_changes.stripe_subscription_id, params.stripeSubscriptionId),
            isNull(kilo_pass_scheduled_changes.deleted_at)
          ),
        });
        if (!currentScheduledChange) return null;
        scheduledChange = currentScheduledChange;
      }

      logScheduledChangeWarning('Overdue Kilo Pass provider schedule remains pending', {
        scheduledChangeId: scheduledChange.id,
        scheduleId: scheduledChange.stripe_schedule_id,
        stripeSubscriptionId: params.stripeSubscriptionId,
        effectiveAt: scheduledChange.effective_at,
        localStatus: scheduledChange.status,
        providerStatus: stripeSchedule.status,
      });
    } catch (error) {
      captureException(error, {
        tags: {
          source: 'kilo_pass_scheduled_change',
          stage: 'overdue_read_reconciliation',
        },
        extra: {
          scheduledChangeId: scheduledChange.id,
          scheduleId: scheduledChange.stripe_schedule_id,
          stripeSubscriptionId: params.stripeSubscriptionId,
          effectiveAt: scheduledChange.effective_at,
          localStatus: scheduledChange.status,
        },
      });
    }
  }

  return {
    id: scheduledChange.id,
    fromTier: scheduledChange.from_tier,
    fromCadence: scheduledChange.from_cadence,
    toTier: scheduledChange.to_tier,
    toCadence: scheduledChange.to_cadence,
    effectiveAt:
      normalizeTimestampToIso(scheduledChange.effective_at) ?? scheduledChange.effective_at,
    status: scheduledChange.status,
  };
}

interface ActiveKiloPassPreloadedContext {
  welcomePromoAccountContext: Awaited<ReturnType<typeof getMonthlyWelcomePromoAccountContext>>;
  latestBaseCredits: Awaited<ReturnType<typeof getLatestBaseCreditsForSubscription>>;
  userBilling: KiloPassUserBillingSnapshot;
}

async function loadActiveKiloPassPreloadedContext(params: {
  kiloUserId: string;
  subscription: KiloPassSubscriptionState;
}): Promise<ActiveKiloPassPreloadedContext> {
  const [welcomePromoAccountContext, latestBaseCredits, userBilling] = await Promise.all([
    getMonthlyWelcomePromoAccountContext(db, {
      kiloUserId: params.kiloUserId,
      subscriptionId: params.subscription.subscriptionId,
      paymentProvider: params.subscription.paymentProvider,
    }),
    getLatestBaseCreditsForSubscription(params.subscription.subscriptionId),
    getKiloPassUserBillingSnapshot(params.kiloUserId),
  ]);
  return { welcomePromoAccountContext, latestBaseCredits, userBilling };
}

async function buildActiveKiloPassSubscriptionState(params: {
  kiloUserId: string;
  subscription: KiloPassSubscriptionState;
  periodStartIso: string;
  spendEndExclusiveIso: string;
  nextBillingAt: string | null;
  nowUtc: ReturnType<typeof dayjs>;
  stripeSubscriptionIdForScheduledChange: string | null;
  preloaded: ActiveKiloPassPreloadedContext;
}): Promise<KiloPassSubscriptionStateResponse> {
  const baseAmountUsd = getMonthlyPriceUsd(params.subscription.tier);
  const currentPeriodUsageStartIso = getUsageStartInclusiveIso({
    subscription: params.subscription,
    baseCreditsIssuedAtIso: null,
    periodStartIso: params.periodStartIso,
    nowUtc: params.nowUtc,
  });
  const { welcomePromoAccountContext, latestBaseCredits, userBilling } = params.preloaded;
  const currentPeriodBaseCredits =
    latestBaseCredits !== null &&
    isAtOrAfterIso(latestBaseCredits.issuedAtIso, currentPeriodUsageStartIso)
      ? latestBaseCredits
      : null;
  const usageStartInclusiveIso = getUsageStartInclusiveIso({
    subscription: params.subscription,
    baseCreditsIssuedAtIso: currentPeriodBaseCredits?.issuedAtIso ?? null,
    periodStartIso: params.periodStartIso,
    nowUtc: params.nowUtc,
  });
  const [
    latestBonusLikeItem,
    scheduledChange,
    { currentPeriodUsageUsd, currentPeriodHostingCostUsd },
  ] = await Promise.all([
    getLatestBonusLikeItemForSubscriptionId({
      subscriptionId: params.subscription.subscriptionId,
      periodStartIso: currentPeriodUsageStartIso,
    }),
    params.stripeSubscriptionIdForScheduledChange
      ? resolveKiloPassScheduledChangeForStripeSubscription({
          stripeSubscriptionId: params.stripeSubscriptionIdForScheduledChange,
        })
      : Promise.resolve(null),
    getCurrentPeriodSpendUsd({
      kiloUserId: params.kiloUserId,
      startInclusiveIso: usageStartInclusiveIso,
      endExclusiveIso: params.spendEndExclusiveIso,
      usageBaselineMicrodollars: currentPeriodBaseCredits?.usageBaselineMicrodollars ?? null,
      currentMicrodollarsUsed: userBilling.microdollarsUsed,
    }),
  ]);
  const isBonusUnlocked = latestBonusLikeItem !== null;
  const isBonusAvailableToUnlock = userBilling.hasKiloPassThreshold && !isBonusUnlocked;
  const { isFirstTimeSubscriberEver, welcomePromoPolicy, welcomePromoEligibilityReason } =
    welcomePromoAccountContext;
  const refillAt =
    params.subscription.cadence === KiloPassCadence.Yearly
      ? (params.subscription.nextYearlyIssueAt ?? params.nextBillingAt)
      : params.nextBillingAt;

  const projectedAmountUsd =
    isBonusUnlocked || isBonusAvailableToUnlock
      ? getCurrentKiloPassBonusCreditsUsd({
          subscription: params.subscription,
          isFirstTimeSubscriberEver,
          welcomePromoPolicy,
          welcomePromoEligibilityReason,
        })
      : null;

  return {
    ...params.subscription,
    endedAt: params.subscription.endedAt ?? null,
    nextBonusCreditsUsd: await getNextKiloPassBonusCreditsUsd({
      subscription: params.subscription,
      scheduledChange,
      refillAt,
      isFirstTimeSubscriberEver,
      welcomePromoPolicy,
      welcomePromoEligibilityReason,
    }),
    nextBillingAt: params.nextBillingAt,
    isFirstTimeSubscriberEver,
    currentPeriodBaseCreditsUsd: baseAmountUsd,
    currentPeriodUsageUsd,
    currentPeriodHostingCostUsd,
    currentPeriodBonusCreditsUsd: projectedAmountUsd,
    currentPeriodBonus: {
      status: isBonusUnlocked ? 'issued' : 'available',
      kind: latestBonusLikeItem?.kind ?? null,
      actualAmountUsd: latestBonusLikeItem?.amountUsd ?? null,
      projectedAmountUsd,
    },
    isBonusUnlocked,
    isBonusAvailableToUnlock,
    refillAt,
    scheduledChange,
  };
}

async function buildEndedKiloPassSubscriptionState(params: {
  kiloUserId: string;
  subscription: KiloPassSubscriptionState;
  status: Stripe.Subscription.Status;
  /**
   * The provider's end date, when the status came from a provider read. The
   * stored date wins when the row carries one; this value fills the gap for a
   * row whose date was never stored.
   */
  providerEndedAt?: string | null;
  isFirstTimeSubscriberEver?: boolean;
}): Promise<KiloPassSubscriptionStateResponse> {
  const baseAmountUsd = getMonthlyPriceUsd(params.subscription.tier);
  const isFirstTimeSubscriberEver =
    params.isFirstTimeSubscriberEver ??
    (await getIsFirstTimeSubscriberEver({
      kiloUserId: params.kiloUserId,
      subscriptionId: params.subscription.subscriptionId,
    }));

  return {
    ...params.subscription,
    status: params.status,
    endedAt: params.subscription.endedAt ?? params.providerEndedAt ?? null,
    nextBonusCreditsUsd: null,
    nextBillingAt: null,
    isFirstTimeSubscriberEver,
    currentPeriodBaseCreditsUsd: baseAmountUsd,
    currentPeriodUsageUsd: 0,
    currentPeriodHostingCostUsd: 0,
    currentPeriodBonusCreditsUsd: null,
    currentPeriodBonus: {
      status: 'available',
      kind: null,
      actualAmountUsd: null,
      projectedAmountUsd: null,
    },
    isBonusUnlocked: false,
    isBonusAvailableToUnlock: false,
    refillAt: null,
    scheduledChange: null,
  };
}

const GetCheckoutReturnStateOutputSchema = z.object({
  subscription: KiloPassSubscriptionStateBaseSchema.nullable(),
  creditsAwarded: z.boolean(),
  hostingIntent: z.enum(['none', 'expired_commit', 'standard', 'commit']),
  welcomePromoIneligibleDueToReusedFingerprint: z.boolean(),
});

const KiloClawHostingPlanSchema = z.enum(['standard', 'commit']);
const ActivateCheckoutHostingOutputSchema = z.discriminatedUnion('outcome', [
  z.object({
    outcome: z.literal('activated'),
    hostingIntent: KiloClawHostingPlanSchema,
  }),
  z.object({
    outcome: z.literal('not_requested'),
    hostingIntent: z.literal('none'),
  }),
  z.object({
    outcome: z.literal('retryable_failure'),
    hostingIntent: KiloClawHostingPlanSchema,
    reason: z.enum(KILO_PASS_HOSTING_RECOVERY_RETRYABLE_REASONS),
  }),
  z.object({
    outcome: z.literal('action_required'),
    hostingIntent: z.enum(['standard', 'commit', 'expired_commit']),
    reason: z.enum(KILO_PASS_HOSTING_RECOVERY_ACTION_REQUIRED_REASONS),
  }),
]);

type ActivateCheckoutHostingOutput = z.infer<typeof ActivateCheckoutHostingOutputSchema>;
type HostingActivationActionRequiredReason = Extract<
  ActivateCheckoutHostingOutput,
  { outcome: 'action_required' }
>['reason'];

type CreditEnrollmentDisposition = {
  idempotentConflict: boolean;
  actionRequiredReason: HostingActivationActionRequiredReason;
};

const CREDIT_ENROLLMENT_DISPOSITIONS = {
  commit_unavailable: {
    idempotentConflict: false,
    actionRequiredReason: 'expired_commit',
  },
  user_not_found: {
    idempotentConflict: false,
    actionRequiredReason: 'unexpected_error',
  },
  instance_not_found: {
    idempotentConflict: false,
    actionRequiredReason: 'missing_instance',
  },
  instance_destroyed: {
    idempotentConflict: false,
    actionRequiredReason: 'destroyed_instance',
  },
  active_subscription_exists: {
    idempotentConflict: true,
    actionRequiredReason: 'stale_intent',
  },
  unknown_price_version: {
    idempotentConflict: false,
    actionRequiredReason: 'unexpected_error',
  },
  price_version_mismatch: {
    idempotentConflict: false,
    actionRequiredReason: 'stale_intent',
  },
  insufficient_credits: {
    idempotentConflict: false,
    actionRequiredReason: 'insufficient_credits',
  },
  target_unavailable: {
    idempotentConflict: false,
    actionRequiredReason: 'destroyed_instance',
  },
  target_changed: {
    idempotentConflict: true,
    actionRequiredReason: 'stale_intent',
  },
  requires_reprovision: {
    idempotentConflict: false,
    actionRequiredReason: 'requires_reprovision',
  },
  duplicate_enrollment: {
    idempotentConflict: true,
    actionRequiredReason: 'stale_intent',
  },
} satisfies Record<CreditEnrollmentErrorReason, CreditEnrollmentDisposition>;

const PurchasePlatformSchema = z.enum(PURCHASE_PLATFORMS);
const PurchaseStorefrontSchema = z.enum(PURCHASE_STOREFRONTS);
const PurchaseProductSchema = z.enum(PURCHASE_PRODUCTS);

const GetPurchasePresentationInputSchema = z.object({
  platform: PurchasePlatformSchema.nullable().optional(),
  storefront: PurchaseStorefrontSchema.nullable().optional(),
  product: PurchaseProductSchema,
  program: z.string().max(64).nullable().optional(),
});

const PurchasePresentationCtaOutputSchema = z.object({
  label: z.string().nullable(),
  action: z.enum(PURCHASE_CTA_ACTIONS),
});

const GetPurchasePresentationOutputSchema = z.object({
  kind: z.enum(PURCHASE_PRESENTATION_KINDS),
  statusClass: z.enum(PURCHASE_STATUS_CLASSES),
  reason: z.enum(PURCHASE_PRESENTATION_REASONS).nullable(),
  cta: PurchasePresentationCtaOutputSchema,
  webUrl: z.string().nullable(),
  program: z.string().nullable(),
});

const CreateCheckoutSessionInputSchema = z.object({
  tier: KiloPassTierSchema,
  cadence: KiloPassCadenceSchema,
  platform: PurchasePlatformSchema.nullable().optional(),
  storefront: PurchaseStorefrontSchema.nullable().optional(),
  product: PurchaseProductSchema.nullable().optional(),
  program: z.string().max(64).nullable().optional(),
});

const CreateCheckoutSessionOutputSchema = z.object({
  url: z.url().nullable(),
});

const CancelSubscriptionOutputSchema = z.object({
  success: z.boolean(),
});

const ScheduleChangeInputSchema = z.object({
  targetTier: KiloPassTierSchema,
  targetCadence: KiloPassCadenceSchema,
});

const ScheduleChangeOutputSchema = z.object({
  scheduledChangeId: z.string(),
  effectiveAt: z.string(),
});

const CancelScheduledChangeOutputSchema = z.object({
  success: z.boolean(),
});

const GetScheduledChangeOutputSchema = z.object({
  scheduledChange: KiloPassScheduledChangeSchema.nullable(),
});

async function isExpectedCreditHostingActive(params: {
  userId: string;
  instanceId: string;
  plan: 'standard' | 'commit';
  priceVersion: KiloClawPriceVersion;
}): Promise<boolean> {
  const [activeSubscription] = await db
    .select({ id: kiloclaw_subscriptions.id })
    .from(kiloclaw_subscriptions)
    .innerJoin(kiloclaw_instances, eq(kiloclaw_instances.id, kiloclaw_subscriptions.instance_id))
    .where(
      and(
        eq(kiloclaw_subscriptions.user_id, params.userId),
        eq(kiloclaw_subscriptions.instance_id, params.instanceId),
        eq(kiloclaw_subscriptions.status, 'active'),
        eq(kiloclaw_subscriptions.plan, params.plan),
        eq(kiloclaw_subscriptions.payment_source, 'credits'),
        isNull(kiloclaw_subscriptions.stripe_subscription_id),
        isNull(kiloclaw_subscriptions.transferred_to_subscription_id),
        eq(kiloclaw_subscriptions.kiloclaw_price_version, params.priceVersion),
        isNull(kiloclaw_instances.destroyed_at),
        isNull(kiloclaw_instances.organization_id)
      )
    )
    .limit(1);

  return activeSubscription !== undefined;
}

async function getSettledKiloPassCheckoutSubscription(params: {
  userId: string;
  stripeSubscriptionId: string;
}): Promise<{
  id: string;
  creditsAwarded: boolean;
  welcomePromoEligibilityReason: KiloPassWelcomePromoEligibilityReason | null;
} | null> {
  const subscription = await db.query.kilo_pass_subscriptions.findFirst({
    columns: { id: true },
    where: and(
      eq(kilo_pass_subscriptions.kilo_user_id, params.userId),
      eq(kilo_pass_subscriptions.stripe_subscription_id, params.stripeSubscriptionId)
    ),
  });
  if (!subscription) {
    return null;
  }

  const [issuedBaseCredits] = await db
    .select({
      welcomePromoEligibilityReason: kilo_pass_issuances.initial_welcome_promo_eligibility_reason,
    })
    .from(kilo_pass_issuance_items)
    .innerJoin(
      kilo_pass_issuances,
      eq(kilo_pass_issuance_items.kilo_pass_issuance_id, kilo_pass_issuances.id)
    )
    .where(
      and(
        eq(kilo_pass_issuances.kilo_pass_subscription_id, subscription.id),
        eq(kilo_pass_issuance_items.kind, KiloPassIssuanceItemKind.Base)
      )
    )
    .orderBy(asc(kilo_pass_issuances.issue_month))
    .limit(1);

  return {
    id: subscription.id,
    creditsAwarded: issuedBaseCredits !== undefined,
    welcomePromoEligibilityReason: issuedBaseCredits?.welcomePromoEligibilityReason ?? null,
  };
}

const PERSONAL_KILO_PASS_CHECKOUT_FLOW = 'personal_kilo_pass' as const;

export type PersonalKiloPassCheckoutDependencies = ServiceFeeCheckoutDependencies & {
  createSession?: CheckoutSessionCreateFn;
  retrievePriceUnitAmount?: typeof resolveFixedUsdPriceUnitAmount;
};

function createDefaultPersonalKiloPassCheckoutDependencies(
  stripe: Stripe
): PersonalKiloPassCheckoutDependencies {
  const stores = createServiceFeeStores();
  return {
    store: stores.assessments,
    stripe: stripe,
    listCheckoutLineItems: (sessionId, listParams) =>
      stripe.checkout.sessions.listLineItems(sessionId, listParams),
    expireCheckoutSession: sessionId => stripe.checkout.sessions.expire(sessionId),
    createSession: sessionParams =>
      stripe.checkout.sessions.create(sessionParams, { timeout: 10_000 }),
  };
}

function requireTopUpPriceReader(
  stripeReader: PersonalKiloPassCheckoutDependencies['stripe']
): TopUpPriceReader {
  if (!stripeReader || !('prices' in stripeReader) || !stripeReader.prices) {
    throw new Error('Stripe price reader is required to create a Kilo Pass checkout session');
  }
  return stripeReader as TopUpPriceReader;
}

export async function createPersonalKiloPassCheckoutSession(params: {
  kiloUserId: string;
  stripeCustomerId: string;
  tier: KiloPassTier;
  cadence: KiloPassCadence;
  affiliateTrackingId: string;
  priceId: string;
  deps?: PersonalKiloPassCheckoutDependencies;
  paidCreditTerms?: PaidCreditTerms;
}): Promise<CheckoutSessionLike & { amountCents: number }> {
  const paidCreditTerms = params.paidCreditTerms ?? getPaidCreditTerms('pass', params.deps?.now);
  const stripe = await getStripeClient();
  const deps = {
    ...createDefaultPersonalKiloPassCheckoutDependencies(stripe),
    ...params.deps,
  };
  const priceReader = requireTopUpPriceReader(deps.stripe);
  let principalMinor: number;
  let priceTaxBehavior: Stripe.Price.TaxBehavior | null | undefined;
  if (deps.retrievePriceUnitAmount) {
    principalMinor = await deps.retrievePriceUnitAmount({
      stripe: priceReader,
      priceId: params.priceId,
    });
  } else {
    const priceDetails = await resolveFixedUsdPriceDetails({
      stripe: priceReader,
      priceId: params.priceId,
    });
    principalMinor = priceDetails.unitAmount;
    priceTaxBehavior = priceDetails.taxBehavior;
  }

  const prepared = await prepareTopUpCheckoutFee({
    flow: PERSONAL_KILO_PASS_CHECKOUT_FLOW,
    principalMinor,
    kiloUserId: params.kiloUserId,
    stripeCustomerId: params.stripeCustomerId,
    taxPrincipal: {
      kind: 'price',
      priceId: params.priceId,
      ...(priceTaxBehavior !== undefined ? { taxBehavior: priceTaxBehavior } : {}),
    },
    deps,
  });

  const productMetadata = buildKiloPassCheckoutMetadata({
    kiloUserId: params.kiloUserId,
    tier: params.tier,
    cadence: params.cadence,
    affiliateTrackingId: params.affiliateTrackingId,
    paidCreditPolicy: paidCreditTerms,
  });
  const sessionMetadata = mergeServiceFeeCommercialMetadata(
    productMetadata,
    prepared.commercialMetadata
  );
  const createSession =
    deps.createSession ?? (sessionParams => stripe.checkout.sessions.create(sessionParams));

  const session = await createTopUpCheckoutSession({
    prepared,
    buildSessionParams: feeLine => ({
      mode: 'subscription',
      ...(paidCreditTerms === 'one_year' && {
        custom_text: {
          submit: {
            message:
              'Each monthly base-credit allotment expires one year after issuance. Bonus-credit deadlines are unchanged.',
          },
        },
      }),
      customer: params.stripeCustomerId,
      allow_promotion_codes: true,
      billing_address_collection: 'required',
      line_items: feeLine
        ? [{ price: params.priceId, quantity: 1 }, feeLine]
        : [{ price: params.priceId, quantity: 1 }],
      customer_update: {
        name: 'auto',
        address: 'auto',
      },
      tax_id_collection: {
        enabled: true,
        required: 'never',
      },
      success_url: `${APP_URL}/payments/kilo-pass/awarding?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${APP_URL}/profile?kilo_pass_checkout=cancelled`,
      subscription_data: {
        metadata: productMetadata,
      },
      metadata: sessionMetadata,
      expand: ['line_items.data.price.product'],
    }),
    createSession,
    deps,
  });
  // Report the resolved principal explicitly; the caller enqueues it inside its transaction.
  return { ...session, amountCents: principalMinor };
}

export type CreatePersonalKiloPassCheckoutSession = typeof createPersonalKiloPassCheckoutSession;

async function guardAndAbandonEffectiveScheduledChangeInvoices(params: {
  stripe: Stripe;
  subscriptionId: string;
  stripeSubscriptionId: string;
  scheduledChange: { id: string; effective_at: string };
  alreadyPaidMessage: string;
}): Promise<void> {
  const { stripe, subscriptionId, stripeSubscriptionId, scheduledChange, alreadyPaidMessage } =
    params;
  const effectiveUtc = dayjs(scheduledChange.effective_at).utc();
  if (effectiveUtc.valueOf() > dayjs().utc().valueOf()) {
    return;
  }

  const effectiveMonth = computeIssueMonth(effectiveUtc);
  const [paidIssuance] = await db
    .select({ id: kilo_pass_issuances.id })
    .from(kilo_pass_issuances)
    .where(
      and(
        eq(kilo_pass_issuances.kilo_pass_subscription_id, subscriptionId),
        eq(kilo_pass_issuances.source, KiloPassIssuanceSource.StripeInvoice),
        gte(kilo_pass_issuances.issue_month, effectiveMonth)
      )
    )
    .limit(1);
  if (paidIssuance) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: alreadyPaidMessage,
    });
  }

  if (
    await hasPaidScheduledChangeInvoice({
      stripe,
      stripeSubscriptionId,
      scheduledChangeId: scheduledChange.id,
    })
  ) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: alreadyPaidMessage,
    });
  }

  // Abandon collectible draft/open invoices and void any matching uncollectible
  // invoice (Stripe still allows uncollectible invoices to be paid later) before
  // releasing the schedule so Stripe cannot collect after the row is soft-deleted.
  await abandonCollectibleInvoicesForStripeSubscription({
    stripe,
    stripeSubscriptionId,
  });

  const uncollectibleInvoices = await listAllStripeSubscriptionInvoicesByStatus({
    stripe,
    stripeSubscriptionId,
    status: 'uncollectible',
  });
  for (const inv of uncollectibleInvoices) {
    if (!invoiceMatchesScheduledChangeId(inv, scheduledChange.id)) continue;
    try {
      await stripe.invoices.voidInvoice(inv.id);
    } catch (error) {
      const current = await stripe.invoices.retrieve(inv.id);
      if (current.status === 'void' || current.status === 'paid') continue;
      throw error;
    }
  }

  // Re-check paid invoices after abandoning to close the window where Stripe
  // settled an open/uncollectible invoice between the initial check and voidInvoice.
  if (
    await hasPaidScheduledChangeInvoice({
      stripe,
      stripeSubscriptionId,
      scheduledChangeId: scheduledChange.id,
    })
  ) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: alreadyPaidMessage,
    });
  }
}

const personalKiloPassProcedure = baseProcedure.use(({ ctx, next }) => {
  assertSignedOrganizationScope(ctx, undefined);
  return next();
});

type KiloPassStateQueryContext = Pick<
  TRPCContext,
  'user' | 'preloadedKiloPassState' | 'requestCache'
>;

type KiloPassStateRead = {
  userId: string;
  promise: Promise<KiloPassSubscriptionState | null>;
};

const inFlightKiloPassState = new WeakMap<
  object,
  KiloPassStateRead | Map<string, KiloPassStateRead>
>();

/**
 * Coalesces concurrent Kilo Pass state reads within one request so tRPC procedures in the same
 * batch share a single query. Keys on the request-scoped `requestCache` object, which survives the
 * per-procedure context copies middleware `next({ ctx })` shallow-merges create. Entries are
 * removed as soon as the promise settles, so sequential calls always observe fresh database state.
 */
export function resolveKiloPassStateForQuery(
  ctx: KiloPassStateQueryContext
): Promise<KiloPassSubscriptionState | null> {
  const preloaded = ctx.preloadedKiloPassState;
  if (preloaded && preloaded.userId === ctx.user.id) {
    return Promise.resolve(preloaded.state);
  }

  const userId = ctx.user.id;
  const cacheKey = ctx.requestCache ?? ctx;
  const cached = inFlightKiloPassState.get(cacheKey);
  let existing: KiloPassStateRead | undefined;
  if (cached instanceof Map) {
    existing = cached.get(userId);
  } else if (cached?.userId === userId) {
    existing = cached;
  }
  if (existing) return existing.promise;

  const promise = getKiloPassStateForUser(db, userId);
  const entry: KiloPassStateRead = { userId, promise };
  const cleanup = () => {
    const current = inFlightKiloPassState.get(cacheKey);
    if (current === entry) {
      inFlightKiloPassState.delete(cacheKey);
    } else if (current instanceof Map && current.get(userId) === entry) {
      current.delete(userId);
    }
  };
  promise.then(cleanup, cleanup);

  if (!cached) {
    inFlightKiloPassState.set(cacheKey, entry);
  } else if (cached instanceof Map) {
    cached.set(userId, entry);
  } else {
    const byUserId = new Map<string, KiloPassStateRead>([
      [cached.userId, cached],
      [userId, entry],
    ]);
    inFlightKiloPassState.set(cacheKey, byUserId);
  }
  return promise;
}

async function getAverageMonthlyUsageLast3MonthsUsd(params: {
  userId: string;
  route: string;
  omitErrorMessage?: boolean;
}): Promise<number> {
  const now = dayjs().utc();
  const since = now.subtract(3, 'months').startOf('day');
  const coverage = await getUsageCoverage();
  // Allow the usual few hours of rollup lag, but never recommend a tier from partial history.
  if (
    !coverage ||
    since.isBefore(coverage.startDate) ||
    now.subtract(8, 'hours').isAfter(coverage.endDate)
  ) {
    throw new TRPCError({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Three months of usage history are temporarily unavailable',
    });
  }

  const usage = await timedUsageQuery(
    {
      db: readDb,
      route: params.route,
      queryLabel: 'kilo_pass_avg_3mo_usage',
      scope: 'user',
      period: '3months',
      omitErrorMessage: params.omitErrorMessage,
      snapshot: true,
    },
    tx =>
      readProfileUsage(tx, {
        userId: params.userId,
        scope: { kind: 'personal' },
        since: since.toISOString(),
        groupBy: {},
        coverage,
      })
  );

  const totalCost_mUsd = usage.reduce((total, day) => total + day.total_cost, 0);
  return roundToCents(fromMicrodollars(totalCost_mUsd) / 3);
}

async function withUsageReadDeadline<T>(run: () => Promise<T>): Promise<T> {
  const remainingTimeoutMs = currentUsageReadScope()?.remainingTimeoutMs();
  if (remainingTimeoutMs === undefined) return run();
  if (remainingTimeoutMs <= 0) {
    throw new TRPCError({
      code: 'TIMEOUT',
      message: 'Usage data temporarily unavailable',
    });
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      run(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(
            new TRPCError({
              code: 'TIMEOUT',
              message: 'Usage data temporarily unavailable',
            })
          );
        }, remainingTimeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function resolveAverageMonthlyUsageLast3MonthsOrNull(params: {
  userId: string;
  route: string;
  omitErrorMessage?: boolean;
}): Promise<number | null> {
  try {
    return await withUsageReadDeadline(() => getAverageMonthlyUsageLast3MonthsUsd(params));
  } catch (error) {
    if (
      error instanceof TRPCError &&
      (error.code === 'SERVICE_UNAVAILABLE' || error.code === 'TIMEOUT')
    ) {
      return null;
    }
    captureException(error);
    return null;
  }
}

function withAverageMonthlyUsage<T extends Record<string, unknown>>(
  state: T,
  includeAverageMonthlyUsageLast3Months: boolean,
  averageMonthlyUsageUsd: number | null | undefined
): T & { averageMonthlyUsageUsd?: number | null } {
  if (!includeAverageMonthlyUsageLast3Months) return state;
  return { ...state, averageMonthlyUsageUsd: averageMonthlyUsageUsd ?? null };
}

export const kiloPassRouter = createTRPCRouter({
  getPurchasePresentation: personalKiloPassProcedure
    .input(GetPurchasePresentationInputSchema)
    .output(GetPurchasePresentationOutputSchema)
    .query(async ({ ctx, input }) => {
      return getPurchasePresentationForUser(readDb, ctx.user.id, {
        platform: input.platform,
        storefront: input.storefront,
        product: input.product,
        program: input.program,
      });
    }),

  getAverageMonthlyUsageLast3Months: personalKiloPassProcedure
    .output(GetAverageMonthlyUsageLast3MonthsOutputSchema)
    .query(async ({ ctx }) => {
      const averageMonthlyUsageUsd = await withUsageReadDeadline(() =>
        getAverageMonthlyUsageLast3MonthsUsd({
          userId: ctx.user.id,
          route: 'kiloPass.getAverageMonthlyUsageLast3Months',
          omitErrorMessage: ctx.userBearerFamily === 'uts',
        })
      );
      return { averageMonthlyUsageUsd };
    }),

  getSidebarPromoEligibility: personalKiloPassProcedure
    .output(SidebarPromoEligibilityOutputSchema)
    .query(async ({ ctx }) => {
      const subscription = await getKiloPassStateForUser(readDb, ctx.user.id);
      return {
        showPromoBanner: !subscription || isKiloPassSubscriptionEndedStatus(subscription.status),
      };
    }),

  getReferralRewardSummary: personalKiloPassProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.billingRead })
    .output(KiloPassReferralRewardSummaryOutputSchema)
    .query(async ({ ctx }) => {
      const [rewardRows, capRows, subscription] = await Promise.all([
        db
          .select({
            id: impact_referral_rewards.id,
            role: impact_referral_rewards.beneficiary_role,
            status: impact_referral_rewards.status,
            rewardAmountUsd: impact_referral_rewards.reward_amount_usd,
            earnedAt: impact_referral_rewards.earned_at,
            appliedAt: impact_referral_rewards.applied_at,
            expiresAt: impact_referral_rewards.expires_at,
            sourceTier: impact_referral_rewards.source_tier,
            reviewReason: impact_referral_rewards.review_reason,
          })
          .from(impact_referral_rewards)
          .where(
            and(
              eq(impact_referral_rewards.product, ImpactReferralProduct.KiloPass),
              eq(impact_referral_rewards.reward_kind, ImpactReferralRewardKind.KiloPassBonus),
              eq(impact_referral_rewards.beneficiary_user_id, ctx.user.id)
            )
          )
          .orderBy(
            desc(impact_referral_rewards.earned_at),
            desc(impact_referral_rewards.created_at)
          ),
        db
          .select({ grantedRewards: sql<number>`COUNT(*)::int` })
          .from(impact_referral_reward_decisions)
          .where(
            and(
              eq(impact_referral_reward_decisions.product, ImpactReferralProduct.KiloPass),
              eq(
                impact_referral_reward_decisions.reward_kind,
                ImpactReferralRewardKind.KiloPassBonus
              ),
              eq(impact_referral_reward_decisions.beneficiary_user_id, ctx.user.id),
              eq(
                impact_referral_reward_decisions.beneficiary_role,
                ImpactReferralBeneficiaryRole.Referrer
              ),
              eq(impact_referral_reward_decisions.outcome, ImpactReferralDecisionOutcome.Granted)
            )
          ),
        getKiloPassStateForUser(readDb, ctx.user.id),
      ]);

      const rewards = rewardRows.map(row => ({
        id: row.id,
        role: row.role,
        status: row.status,
        rewardAmountUsd: row.rewardAmountUsd ?? 0,
        earnedAt: normalizeTimestampToIso(row.earnedAt) ?? row.earnedAt,
        appliedAt: normalizeTimestampToIso(row.appliedAt),
        expiresAt: normalizeTimestampToIso(row.expiresAt),
        sourceTier: row.sourceTier,
        reviewReason: row.reviewReason,
      }));

      const nowMs = Date.now();
      const pendingRewards = rewards.filter(reward => {
        if (!KILO_PASS_PENDING_REFERRAL_REWARD_STATUSES.has(reward.status)) return false;
        if (!reward.expiresAt) return true;
        return new Date(reward.expiresAt).getTime() > nowMs;
      });
      const appliedRewards = rewards.filter(
        reward => reward.status === ImpactReferralRewardStatus.Applied
      );
      const sumRewardAmounts = (items: typeof rewards) =>
        roundToCents(items.reduce((total, reward) => total + reward.rewardAmountUsd, 0));
      const grantedRewards = capRows[0]?.grantedRewards ?? 0;

      return {
        subscriptionContext: subscription
          ? {
              status: subscription.status,
              cadence: subscription.cadence,
              cancelAtPeriodEnd: subscription.cancelAtPeriodEnd,
            }
          : null,
        totals: {
          totalRewards: rewards.length,
          pendingRewards: pendingRewards.length,
          appliedRewards: appliedRewards.length,
          totalRewardAmountUsd: sumRewardAmounts(rewards),
          pendingRewardAmountUsd: sumRewardAmounts(pendingRewards),
          appliedRewardAmountUsd: sumRewardAmounts(appliedRewards),
        },
        referrerCap: {
          grantedRewards,
          limit: KILO_PASS_REFERRER_REWARD_CAP,
          reached: grantedRewards >= KILO_PASS_REFERRER_REWARD_CAP,
        },
        rewards,
      };
    }),

  getState: personalKiloPassProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.billingRead })
    .input(GetStateInputSchema)
    .output(GetStateOutputSchema)
    .query(async ({ ctx, input }) => {
      const includeAverageMonthlyUsageLast3Months =
        input?.includeAverageMonthlyUsageLast3Months === true;
      const usageParams = {
        userId: ctx.user.id,
        route: 'kiloPass.getState',
        omitErrorMessage: ctx.userBearerFamily === 'uts',
      };
      const subscriptionBase = await resolveKiloPassStateForQuery(ctx);
      if (!subscriptionBase) {
        return withAverageMonthlyUsage(
          {
            subscription: null,
            isEligibleForFirstMonthPromo: true,
          },
          includeAverageMonthlyUsageLast3Months,
          includeAverageMonthlyUsageLast3Months
            ? await resolveAverageMonthlyUsageLast3MonthsOrNull(usageParams)
            : undefined
        );
      }

      // A pass that already ended is final: the stored status and end date are
      // the whole answer, and no provider read can revive it. Reading the
      // provider here turned a lapsed pass into a load error whenever that read
      // failed, so every terminal state answers before the provider is touched.
      if (isKiloPassSubscriptionEndedStatus(subscriptionBase.status)) {
        const endedState = buildEndedKiloPassSubscriptionState({
          kiloUserId: ctx.user.id,
          subscription: subscriptionBase,
          status: subscriptionBase.status,
        });
        if (!includeAverageMonthlyUsageLast3Months) {
          return {
            subscription: await endedState,
            isEligibleForFirstMonthPromo: false,
          };
        }
        const [subscription, averageMonthlyUsageUsd] = await Promise.all([
          endedState,
          resolveAverageMonthlyUsageLast3MonthsOrNull(usageParams),
        ]);
        return {
          subscription,
          isEligibleForFirstMonthPromo: false,
          averageMonthlyUsageUsd,
        };
      }

      if (subscriptionBase.paymentProvider !== KiloPassPaymentProvider.Stripe) {
        const [latestStorePurchase, preloaded] = await Promise.all([
          db.query.kilo_pass_store_purchases.findFirst({
            where: and(
              eq(
                kilo_pass_store_purchases.kilo_pass_subscription_id,
                subscriptionBase.subscriptionId
              ),
              eq(kilo_pass_store_purchases.payment_provider, subscriptionBase.paymentProvider)
            ),
            orderBy: desc(kilo_pass_store_purchases.purchased_at),
          }),
          loadActiveKiloPassPreloadedContext({
            kiloUserId: ctx.user.id,
            subscription: subscriptionBase,
          }),
        ]);
        const nextBillingAt =
          normalizeTimestampToIso(latestStorePurchase?.expires_at) ??
          getNextBillingAtFromSubscriptionStart(subscriptionBase);
        const nowUtc = dayjs().utc();
        const nowIso = nowUtc.toISOString();
        const subscription = await buildActiveKiloPassSubscriptionState({
          kiloUserId: ctx.user.id,
          subscription: subscriptionBase,
          periodStartIso:
            normalizeTimestampToIso(latestStorePurchase?.purchased_at) ??
            subscriptionBase.startedAt ??
            nowIso,
          spendEndExclusiveIso: nowIso,
          nextBillingAt,
          nowUtc,
          stripeSubscriptionIdForScheduledChange: null,
          preloaded,
        });

        return {
          subscription,
          isEligibleForFirstMonthPromo: false,
        };
      }

      assertStripeManagedSubscription(subscriptionBase);

      const stripeCustomerId = ctx.user.stripe_customer_id;
      if (!stripeCustomerId) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'Missing Stripe customer for user.',
        });
      }

      const stripe = await getStripeClient();
      const [stripeSubscription, preloaded] = await Promise.all([
        stripe.subscriptions.retrieve(subscriptionBase.stripeSubscriptionId),
        loadActiveKiloPassPreloadedContext({
          kiloUserId: ctx.user.id,
          subscription: subscriptionBase,
        }),
      ]);

      if (isKiloPassSubscriptionEndedStatus(stripeSubscription.status)) {
        const endedState = buildEndedKiloPassSubscriptionState({
          kiloUserId: ctx.user.id,
          subscription: subscriptionBase,
          status: stripeSubscription.status,
          providerEndedAt: getStripeReportedEndedAtIso(stripeSubscription),
          isFirstTimeSubscriberEver: preloaded.welcomePromoAccountContext.isFirstTimeSubscriberEver,
        });
        if (!includeAverageMonthlyUsageLast3Months) {
          return {
            subscription: await endedState,
            isEligibleForFirstMonthPromo: false,
          };
        }
        const [subscription, averageMonthlyUsageUsd] = await Promise.all([
          endedState,
          resolveAverageMonthlyUsageLast3MonthsOrNull(usageParams),
        ]);
        return {
          subscription,
          isEligibleForFirstMonthPromo: false,
          averageMonthlyUsageUsd,
        };
      }

      const periodEndSeconds = getStripePeriodEndSeconds(stripeSubscription);
      if (typeof periodEndSeconds !== 'number') {
        throw new KiloPassError(
          `Stripe subscription missing billing period end: subscription=${stripeSubscription.id} status=${stripeSubscription.status}`,
          {
            kilo_user_id: ctx.user.id,
            stripe_subscription_id: stripeSubscription.id,
          }
        );
      }

      const periodStartSeconds = getStripePeriodStartSeconds(stripeSubscription);
      if (typeof periodStartSeconds !== 'number') {
        throw new KiloPassError(
          `Stripe subscription missing billing period start: subscription=${stripeSubscription.id} status=${stripeSubscription.status}`,
          {
            kilo_user_id: ctx.user.id,
            stripe_subscription_id: stripeSubscription.id,
          }
        );
      }

      const nextBillingAt = secondsToIso(periodEndSeconds);
      const nowUtc = dayjs().utc();
      const nowIso = nowUtc.toISOString();
      const subscription = await buildActiveKiloPassSubscriptionState({
        kiloUserId: ctx.user.id,
        subscription: subscriptionBase,
        periodStartIso: secondsToIso(periodStartSeconds),
        spendEndExclusiveIso: nowIso,
        nextBillingAt,
        nowUtc,
        stripeSubscriptionIdForScheduledChange: subscriptionBase.stripeSubscriptionId,
        preloaded,
      });

      return {
        subscription,
        isEligibleForFirstMonthPromo: false,
      };
    }),

  /**
   * Intended for the Stripe Checkout return flow: poll until the subscription exists and
   * we've issued the initial base credits for that subscription.
   */
  getCheckoutReturnState: personalKiloPassProcedure
    .input(z.object({ sessionId: z.string().min(1) }))
    .output(GetCheckoutReturnStateOutputSchema)
    .query(async ({ ctx, input }) => {
      const subscription = await getKiloPassStateForUser(db, ctx.user.id);
      if (!subscription) {
        return {
          subscription: null,
          creditsAwarded: false,
          hostingIntent: 'none',
          welcomePromoIneligibleDueToReusedFingerprint: false,
        };
      }

      const stripe = await getStripeClient();
      const checkoutSession = await stripe.checkout.sessions.retrieve(input.sessionId);
      const checkoutHostingIntent = checkoutSession.metadata?.kiloclawHostingPlan;
      let hostingIntent: 'none' | 'expired_commit' | 'standard' | 'commit' =
        checkoutHostingIntent === 'standard' || checkoutHostingIntent === 'commit'
          ? checkoutHostingIntent
          : 'none';
      if (hostingIntent === 'commit') {
        const checkoutSubscription = checkoutSession.subscription;
        const checkoutSubscriptionId =
          typeof checkoutSubscription === 'string'
            ? checkoutSubscription
            : checkoutSubscription?.id;
        if (checkoutSubscriptionId) {
          const verifiedSubscription = await stripe.subscriptions.retrieve(checkoutSubscriptionId);
          if (!isBeforeKiloClawCommitSalesCutoff(new Date(verifiedSubscription.created * 1000))) {
            hostingIntent = 'expired_commit';
          }
        }
      }
      const stripeSubscription = checkoutSession.subscription;
      const stripeSubscriptionId =
        typeof stripeSubscription === 'string' ? stripeSubscription : stripeSubscription?.id;
      if (!stripeSubscriptionId) {
        return {
          subscription: null,
          creditsAwarded: false,
          hostingIntent,
          welcomePromoIneligibleDueToReusedFingerprint: false,
        };
      }

      const settledSubscription = await getSettledKiloPassCheckoutSubscription({
        userId: ctx.user.id,
        stripeSubscriptionId,
      });

      return {
        subscription: settledSubscription
          ? { ...subscription, endedAt: subscription.endedAt ?? null }
          : null,
        creditsAwarded: settledSubscription?.creditsAwarded ?? false,
        hostingIntent,
        welcomePromoIneligibleDueToReusedFingerprint:
          settledSubscription?.welcomePromoEligibilityReason ===
          KiloPassWelcomePromoEligibilityReason.FingerprintPreviouslyClaimed,
      };
    }),

  activateCheckoutHosting: personalKiloPassProcedure
    .input(z.object({ sessionId: z.string().min(1) }))
    .output(ActivateCheckoutHostingOutputSchema)
    .mutation(async ({ ctx, input }) => {
      const startedAt = Date.now();
      logHostingActivationInfo('Kilo Pass hosting activation started', {
        user_id: ctx.user.id,
        checkout_session_id: input.sessionId,
      });
      const stripe = await getStripeClient();
      const checkoutSession = await stripe.checkout.sessions.retrieve(input.sessionId);
      const metadata = checkoutSession.metadata ?? {};
      if (
        checkoutSession.status !== 'complete' ||
        metadata.type !== 'kilo-pass' ||
        metadata.kiloUserId !== ctx.user.id
      ) {
        logHostingActivationWarning('Kilo Pass hosting activation failed', {
          user_id: ctx.user.id,
          checkout_session_id: input.sessionId,
          reason: 'invalid_checkout_ownership',
          duration_ms: Date.now() - startedAt,
        });
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'Checkout session does not belong to user.',
        });
      }

      const hostingPlan = metadata.kiloclawHostingPlan;
      if (hostingPlan !== 'standard' && hostingPlan !== 'commit') {
        logHostingActivationInfo('Kilo Pass hosting activation skipped', {
          user_id: ctx.user.id,
          checkout_session_id: input.sessionId,
          reason: 'no_hosting_intent',
          duration_ms: Date.now() - startedAt,
        });
        return { outcome: 'not_requested', hostingIntent: 'none' };
      }

      const stripeSubscription = checkoutSession.subscription;
      const stripeSubscriptionId =
        typeof stripeSubscription === 'string' ? stripeSubscription : stripeSubscription?.id;
      if (!stripeSubscriptionId) {
        logHostingActivationWarning('Kilo Pass hosting activation failed', {
          user_id: ctx.user.id,
          checkout_session_id: input.sessionId,
          reason: 'missing_kilo_pass_subscription',
          intended_plan: hostingPlan,
          duration_ms: Date.now() - startedAt,
        });
        return {
          outcome: 'action_required',
          hostingIntent: hostingPlan,
          reason: 'invalid_intent',
        };
      }
      const verifiedSubscription = await stripe.subscriptions.retrieve(stripeSubscriptionId);
      const checkoutConfirmedAt = new Date(verifiedSubscription.created * 1000).toISOString();
      if (hostingPlan === 'commit' && !isBeforeKiloClawCommitSalesCutoff(checkoutConfirmedAt)) {
        logHostingActivationWarning('Kilo Pass hosting activation failed', {
          user_id: ctx.user.id,
          checkout_session_id: input.sessionId,
          reason: 'expired_commit_intent',
          intended_plan: hostingPlan,
          duration_ms: Date.now() - startedAt,
        });
        return {
          outcome: 'action_required',
          hostingIntent: 'expired_commit',
          reason: 'expired_commit',
        };
      }

      const instanceId = metadata.kiloclawInstanceId;
      const priceVersion = metadata.kiloclawPriceVersion;
      if (!instanceId || !priceVersion) {
        logHostingActivationWarning('Kilo Pass hosting activation failed', {
          user_id: ctx.user.id,
          checkout_session_id: input.sessionId,
          reason: 'missing_hosting_metadata',
          intended_plan: hostingPlan,
          intended_price_version: priceVersion,
          duration_ms: Date.now() - startedAt,
        });
        return {
          outcome: 'action_required',
          hostingIntent: hostingPlan,
          reason: 'invalid_intent',
        };
      }
      if (!isKiloClawPriceVersion(priceVersion)) {
        logHostingActivationWarning('Kilo Pass hosting activation failed', {
          user_id: ctx.user.id,
          checkout_session_id: input.sessionId,
          instance_id: instanceId,
          reason: 'invalid_price_version',
          intended_price_version: priceVersion,
          duration_ms: Date.now() - startedAt,
        });
        return {
          outcome: 'action_required',
          hostingIntent: hostingPlan,
          reason: 'invalid_intent',
        };
      }
      const [instance] = await db
        .select({
          id: kiloclaw_instances.id,
          destroyedAt: kiloclaw_instances.destroyed_at,
        })
        .from(kiloclaw_instances)
        .where(
          and(
            eq(kiloclaw_instances.id, instanceId),
            eq(kiloclaw_instances.user_id, ctx.user.id),
            isNull(kiloclaw_instances.organization_id)
          )
        )
        .limit(1);
      if (!instance) {
        logHostingActivationWarning('Kilo Pass hosting activation failed', {
          user_id: ctx.user.id,
          checkout_session_id: input.sessionId,
          instance_id: instanceId,
          reason: 'missing_personal_instance',
          intended_price_version: priceVersion,
          duration_ms: Date.now() - startedAt,
        });
        return {
          outcome: 'action_required',
          hostingIntent: hostingPlan,
          reason: 'missing_instance',
        };
      }
      if (instance.destroyedAt) {
        logHostingActivationWarning('Kilo Pass hosting activation failed', {
          user_id: ctx.user.id,
          checkout_session_id: input.sessionId,
          instance_id: instance.id,
          reason: 'destroyed_billing_anchor',
          intended_price_version: priceVersion,
          duration_ms: Date.now() - startedAt,
        });
        return {
          outcome: 'action_required',
          hostingIntent: hostingPlan,
          reason: 'destroyed_instance',
        };
      }
      const [existingSubscription] = await db
        .select({
          status: kiloclaw_subscriptions.status,
          plan: kiloclaw_subscriptions.plan,
          paymentSource: kiloclaw_subscriptions.payment_source,
          stripeSubscriptionId: kiloclaw_subscriptions.stripe_subscription_id,
          priceVersion: kiloclaw_subscriptions.kiloclaw_price_version,
        })
        .from(kiloclaw_subscriptions)
        .where(
          and(
            eq(kiloclaw_subscriptions.instance_id, instance.id),
            eq(kiloclaw_subscriptions.user_id, ctx.user.id)
          )
        )
        .limit(1);
      if (!existingSubscription) {
        logHostingActivationWarning('Kilo Pass hosting activation failed', {
          user_id: ctx.user.id,
          checkout_session_id: input.sessionId,
          instance_id: instance.id,
          reason: 'signup_unavailable',
          intended_price_version: priceVersion,
          duration_ms: Date.now() - startedAt,
        });
        return {
          outcome: 'action_required',
          hostingIntent: hostingPlan,
          reason: 'signup_unavailable',
        };
      }
      const settledSubscription = await getSettledKiloPassCheckoutSubscription({
        userId: ctx.user.id,
        stripeSubscriptionId,
      });
      if (!settledSubscription?.creditsAwarded) {
        logHostingActivationWarning('Kilo Pass hosting activation failed', {
          user_id: ctx.user.id,
          checkout_session_id: input.sessionId,
          instance_id: instance.id,
          reason: 'credits_not_settled',
          intended_price_version: priceVersion,
          duration_ms: Date.now() - startedAt,
        });
        return {
          outcome: 'retryable_failure',
          hostingIntent: hostingPlan,
          reason: 'credits_not_settled',
        };
      }

      const alreadyActivated =
        existingSubscription?.status === 'active' &&
        existingSubscription.plan === hostingPlan &&
        existingSubscription.paymentSource === 'credits' &&
        existingSubscription.stripeSubscriptionId === null &&
        existingSubscription.priceVersion === priceVersion;
      if (alreadyActivated) {
        logHostingActivationInfo('Kilo Pass hosting activation replayed', {
          user_id: ctx.user.id,
          checkout_session_id: input.sessionId,
          instance_id: instance.id,
          outcome: 'idempotent_noop',
          intended_price_version: priceVersion,
          duration_ms: Date.now() - startedAt,
        });
        return { outcome: 'activated', hostingIntent: hostingPlan };
      }

      if (!isKiloClawPaidHostingAvailable()) {
        logHostingActivationWarning('Kilo Pass hosting activation blocked at end of life', {
          user_id: ctx.user.id,
          checkout_session_id: input.sessionId,
          instance_id: instance.id,
          reason: 'hosting_ended',
          duration_ms: Date.now() - startedAt,
        });
        return { outcome: 'action_required', hostingIntent: hostingPlan, reason: 'hosting_ended' };
      }

      const expectedPriceVersion = resolveKiloClawEnrollmentPriceVersion(
        existingSubscription
          ? {
              status: existingSubscription.status,
              kiloclawPriceVersion: existingSubscription.priceVersion,
            }
          : null
      );
      const requiresReprovision =
        existingSubscription?.status === 'canceled' &&
        existingSubscription.priceVersion !== expectedPriceVersion;
      if (requiresReprovision) {
        logHostingActivationWarning('Kilo Pass hosting activation failed', {
          user_id: ctx.user.id,
          checkout_session_id: input.sessionId,
          instance_id: instance.id,
          reason: 'canceled_legacy_requires_reprovision',
          persisted_price_version: existingSubscription.priceVersion,
          intended_price_version: expectedPriceVersion,
          duration_ms: Date.now() - startedAt,
        });
        return {
          outcome: 'action_required',
          hostingIntent: hostingPlan,
          reason: 'requires_reprovision',
        };
      }

      if (priceVersion !== expectedPriceVersion) {
        logHostingActivationWarning('Kilo Pass hosting activation failed', {
          user_id: ctx.user.id,
          checkout_session_id: input.sessionId,
          instance_id: instance.id,
          reason: 'stale_price_version',
          intended_price_version: priceVersion,
          expected_price_version: expectedPriceVersion,
          duration_ms: Date.now() - startedAt,
        });
        return {
          outcome: 'action_required',
          hostingIntent: hostingPlan,
          reason: 'stale_intent',
        };
      }

      const [priorPaidSubscription] = await db
        .select({ id: kiloclaw_subscriptions.id })
        .from(kiloclaw_subscriptions)
        .where(
          and(
            eq(kiloclaw_subscriptions.user_id, ctx.user.id),
            eq(kiloclaw_subscriptions.status, 'canceled'),
            ne(kiloclaw_subscriptions.plan, 'trial')
          )
        )
        .limit(1);

      try {
        await enrollWithCredits({
          userId: ctx.user.id,
          instanceId: instance.id,
          plan: hostingPlan,
          hadPaidSubscription: Boolean(priorPaidSubscription),
          expectedPriceVersion,
          actor: { actorType: 'user', actorId: ctx.user.id },
          commitQualification:
            hostingPlan === 'commit'
              ? {
                  source: 'checkout_confirmed_before_cutoff',
                  qualifiedAt: checkoutConfirmedAt,
                }
              : undefined,
        });
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        const enrollmentDisposition =
          error instanceof CreditEnrollmentError
            ? CREDIT_ENROLLMENT_DISPOSITIONS[error.reason]
            : null;
        const concurrentReplaySucceeded =
          enrollmentDisposition?.idempotentConflict === true &&
          (await isExpectedCreditHostingActive({
            userId: ctx.user.id,
            instanceId: instance.id,
            plan: hostingPlan,
            priceVersion: expectedPriceVersion,
          }));
        if (concurrentReplaySucceeded) {
          logHostingActivationInfo('Kilo Pass hosting activation replayed', {
            user_id: ctx.user.id,
            checkout_session_id: input.sessionId,
            instance_id: instance.id,
            outcome: 'concurrent_idempotent_noop',
            intended_price_version: priceVersion,
            duration_ms: Date.now() - startedAt,
          });
          return { outcome: 'activated', hostingIntent: hostingPlan };
        }

        const actionRequiredReason = enrollmentDisposition?.actionRequiredReason ?? null;
        logHostingActivationWarning('Kilo Pass hosting activation failed', {
          user_id: ctx.user.id,
          checkout_session_id: input.sessionId,
          instance_id: instance.id,
          reason: actionRequiredReason ?? 'credit_enrollment_failed',
          intended_price_version: priceVersion,
          expected_price_version: expectedPriceVersion,
          duration_ms: Date.now() - startedAt,
          error: errorMessage,
        });
        return actionRequiredReason
          ? {
              outcome: 'action_required',
              hostingIntent: hostingPlan,
              reason: actionRequiredReason,
            }
          : {
              outcome: 'retryable_failure',
              hostingIntent: hostingPlan,
              reason: 'enrollment_failed',
            };
      }
      logHostingActivationInfo('Kilo Pass hosting activation succeeded', {
        user_id: ctx.user.id,
        checkout_session_id: input.sessionId,
        instance_id: instance.id,
        intended_price_version: priceVersion,
        duration_ms: Date.now() - startedAt,
      });
      return { outcome: 'activated', hostingIntent: hostingPlan };
    }),

  getCustomerPortalUrl: personalKiloPassProcedure
    .input(
      z.object({
        returnUrl: z.url().optional(),
      })
    )
    .output(z.object({ url: z.url() }))
    .mutation(async ({ input, ctx }) => {
      const stripeCustomerId = ctx.user.stripe_customer_id;
      if (!stripeCustomerId) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'Missing Stripe customer for user.',
        });
      }

      const subscription = await getKiloPassStateForUser(db, ctx.user.id);
      if (subscription) {
        assertStripeManagedSubscription(subscription);
      }

      const session = await (
        await getStripeClient()
      ).billingPortal.sessions.create({
        customer: stripeCustomerId,
        return_url: input.returnUrl ?? `${APP_URL}/profile`,
      });

      return { url: session.url };
    }),

  cancelSubscription: personalKiloPassProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.billingWrite })
    .output(CancelSubscriptionOutputSchema)
    .mutation(async ({ ctx }) => {
      const stripeCustomerId = ctx.user.stripe_customer_id;
      if (!stripeCustomerId) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'Missing Stripe customer for user.',
        });
      }

      const subscription = await getKiloPassStateForUser(db, ctx.user.id);
      if (!subscription) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'No Kilo Pass subscription found.',
        });
      }
      assertStripeManagedSubscription(subscription);

      if (!canCancelKiloPassSubscription(subscription)) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'Kilo Pass subscription is not currently active.',
        });
      }

      const stripe = await getStripeClient();
      const scheduledChange = await db.query.kilo_pass_scheduled_changes.findFirst({
        columns: {
          stripe_schedule_id: true,
        },
        where: and(
          eq(kilo_pass_scheduled_changes.stripe_subscription_id, subscription.stripeSubscriptionId),
          isNull(kilo_pass_scheduled_changes.deleted_at)
        ),
      });

      if (scheduledChange) {
        await releaseScheduledChangeForSubscription({
          dbOrTx: db,
          stripe,
          stripeSubscriptionId: subscription.stripeSubscriptionId,
          stripeScheduleIdIfMissingRow: scheduledChange.stripe_schedule_id,
          kiloUserIdIfMissingRow: ctx.user.id,
          reason: 'cancel_subscription',
        });
      }

      await abandonCollectibleInvoicesForStripeSubscription({
        stripe,
        stripeSubscriptionId: subscription.stripeSubscriptionId,
      });

      const updateParams: Stripe.SubscriptionUpdateParams = {
        cancel_at_period_end: true,
      };
      if (subscription.status === 'paused') {
        updateParams.pause_collection = '';
      }
      await stripe.subscriptions.update(subscription.stripeSubscriptionId, updateParams);

      const updated = await db.transaction(async tx => {
        const rows = await tx
          .update(kilo_pass_subscriptions)
          .set(
            subscription.status === 'paused'
              ? {
                  cancel_at_period_end: true,
                  status: sql`CASE WHEN ${kilo_pass_subscriptions.status} = 'paused' THEN 'active' ELSE ${kilo_pass_subscriptions.status} END`,
                }
              : { cancel_at_period_end: true }
          )
          .where(
            eq(kilo_pass_subscriptions.stripe_subscription_id, subscription.stripeSubscriptionId)
          )
          .returning({ id: kilo_pass_subscriptions.id });

        if (rows.length === 0) {
          throw new TRPCError({
            code: 'INTERNAL_SERVER_ERROR',
            message: 'Failed to update Kilo Pass subscription status.',
          });
        }

        if (subscription.status === 'paused') {
          await closePauseEvent(tx, {
            kiloPassSubscriptionId: subscription.subscriptionId,
            resumedAt: new Date().toISOString(),
          });
        }

        return rows;
      });

      if (updated.length === 0) {
        throw new TRPCError({
          code: 'INTERNAL_SERVER_ERROR',
          message: 'Failed to update Kilo Pass subscription status.',
        });
      }

      return { success: true };
    }),

  resumeCancelledSubscription: personalKiloPassProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.billingWrite })
    .output(CancelSubscriptionOutputSchema)
    .mutation(async ({ ctx }) => {
      const stripeCustomerId = ctx.user.stripe_customer_id;
      if (!stripeCustomerId) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'Missing Stripe customer for user.',
        });
      }

      const subscription = await getKiloPassStateForUser(db, ctx.user.id);
      if (!subscription) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'No Kilo Pass subscription found.',
        });
      }
      assertStripeManagedSubscription(subscription);

      if (!subscription.cancelAtPeriodEnd) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'Kilo Pass subscription is not pending cancellation.',
        });
      }

      if (isKiloPassSubscriptionEndedStatus(subscription.status)) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'Kilo Pass subscription has already ended.',
        });
      }

      await (
        await getStripeClient()
      ).subscriptions.update(subscription.stripeSubscriptionId, {
        cancel_at_period_end: false,
      });

      const updated = await db
        .update(kilo_pass_subscriptions)
        .set({ cancel_at_period_end: false, ended_at: null })
        .where(
          eq(kilo_pass_subscriptions.stripe_subscription_id, subscription.stripeSubscriptionId)
        )
        .returning({ id: kilo_pass_subscriptions.id });

      if (updated.length === 0) {
        throw new TRPCError({
          code: 'INTERNAL_SERVER_ERROR',
          message: 'Failed to update Kilo Pass subscription status.',
        });
      }

      return { success: true };
    }),

  resumePausedSubscription: personalKiloPassProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.billingWrite })
    .output(CancelSubscriptionOutputSchema)
    .mutation(async ({ ctx }) => {
      const stripeCustomerId = ctx.user.stripe_customer_id;
      if (!stripeCustomerId) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'Missing Stripe customer for user.',
        });
      }

      const subscription = await getKiloPassStateForUser(db, ctx.user.id);
      if (!subscription) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'No Kilo Pass subscription found.',
        });
      }
      assertStripeManagedSubscription(subscription);

      if (!canResumePausedKiloPassSubscription(subscription)) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'Subscription is not paused.',
        });
      }

      // Clear pause_collection on Stripe to resume immediately
      await (
        await getStripeClient()
      ).subscriptions.update(subscription.stripeSubscriptionId, {
        pause_collection: '',
      });

      // Close the open pause event so the UI reflects the change immediately.
      // The state query derives paused status from open pause events, so closing
      // it is sufficient — no need to update the DB status column directly.
      await closePauseEvent(db, {
        kiloPassSubscriptionId: subscription.subscriptionId,
        resumedAt: new Date().toISOString(),
      });

      return { success: true };
    }),

  getScheduledChange: personalKiloPassProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.billingRead })
    .output(GetScheduledChangeOutputSchema)
    .query(async ({ ctx }) => {
      const subscription = await resolveKiloPassStateForQuery(ctx);
      if (!subscription) {
        return { scheduledChange: null };
      }
      if (subscription.paymentProvider !== KiloPassPaymentProvider.Stripe) {
        return { scheduledChange: null };
      }
      assertStripeManagedSubscription(subscription);

      return {
        scheduledChange: await resolveKiloPassScheduledChangeForStripeSubscription({
          stripeSubscriptionId: subscription.stripeSubscriptionId,
        }),
      };
    }),

  scheduleChange: personalKiloPassProcedure
    .input(ScheduleChangeInputSchema)
    .output(ScheduleChangeOutputSchema)
    .mutation(async ({ ctx, input }) => {
      const subscription = await getKiloPassStateForUser(db, ctx.user.id);
      if (!subscription) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'No Kilo Pass subscription found.',
        });
      }
      assertStripeManagedSubscription(subscription);

      const planChangeBlockedReason = getKiloPassPlanChangeBlockedReason(subscription);
      if (planChangeBlockedReason) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: planChangeBlockedReason,
        });
      }

      const fromTier = subscription.tier;
      const fromCadence = subscription.cadence;
      const toTier = input.targetTier;
      const toCadence = input.targetCadence;

      if (fromTier === toTier && fromCadence === toCadence) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'Target tier/cadence matches current subscription.',
        });
      }

      const fromPrice = KILO_PASS_TIER_CONFIG[fromTier].monthlyPriceUsd;
      const toPrice = KILO_PASS_TIER_CONFIG[toTier].monthlyPriceUsd;
      const isDowntier = toPrice < fromPrice;
      const isUptier = toPrice > fromPrice;
      const isCadenceChange = fromCadence !== toCadence;
      const shouldUseBillingCycleEnd =
        isCadenceChange || isDowntier || (isUptier && fromCadence === KiloPassCadence.Monthly);

      let effectiveAtIso: string;
      let effectiveAtUnix: number;
      const stripe = await getStripeClient();

      if (shouldUseBillingCycleEnd) {
        const stripeSubscription = await stripe.subscriptions.retrieve(
          subscription.stripeSubscriptionId
        );
        const periodEndSeconds = getStripePeriodEndSeconds(stripeSubscription);
        if (typeof periodEndSeconds !== 'number') {
          throw new KiloPassError(
            `Stripe subscription missing billing period end: subscription=${stripeSubscription.id} status=${stripeSubscription.status}`,
            {
              kilo_user_id: ctx.user.id,
              stripe_subscription_id: stripeSubscription.id,
            }
          );
        }

        effectiveAtIso = secondsToIso(periodEndSeconds);
        effectiveAtUnix = periodEndSeconds;
      } else {
        const nextYearlyIssueAt = subscription.nextYearlyIssueAt ?? null;
        if (!nextYearlyIssueAt) {
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message:
              'Kilo Pass yearly subscription is missing next_yearly_issue_at; cannot schedule change.',
          });
        }

        let parsed = dayjs(nextYearlyIssueAt).utc();
        if (!parsed.isValid()) {
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message: `Invalid next_yearly_issue_at timestamp: ${nextYearlyIssueAt}`,
          });
        }

        // If the yearly cron deferred an already-effective unpaid change, `next_yearly_issue_at`
        // can sit at or before `now`. Advance by whole months to the next future refill boundary
        // so the replacement Stripe schedule phase always starts in the future.
        const nowUtcMs = dayjs().utc().valueOf();
        while (parsed.valueOf() <= nowUtcMs) {
          parsed = parsed.add(1, 'month');
        }

        effectiveAtIso = parsed.toISOString();
        effectiveAtUnix = parsed.unix();
      }

      const existingScheduledChange = await db.query.kilo_pass_scheduled_changes.findFirst({
        columns: { id: true, effective_at: true },
        where: and(
          eq(kilo_pass_scheduled_changes.stripe_subscription_id, subscription.stripeSubscriptionId),
          isNull(kilo_pass_scheduled_changes.deleted_at)
        ),
      });
      if (existingScheduledChange) {
        await guardAndAbandonEffectiveScheduledChangeInvoices({
          stripe,
          subscriptionId: subscription.subscriptionId,
          stripeSubscriptionId: subscription.stripeSubscriptionId,
          scheduledChange: existingScheduledChange,
          alreadyPaidMessage:
            'Scheduled change has already been paid and cannot be replaced until processed.',
        });
      }

      // If there is already an active (non-deleted) schedule for this subscription, release it first.
      // Soft-delete our DB row first; if Stripe release fails we revert.
      await releaseScheduledChangeForSubscription({
        dbOrTx: db,
        stripe,
        stripeSubscriptionId: subscription.stripeSubscriptionId,
        kiloUserIdIfMissingRow: ctx.user.id,
        reason: 'schedule_change_replace',
      });

      // Stripe schedule creation (two-phase schedule; switch price at effectiveAt).
      const currentPriceId = getStripePriceIdForKiloPass({
        tier: fromTier,
        cadence: fromCadence,
      });
      const targetPriceId = getStripePriceIdForKiloPass({
        tier: toTier,
        cadence: toCadence,
      });

      const scheduledChangeId = crypto.randomUUID();
      const metadata = {
        type: 'kilo-pass',
        kiloUserId: ctx.user.id,
        tier: toTier,
        cadence: toCadence,
        kiloPassScheduledChangeId: scheduledChangeId,
      };

      let stripeScheduleId: string | null = null;
      try {
        const schedule = await stripe.subscriptionSchedules.create({
          from_subscription: subscription.stripeSubscriptionId,
        });

        stripeScheduleId = schedule.id;
        const firstPhase = schedule.phases[0];
        const currentPhaseStartDate = firstPhase?.start_date ?? schedule.current_phase?.start_date;
        if (typeof currentPhaseStartDate !== 'number') {
          throw new Error(
            `Stripe subscription schedule missing phases[0].start_date (schedule=${schedule.id})`
          );
        }
        const preservedPhaseSettings = preservedSchedulePhaseSettings(firstPhase);

        const newPhase: Stripe.SubscriptionScheduleUpdateParams.Phase = {
          items: [{ price: targetPriceId, quantity: 1 }],
          start_date: effectiveAtUnix,
          metadata,
          proration_behavior: 'none',
          ...preservedPhaseSettings,
        };

        // Cadence changes need a billing cycle reset so Stripe generates an invoice
        // for the new cadence at the transition point. Yearly tier upgrades start a
        // fresh billing cycle too — remaining credits at the old tier are issued via
        // maybeIssueYearlyRemainingCredits when the new invoice is paid.
        if (isCadenceChange || (isUptier && fromCadence === KiloPassCadence.Yearly)) {
          newPhase.billing_cycle_anchor = 'phase_start';
        }

        const updatedSchedule = await stripe.subscriptionSchedules.update(schedule.id, {
          metadata: { origin: 'kilo-pass-switch' },
          // We want the subscription to continue normally after the final phase starts.
          // Without this, Stripe may require the last phase to specify `duration`/`end_date`.
          end_behavior: 'release',
          phases: [
            {
              items: [{ price: currentPriceId, quantity: 1 }],
              start_date: currentPhaseStartDate,
              end_date: effectiveAtUnix,
              ...preservedPhaseSettings,
            },
            newPhase,
          ],
        });

        const insertValues = {
          id: scheduledChangeId,
          kilo_user_id: ctx.user.id,
          stripe_subscription_id: subscription.stripeSubscriptionId,
          from_tier: fromTier,
          from_cadence: fromCadence,
          to_tier: toTier,
          to_cadence: toCadence,
          stripe_schedule_id: schedule.id,
          effective_at: effectiveAtIso,
          status: updatedSchedule.status as KiloPassScheduledChangeStatus,
          deleted_at: null,
        };

        await db.insert(kilo_pass_scheduled_changes).values(insertValues);

        await appendKiloPassAuditLog(db, {
          action: KiloPassAuditLogAction.StripeWebhookReceived,
          result: KiloPassAuditLogResult.Success,
          kiloUserId: ctx.user.id,
          stripeSubscriptionId: subscription.stripeSubscriptionId,
          payload: {
            scope: 'kilo_pass_scheduled_change',
            type: 'subscription_schedule.created',
            scheduledChangeId,
            scheduleId: schedule.id,
            scheduleStatus: updatedSchedule.status,
            fromTier,
            fromCadence,
            toTier,
            toCadence,
            effectiveAt: effectiveAtIso,
          },
        });

        return { scheduledChangeId, effectiveAt: effectiveAtIso };
      } catch (error) {
        // Best-effort cleanup: if we created a schedule but failed after that, release it.
        if (stripeScheduleId) {
          await releaseScheduledChangeForSubscription({
            dbOrTx: db,
            stripe,
            stripeSubscriptionId: subscription.stripeSubscriptionId,
            stripeScheduleIdIfMissingRow: stripeScheduleId,
            kiloUserIdIfMissingRow: ctx.user.id,
            reason: 'schedule_change_creation_failed',
          });
        }

        // If we inserted a row (should be impossible due to ordering) we would want to mark it failed.
        // Keep error visibility by rethrowing.
        throw error;
      }
    }),

  cancelScheduledChange: personalKiloPassProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.billingWrite })
    .output(CancelScheduledChangeOutputSchema)
    .mutation(async ({ ctx }) => {
      const subscription = await getKiloPassStateForUser(db, ctx.user.id);
      if (!subscription) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'No Kilo Pass subscription found.',
        });
      }
      assertStripeManagedSubscription(subscription);

      const scheduledChange = await db.query.kilo_pass_scheduled_changes.findFirst({
        columns: { id: true, stripe_schedule_id: true, effective_at: true },
        where: and(
          eq(kilo_pass_scheduled_changes.stripe_subscription_id, subscription.stripeSubscriptionId),
          isNull(kilo_pass_scheduled_changes.deleted_at)
        ),
      });

      if (!scheduledChange) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'No pending scheduled change found.',
        });
      }

      const stripe = await getStripeClient();
      await guardAndAbandonEffectiveScheduledChangeInvoices({
        stripe,
        subscriptionId: subscription.subscriptionId,
        stripeSubscriptionId: subscription.stripeSubscriptionId,
        scheduledChange,
        alreadyPaidMessage: 'Scheduled change has already been paid and cannot be canceled.',
      });

      const scheduleId = scheduledChange.stripe_schedule_id;
      await releaseScheduledChangeForSubscription({
        dbOrTx: db,
        stripe,
        stripeSubscriptionId: subscription.stripeSubscriptionId,
        stripeScheduleIdIfMissingRow: scheduleId,
        kiloUserIdIfMissingRow: ctx.user.id,
        reason: 'cancel_scheduled_change',
      });

      return { success: true };
    }),

  getBillingHistory: personalKiloPassProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.billingRead })
    .input(CursorInputSchema)
    .output(billingHistoryResponseSchema)
    .query(async ({ ctx, input }) => {
      const subscription = await resolveKiloPassStateForQuery(ctx);
      if (!subscription) {
        return { entries: [], hasMore: false, cursor: null };
      }
      assertStripeManagedSubscription(subscription);

      const limit = input.limit ?? 10;
      const invoices = await (
        await getStripeClient()
      ).invoices.list({
        subscription: subscription.stripeSubscriptionId,
        limit: limit + 1,
        starting_after: input.cursor ?? undefined,
      });

      const hasMore = invoices.data.length > limit;
      const page = hasMore ? invoices.data.slice(0, limit) : invoices.data;
      const entries = page.map(invoice => ({
        ...mapStripeInvoiceToBillingHistoryEntry(invoice),
        line: mapKiloPassInvoiceLine(invoice),
      }));
      const lastInvoice = page[page.length - 1];
      const cursor = hasMore && lastInvoice ? lastInvoice.id : null;

      return { entries, hasMore, cursor };
    }),

  getCreditHistory: personalKiloPassProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.billingRead })
    .input(CursorInputSchema)
    .output(KiloPassCreditHistoryResponseSchema)
    .query(async ({ ctx, input }) => {
      const subscription = await resolveKiloPassStateForQuery(ctx);
      if (!subscription) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'No Kilo Pass subscription found.',
        });
      }

      const limit = input.limit ?? 25;
      const cursor = parseCreditHistoryCursor(input.cursor);
      const pageParams = {
        kiloUserId: ctx.user.id,
        subscriptionId: subscription.subscriptionId,
        paymentProvider: subscription.paymentProvider,
        limit,
      };
      let page = await getKiloPassCreditHistoryPage({ ...pageParams, cursor });
      // A well-formed but stale cursor (for example from a reset history) starts over
      // from the first page instead of returning an empty list.
      if (cursor && page.rows.length === 0) {
        page = await getKiloPassCreditHistoryPage({ ...pageParams, cursor: null });
      }
      const { rows, hasMore } = page;
      const entries = rows.map(row => ({
        id: row.id,
        date: dayjs(row.created_at).utc().toISOString(),
        amountUsd: row.amount_is_microdollars
          ? roundToCents(fromMicrodollars(Number(row.amount_value)))
          : Number(row.amount_value),
        kind: row.kind,
        description: row.description ?? `${row.kind} credits`,
        expiryDate: row.expiry_date,
      }));
      const lastRow = rows.at(-1);

      return {
        entries,
        hasMore,
        cursor: hasMore && lastRow ? `${lastRow.created_at}|${lastRow.id}` : null,
      };
    }),

  createCheckoutSession: personalKiloPassProcedure
    .input(CreateCheckoutSessionInputSchema)
    .output(CreateCheckoutSessionOutputSchema)
    .mutation(async ({ input, ctx }) => {
      if (input.platform === 'ios' || input.platform === 'android') {
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'commerce_not_available',
        });
      }

      const { tier, cadence } = input;

      const stripeCustomerId = ctx.user.stripe_customer_id;
      if (!stripeCustomerId) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'Missing Stripe customer for user.',
        });
      }

      const priceId = getStripePriceIdForKiloPass({ tier, cadence });
      const attribution = await getAffiliateAttribution(ctx.user.id, 'impact');
      const paidCreditTerms = getPaidCreditTerms('pass');
      const sessionMetadata = buildKiloPassCheckoutMetadata({
        kiloUserId: ctx.user.id,
        tier,
        cadence,
        affiliateTrackingId: attribution?.tracking_id ?? '',
        paidCreditPolicy: paidCreditTerms,
      });

      await assertChargeAllowed({
        userId: ctx.user.id,
        flow: 'kilo_pass',
        ip: ctx.ip,
        ja4: ja4FromHeaders(ctx.headersList),
      });

      return createOrReuseKiloPassCheckoutSession({
        userId: ctx.user.id,
        stripeCustomerId,
        metadata: sessionMetadata,
        createSession: () =>
          createPersonalKiloPassCheckoutSession({
            kiloUserId: ctx.user.id,
            stripeCustomerId,
            tier,
            cadence,
            affiliateTrackingId: attribution?.tracking_id ?? '',
            priceId,
            paidCreditTerms,
          }),
        // Enqueue inside the checkout transaction for the charged session, created or reused. The
        // stable id derived from the session id makes a retry or reuse idempotent.
        onSession: (tx, session) =>
          enqueueChargeAttempted(tx, {
            eventId: `kilo-pass-checkout:${session.id}`,
            flow: 'kilo_pass',
            userId: ctx.user.id,
            amountCents: session.amountCents ?? session.amount_total ?? 0,
            accountCreatedAt: ctx.user.created_at,
            accountUsedMicrodollars: ctx.user.microdollars_used,
            ip: ctx.ip,
            ipCountry: ipCountryFromHeaders(ctx.headersList),
            ja4: ja4FromHeaders(ctx.headersList),
          }),
      });
    }),

  getChurnkeyAuthHash: personalKiloPassProcedure
    .output(z.object({ hash: z.string(), customerId: z.string() }))
    .query(async ({ ctx }) => {
      const subscription = await getKiloPassStateForUser(db, ctx.user.id);
      if (subscription) {
        assertStripeManagedSubscription(subscription);
      }

      const stripeCustomerId = ctx.user.stripe_customer_id;
      if (!stripeCustomerId) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'Missing Stripe customer for user.',
        });
      }

      return {
        hash: await computeChurnkeyAuthHash(stripeCustomerId),
        customerId: stripeCustomerId,
      };
    }),
});
