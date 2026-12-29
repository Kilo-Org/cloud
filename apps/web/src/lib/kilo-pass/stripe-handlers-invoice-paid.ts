import 'server-only';

import {
  credit_transactions,
  kilo_pass_audit_log,
  kilo_pass_issuance_items,
  kilo_pass_issuances,
  kilo_pass_scheduled_changes,
  kilo_pass_subscriptions,
  kilocode_users,
} from '@kilocode/db/schema';

import type { DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { webAuthorityEnabled } from '@kilocode/web-shared/lib/uts-bff/web-authority-outbox';
import { requiresWebAuthorityHold } from '@kilocode/web-shared/lib/uts-bff/web-authority-hold';
import { and, asc, desc, eq, gt, gte, isNotNull, isNull, lt, or, sql } from 'drizzle-orm';

import { KILO_PASS_TIER_CONFIG } from '@kilocode/web-shared/lib/kilo-pass/constants';
import { blockUser } from '@/lib/user/block';
import { invalidateAccountDeduplicationCache } from '@/lib/admin/account-deduplication';
import { evictBotInferenceTokens } from '@/lib/bot/inference-token-cache';
import { invalidateOpenAiChatGptConnectorCache } from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/connector-cache';
import { scheduleDeviceSessionRealtimeClose } from '@/lib/auth/device-session-realtime';
import { KiloPassError } from '@/lib/kilo-pass/errors';
import {
  appendKiloPassAuditLog,
  applyPendingKiloPassReferralBonusForIssuance,
  createOrGetIssuanceHeader,
  getBaseUpgradeTopUpCentsForIssuance,
  issueBaseCreditsForIssuance,
} from '@kilocode/web-shared/lib/kilo-pass/issuance';
import { computeIssueMonth } from '@kilocode/web-shared/lib/kilo-pass/issue-month';
import {
  getStripeAdversePaymentForInvoice,
  type PersonalStripeKiloPassAdversePaymentEvent,
} from '@kilocode/web-shared/lib/kilo-pass/adverse-payment';
import { getStripeClient } from '@kilocode/web-shared/lib/stripe-client';
import { computeMonthlyKiloPassBonusDecision } from '@kilocode/web-shared/lib/kilo-pass/bonus-decision';
import { getMonthlyWelcomePromoAccountContext } from '@kilocode/web-shared/lib/kilo-pass/welcome-promo-context';
import { forceImmediateExpirationRecomputation } from '@kilocode/web-shared/lib/balanceCache';
import {
  getKiloPassMetadataFromStripeMetadata,
  getKiloPassPriceMetadataFromInvoice,
  getKiloPassSubscriptionMetadata,
} from '@kilocode/web-shared/lib/kilo-pass/stripe-handlers-metadata';
import { getKiloPassPriceMetadataForId } from '@kilocode/web-shared/lib/kilo-pass/stripe-price-ids.server';
import { classifyKiloPassInvoice } from '@/lib/kilo-pass/stripe-invoice-classifier.server';
import {
  getInvoiceIssueMonth,
  getSubscriptionLineItemPeriodStart,
  getInvoiceSubscription,
  resolveSettledInvoicePayment,
  getStripeEndedAtIso,
  type SettledInvoicePaymentResolution,
} from '@kilocode/web-shared/lib/kilo-pass/stripe-handlers-utils';
import type Stripe from 'stripe';
import { dayjs } from '@kilocode/web-shared/lib/kilo-pass/dayjs';
import {
  KiloPassAuditLogAction,
  KiloPassAuditLogResult,
  KiloPassCadence,
  KiloPassIssuanceItemKind,
  KiloPassIssuanceSource,
  KiloPassPaymentProvider,
  KiloPassWelcomePromoEligibilityReason,
} from '@kilocode/web-shared/lib/kilo-pass/enums';
import { isStripeSubscriptionEnded } from '@kilocode/web-shared/lib/kilo-pass/stripe-subscription-status';
import { closePauseEvent } from '@kilocode/web-shared/lib/kilo-pass/pause-events';
import { captureException } from '@sentry/nextjs';
import {
  acquireDuplicateCardSubscriptionLock,
  attemptDuplicateCardProviderEnforcement,
  checkDuplicateCardFingerprintGate,
  claimPaymentFingerprint,
  loadDuplicateCardReplayAuthority,
  maybeSendDuplicateCardCanceledEmail,
  type DuplicateCardGateResult,
  type PaymentFingerprintClaimResult,
} from '@/lib/kilo-pass/card-fingerprint-gate';
import { processTopUp } from '@kilocode/web-shared/lib/credits';
import { getPaidCreditTerms } from '@kilocode/web-shared/lib/paidCreditPolicy.server';
import { randomUUID } from 'node:crypto';
import {
  hasPaidScheduledChangeInvoice,
  releaseScheduledChangeForSubscription,
} from '@/lib/kilo-pass/scheduled-change-release';
import { toMicrodollars } from '@kilocode/web-shared/lib/microdollars';
import {
  getEndedKiloPassStreakFields,
  resolveKiloPassStreakMonths,
  updateKiloPassThresholdAfterBaseCredits,
} from '@/lib/kilo-pass/subscription-accounting';
import {
  enqueueKiloPassAffiliateSaleForInvoice,
  getKiloPassAffiliateSaleReportingFields,
  type KiloPassAffiliateSaleContext,
} from '@/lib/kilo-pass/affiliate-sale';
import {
  markPersonalKiloPassReferralPaymentAdverse,
  processPersonalKiloPassStripePaidConversion,
} from '@/lib/impact/kilo-pass-referrals';
import { createServiceFeeStores } from '@kilocode/web-shared/lib/service-fees/drizzle-store';
import {
  settleKiloPassInvoiceServiceFee,
  type KiloPassServiceFeeSettlementResult,
} from '@/lib/service-fees/settlement';
import { isServiceFeeInvoiceLine } from '@kilocode/web-shared/lib/service-fees/stripe-lines';
import {
  runAfterResponse,
  trackKiloPassPurchaseCompleted,
  type KiloPassPurchaseKind,
} from '@/lib/kilo-pass/posthog-tracking';

type DuplicateCardEnforcement = {
  kiloUserId: string;
  stripeInvoiceId: string;
  stripeSubscriptionId: string;
  kiloPassSubscriptionId: string;
  gateResult: Extract<DuplicateCardGateResult, { blocked: true }>;
};

function getRefundAuditResult(
  status: Awaited<ReturnType<typeof attemptDuplicateCardProviderEnforcement>>['refund']['status']
): KiloPassAuditLogResult {
  switch (status) {
    case 'succeeded':
      return KiloPassAuditLogResult.Success;
    case 'failed':
      return KiloPassAuditLogResult.Failed;
    case 'skipped':
      return KiloPassAuditLogResult.SkippedIdempotent;
  }
}

async function enforceDuplicateCardBlock(params: {
  enforcement: DuplicateCardEnforcement;
  eventId: string;
  stripe: Stripe;
}): Promise<void> {
  const { enforcement, eventId, stripe } = params;
  const existingCancellationSuccess = await db.query.kilo_pass_audit_log.findFirst({
    columns: { id: true },
    where: and(
      eq(kilo_pass_audit_log.action, KiloPassAuditLogAction.DuplicateCardSubscriptionCanceled),
      eq(kilo_pass_audit_log.result, KiloPassAuditLogResult.Success),
      eq(kilo_pass_audit_log.stripe_invoice_id, enforcement.stripeInvoiceId),
      sql`${kilo_pass_audit_log.payload_json}->>'outcome' = 'subscription_cancellation'`
    ),
  });
  const existingRefundOutcome = await db.query.kilo_pass_audit_log.findFirst({
    columns: { id: true },
    where: and(
      eq(kilo_pass_audit_log.action, KiloPassAuditLogAction.DuplicateCardSubscriptionCanceled),
      eq(kilo_pass_audit_log.stripe_invoice_id, enforcement.stripeInvoiceId),
      sql`${kilo_pass_audit_log.payload_json}->>'outcome' = 'refund'`
    ),
  });
  if (existingCancellationSuccess && existingRefundOutcome) return;

  let enforcementResult: Awaited<ReturnType<typeof attemptDuplicateCardProviderEnforcement>>;
  try {
    enforcementResult = await attemptDuplicateCardProviderEnforcement({
      stripe,
      stripeInvoiceId: enforcement.stripeInvoiceId,
      stripeSubscriptionId: enforcement.stripeSubscriptionId,
      kiloUserId: enforcement.kiloUserId,
      gateResult: enforcement.gateResult,
      skipSubscriptionCancellation: existingCancellationSuccess !== undefined,
      skipRefund: existingRefundOutcome !== undefined,
    });
  } catch (error) {
    if (!existingCancellationSuccess) {
      await appendKiloPassAuditLog(db, {
        action: KiloPassAuditLogAction.DuplicateCardSubscriptionCanceled,
        result: KiloPassAuditLogResult.Failed,
        kiloUserId: enforcement.kiloUserId,
        kiloPassSubscriptionId: enforcement.kiloPassSubscriptionId,
        stripeEventId: eventId,
        stripeInvoiceId: enforcement.stripeInvoiceId,
        stripeSubscriptionId: enforcement.stripeSubscriptionId,
        payload: {
          outcome: 'subscription_cancellation',
          error: error instanceof Error ? error.message : String(error),
        },
      });
    }
    throw error;
  }

  if (!existingCancellationSuccess) {
    await appendKiloPassAuditLog(db, {
      action: KiloPassAuditLogAction.DuplicateCardSubscriptionCanceled,
      result: KiloPassAuditLogResult.Success,
      kiloUserId: enforcement.kiloUserId,
      kiloPassSubscriptionId: enforcement.kiloPassSubscriptionId,
      stripeEventId: eventId,
      stripeInvoiceId: enforcement.stripeInvoiceId,
      stripeSubscriptionId: enforcement.stripeSubscriptionId,
      payload: {
        outcome: 'subscription_cancellation',
        canceledStripeSubscriptionId: enforcementResult.cancellation.subscriptionId,
      },
    });
  }
  if (!existingRefundOutcome) {
    await appendKiloPassAuditLog(db, {
      action: KiloPassAuditLogAction.DuplicateCardSubscriptionCanceled,
      result: getRefundAuditResult(enforcementResult.refund.status),
      kiloUserId: enforcement.kiloUserId,
      kiloPassSubscriptionId: enforcement.kiloPassSubscriptionId,
      stripeEventId: eventId,
      stripeInvoiceId: enforcement.stripeInvoiceId,
      stripeSubscriptionId: enforcement.stripeSubscriptionId,
      payload: {
        outcome: 'refund',
        refundStatus: enforcementResult.refund.status,
        ...(enforcementResult.refund.status === 'succeeded'
          ? { stripeRefundId: enforcementResult.refund.refundId }
          : enforcementResult.refund.status === 'skipped'
            ? { reason: enforcementResult.refund.reason }
            : {
                error:
                  enforcementResult.refund.error instanceof Error
                    ? enforcementResult.refund.error.message
                    : String(enforcementResult.refund.error),
              }),
      },
    });
  }
}

async function getOrCreateInitialMonthlyWelcomePromoReason(params: {
  tx: DrizzleTransaction;
  subscriptionId: string;
  issuanceId: string;
  stripeInvoiceId: string;
  hasPositiveSettlement: boolean;
  positiveSettlementReason: KiloPassWelcomePromoEligibilityReason | null;
}): Promise<KiloPassWelcomePromoEligibilityReason | null> {
  const firstIssuance = await params.tx.query.kilo_pass_issuances.findFirst({
    columns: {
      id: true,
      initial_welcome_promo_eligibility_reason: true,
    },
    where: eq(kilo_pass_issuances.kilo_pass_subscription_id, params.subscriptionId),
    orderBy: asc(kilo_pass_issuances.issue_month),
  });
  if (!firstIssuance || firstIssuance.id !== params.issuanceId) return null;

  if (
    firstIssuance.initial_welcome_promo_eligibility_reason !== null &&
    firstIssuance.initial_welcome_promo_eligibility_reason !==
      KiloPassWelcomePromoEligibilityReason.SettlementUnresolved
  ) {
    return firstIssuance.initial_welcome_promo_eligibility_reason;
  }

  const reason = params.hasPositiveSettlement
    ? params.positiveSettlementReason
    : KiloPassWelcomePromoEligibilityReason.NoPositiveSettlement;
  if (reason === null) {
    throw new KiloPassError(
      'Positive monthly Kilo Pass settlement did not produce promo decision',
      {
        stripe_invoice_id: params.stripeInvoiceId,
      }
    );
  }

  await params.tx
    .update(kilo_pass_issuances)
    .set({ initial_welcome_promo_eligibility_reason: reason })
    .where(eq(kilo_pass_issuances.id, params.issuanceId));

  return reason;
}

async function maybeIssueYearlyRemainingCredits(params: {
  tx: DrizzleTransaction;
  stripe: Stripe;
  stripeEventId: string;
  stripeInvoiceId: string;
  stripeSubscriptionId: string;
  issueMonth: string;
  scheduledChangeId: string;
}): Promise<boolean> {
  const {
    tx,
    stripe,
    stripeEventId,
    stripeInvoiceId,
    stripeSubscriptionId,
    issueMonth,
    scheduledChangeId,
  } = params;

  // Match active scheduled changes AND changes released at/after their effective time
  // (e.g. cancelSubscription released the schedule while a draft/open/uncollectible
  // upgrade invoice still later settled). Pre-effective cancellations remain excluded.
  const row = await tx.query.kilo_pass_scheduled_changes.findFirst({
    where: and(
      eq(kilo_pass_scheduled_changes.id, scheduledChangeId),
      eq(kilo_pass_scheduled_changes.stripe_subscription_id, stripeSubscriptionId),
      or(
        isNull(kilo_pass_scheduled_changes.deleted_at),
        sql`${kilo_pass_scheduled_changes.deleted_at} >= ${kilo_pass_scheduled_changes.effective_at} - interval '5 minutes'`
      )
    ),
  });

  if (!row) {
    return false;
  }

  const effectiveAtUtc = dayjs(row.effective_at).utc();
  if (!effectiveAtUtc.isValid()) return false;

  // Stripe leaves phase metadata (including kiloPassScheduledChangeId) on the
  // subscription after release, so a renewal invoice a year later carries the same ID.
  // Restrict soft-deleted rows strictly to their own effective month so a later renewal
  // never double-grants remaining credits that the cron already issued.
  if (row.deleted_at !== null && issueMonth !== computeIssueMonth(effectiveAtUtc)) {
    return false;
  }

  const syntheticStripeInvoiceId = `kilo-pass-yearly-remaining:${row.id}`;
  const existingRemainingCredit = await tx.query.credit_transactions.findFirst({
    columns: { id: true },
    where: eq(credit_transactions.stripe_payment_id, syntheticStripeInvoiceId),
  });
  if (existingRemainingCredit) {
    return false;
  }

  const isYearly =
    row.from_cadence === KiloPassCadence.Yearly && row.to_cadence === KiloPassCadence.Yearly;
  if (!isYearly) return false;

  const subscription = await tx.query.kilo_pass_subscriptions.findFirst({
    columns: {
      id: true,
    },
    where: eq(kilo_pass_subscriptions.stripe_subscription_id, row.stripe_subscription_id),
  });

  const subscriptionId = subscription?.id ?? null;
  if (!subscriptionId) return false;

  // If an earlier scheduled change took effect and was released without payment after the
  // last paid invoice before this upgrade (e.g. Starter -> Pro canceled in draft window,
  // then upgraded to Expert), resolve the actual prior paid tier from that earliest
  // unpaid change so remaining prepaid credits are matched and credited accurately.
  const [priorPaidIssuance] = await tx
    .select({ issueMonth: kilo_pass_issuances.issue_month })
    .from(kilo_pass_issuances)
    .where(
      and(
        eq(kilo_pass_issuances.kilo_pass_subscription_id, subscriptionId),
        eq(kilo_pass_issuances.source, KiloPassIssuanceSource.StripeInvoice),
        lt(kilo_pass_issuances.issue_month, issueMonth)
      )
    )
    .orderBy(desc(kilo_pass_issuances.issue_month))
    .limit(1);
  const priorPaidIssueMonth = priorPaidIssuance?.issueMonth ?? null;

  const earlierEffectiveReleasedChanges = await tx
    .select({
      fromTier: kilo_pass_scheduled_changes.from_tier,
      effectiveAt: kilo_pass_scheduled_changes.effective_at,
    })
    .from(kilo_pass_scheduled_changes)
    .where(
      and(
        eq(kilo_pass_scheduled_changes.stripe_subscription_id, row.stripe_subscription_id),
        isNotNull(kilo_pass_scheduled_changes.deleted_at),
        lt(kilo_pass_scheduled_changes.effective_at, row.effective_at),
        sql`${kilo_pass_scheduled_changes.deleted_at} >= ${kilo_pass_scheduled_changes.effective_at} - interval '5 minutes'`
      )
    )
    .orderBy(asc(kilo_pass_scheduled_changes.effective_at));

  const earliestPriorUnpaidChange =
    earlierEffectiveReleasedChanges.find(change => {
      const changeMonth = computeIssueMonth(dayjs(change.effectiveAt).utc());
      return priorPaidIssueMonth === null || changeMonth > priorPaidIssueMonth;
    }) ?? null;

  const effectiveFromTier = earliestPriorUnpaidChange?.fromTier ?? row.from_tier;
  const fromPrice = KILO_PASS_TIER_CONFIG[effectiveFromTier].monthlyPriceUsd;
  const toPrice = KILO_PASS_TIER_CONFIG[row.to_tier].monthlyPriceUsd;

  if (toPrice < fromPrice) return false;

  // Determine the start of the current yearly billing cycle from the most recent
  // yearly invoice on this Stripe subscription. This is reliable across cadence
  // changes (where billing_cycle_anchor: 'phase_start' resets the cycle) and
  // subscription gaps, unlike computing from started_at.
  const recentInvoices = await stripe.invoices.list({
    subscription: row.stripe_subscription_id,
    limit: 12,
    status: 'paid',
  });

  // Invoice fees and prorations do not identify the paid yearly product service period.
  let yearlyBillingCycleStartSeconds: number | null = null;
  let previousYearlyInvoiceId: string | null = null;
  let yearlyPaidCreditTerms: 'legacy' | 'one_year' = 'legacy';
  for (const inv of recentInvoices.data) {
    // Skip the invoice that triggered this handler — we want the *previous*
    // yearly invoice that started the billing cycle, not the upgrade invoice.
    if (inv.id === stripeInvoiceId) continue;

    const lineItems = inv.lines?.has_more
      ? stripe.invoices.listLineItems(inv.id, { limit: 100 })
      : (inv.lines?.data ?? []);
    for await (const lineItem of lineItems) {
      const priceMetadata = getKiloPassPriceMetadataForId(lineItem.pricing?.price_details?.price);
      const subscriptionDetails = lineItem.parent?.subscription_item_details;
      if (
        isServiceFeeInvoiceLine(lineItem) ||
        priceMetadata?.cadence !== KiloPassCadence.Yearly ||
        priceMetadata.tier !== effectiveFromTier ||
        !subscriptionDetails ||
        subscriptionDetails.proration
      ) {
        continue;
      }

      const periodStart = lineItem.period?.start;
      const periodEnd = lineItem.period?.end;
      if (typeof periodStart !== 'number' || typeof periodEnd !== 'number') continue;
      if ((periodEnd - periodStart) / 86400 < 340) continue;

      if (effectiveAtUtc.unix() >= periodStart && effectiveAtUtc.unix() <= periodEnd) {
        yearlyBillingCycleStartSeconds = periodStart;
        previousYearlyInvoiceId = inv.id;
        const credit = await tx.query.credit_transactions.findFirst({
          where: eq(credit_transactions.stripe_payment_id, inv.id),
          columns: { paid_credit_policy: true },
        });
        yearlyPaidCreditTerms = credit?.paid_credit_policy === 'one_year' ? 'one_year' : 'legacy';
        break;
      }
    }
    if (yearlyBillingCycleStartSeconds !== null) break;
  }

  if (yearlyBillingCycleStartSeconds === null) {
    // Fallback: if no matching yearly invoice found, use the effective date
    // minus 12 months (conservative — may slightly overcount).
    yearlyBillingCycleStartSeconds = effectiveAtUtc.subtract(12, 'month').unix();
  }

  const cycleStartUtc = dayjs.unix(yearlyBillingCycleStartSeconds).utc();
  const cycleStartIso = cycleStartUtc.toISOString();
  const cycleEndMs = cycleStartUtc.add(12, 'month').valueOf();
  // `diff` does not count a month whose refill date is clamped to the month end (Jan 31 →
  // Feb 28), but that month's base credits were issued.
  const wholeMonths = Math.max(0, effectiveAtUtc.diff(cycleStartUtc, 'month'));
  const nextRefillAt = cycleStartUtc.add(wholeMonths + 1, 'month');
  const monthsElapsed =
    nextRefillAt.valueOf() <= effectiveAtUtc.valueOf() ? wholeMonths + 1 : wholeMonths;
  const remainingMonths = monthsElapsed >= 12 ? 0 : 12 - monthsElapsed;
  const monthlyPriceUsd = KILO_PASS_TIER_CONFIG[effectiveFromTier].monthlyPriceUsd;
  const remainingBaseUsd = remainingMonths * monthlyPriceUsd;

  if (remainingBaseUsd <= 0) return false;

  // Enforce per-subscription + billing-cycle idempotency so two released/paid changes
  // referencing the same prior yearly billing cycle cannot both cash out remaining credits.
  const priorCycleGrants = await tx
    .select({ payload: kilo_pass_audit_log.payload_json })
    .from(kilo_pass_audit_log)
    .where(
      and(
        eq(kilo_pass_audit_log.kilo_pass_subscription_id, subscriptionId),
        eq(kilo_pass_audit_log.action, KiloPassAuditLogAction.IssueYearlyRemainingCredits),
        eq(kilo_pass_audit_log.result, KiloPassAuditLogResult.Success)
      )
    );
  const alreadyIssuedForCycle = priorCycleGrants.some(entry => {
    const payload = entry.payload;
    if (
      previousYearlyInvoiceId !== null &&
      typeof payload.priorYearlyInvoiceId === 'string' &&
      payload.priorYearlyInvoiceId === previousYearlyInvoiceId
    ) {
      return true;
    }
    if (typeof payload.cycleStartAt === 'string') {
      return payload.cycleStartAt === cycleStartIso;
    }
    if (typeof payload.effectiveAt === 'string') {
      const priorEffective = dayjs(payload.effectiveAt).utc();
      if (priorEffective.isValid()) {
        const ms = priorEffective.valueOf();
        return ms > cycleStartUtc.valueOf() && ms < cycleEndMs;
      }
    }
    return false;
  });
  if (alreadyIssuedForCycle) {
    return false;
  }

  // The remaining months are paid for by the prior yearly invoice, so they are owed
  // unless that payment was reversed.
  if (
    previousYearlyInvoiceId !== null &&
    (await getStripeAdversePaymentForInvoice(tx, { invoiceId: previousYearlyInvoiceId })).reversed
  ) {
    await appendKiloPassAuditLog(tx, {
      action: KiloPassAuditLogAction.IssueYearlyRemainingCredits,
      result: KiloPassAuditLogResult.SkippedIdempotent,
      kiloUserId: row.kilo_user_id,
      kiloPassSubscriptionId: subscriptionId,
      stripeEventId,
      stripeSubscriptionId: row.stripe_subscription_id,
      stripeInvoiceId: syntheticStripeInvoiceId,
      payload: {
        kind: 'yearly_remaining_base',
        outcome: 'funding_payment_reversed',
        triggeringStripeInvoiceId: stripeInvoiceId,
        scheduledChangeId: row.id,
        priorYearlyInvoiceId: previousYearlyInvoiceId,
        remainingMonths,
      },
    });
    return false;
  }

  const amountCents = Math.round(remainingBaseUsd * 100);

  const user = (
    await tx.select().from(kilocode_users).where(eq(kilocode_users.id, row.kilo_user_id)).limit(1)
  )[0];
  if (!user) {
    throw new Error(
      `User not found for yearly remaining credits issuance: kilo_user_id=${row.kilo_user_id}`
    );
  }

  const attemptedCreditTransactionId = randomUUID();
  const topUpOk = await processTopUp(
    user,
    amountCents,
    {
      type: 'stripe',
      stripe_payment_id: syntheticStripeInvoiceId,
    },
    {
      dbOrTx: tx,
      creditTransactionId: attemptedCreditTransactionId,
      creditDescription: `Kilo Pass yearly remaining base credits (${effectiveFromTier}, remaining_months=${remainingMonths})`,
      skipPostTopUpFreeStuff: true,
      paidCredit: {
        source: 'pass',
        purchasedAt: cycleStartUtc.toDate(),
        issuedAt: effectiveAtUtc.toDate(),
        terms: yearlyPaidCreditTerms,
      },
    }
  );

  let existingCreditTransactionId: string | undefined;
  if (!topUpOk) {
    existingCreditTransactionId = (
      await tx
        .select({ id: credit_transactions.id })
        .from(credit_transactions)
        .where(eq(credit_transactions.stripe_payment_id, syntheticStripeInvoiceId))
        .limit(1)
    )[0]?.id;
  }

  await appendKiloPassAuditLog(tx, {
    action: KiloPassAuditLogAction.IssueYearlyRemainingCredits,
    result: topUpOk ? KiloPassAuditLogResult.Success : KiloPassAuditLogResult.SkippedIdempotent,
    kiloUserId: row.kilo_user_id,
    kiloPassSubscriptionId: subscriptionId,
    stripeEventId,
    stripeSubscriptionId: row.stripe_subscription_id,
    stripeInvoiceId: syntheticStripeInvoiceId,
    relatedCreditTransactionId: topUpOk
      ? attemptedCreditTransactionId
      : (existingCreditTransactionId ?? null),
    payload: {
      kind: 'yearly_remaining_base',
      triggeringStripeInvoiceId: stripeInvoiceId,
      scheduledChangeId: row.id,
      fromTier: effectiveFromTier,
      effectiveAt: row.effective_at,
      ...(previousYearlyInvoiceId ? { priorYearlyInvoiceId: previousYearlyInvoiceId } : {}),
      cycleStartAt: cycleStartIso,
      monthsElapsed,
      remainingMonths,
      remainingBaseUsd,
    },
  });

  return true;
}

/**
 * Whether this invoice already has a successful KiloPassInvoicePaidHandled audit row.
 *
 * HARD INVARIANT: MUST be called after the `kilo_pass_subscriptions` upsert (whose
 * row lock serializes same-subscription webhook concurrency) and before this run's
 * own Success-row append — moving it reopens a double-emit race.
 */
async function hasHandledKiloPassInvoicePaid(
  tx: DrizzleTransaction,
  stripeInvoiceId: string
): Promise<boolean> {
  const existing = await tx.query.kilo_pass_audit_log.findFirst({
    columns: { id: true },
    where: and(
      eq(kilo_pass_audit_log.action, KiloPassAuditLogAction.KiloPassInvoicePaidHandled),
      eq(kilo_pass_audit_log.result, KiloPassAuditLogResult.Success),
      eq(kilo_pass_audit_log.stripe_invoice_id, stripeInvoiceId)
    ),
  });
  return existing !== undefined;
}

function invoiceHasServiceFeeLine(invoice: Stripe.Invoice): boolean {
  return (invoice.lines?.data ?? []).some(line => isServiceFeeInvoiceLine(line));
}

function productOnlyKiloPassAnalyticsAmount(invoice: Stripe.Invoice): number {
  if (invoiceHasServiceFeeLine(invoice)) return 0;
  return invoice.amount_paid;
}

function productAmountFromServiceFeeSettlement(
  invoice: Stripe.Invoice,
  settlement: KiloPassServiceFeeSettlementResult
): number {
  if (settlement.status === 'settled' || settlement.assessment) {
    return settlement.settledProductMinor;
  }
  if (invoiceHasServiceFeeLine(invoice)) {
    return settlement.settledProductMinor;
  }
  return invoice.amount_paid;
}

function purchaseKindFromBillingReason(
  billingReason: Stripe.Invoice['billing_reason']
): KiloPassPurchaseKind {
  switch (billingReason) {
    case 'subscription_create':
      return 'initial';
    case 'subscription_cycle':
      return 'renewal';
    case 'subscription_update':
      return 'upgrade';
    default:
      return 'unknown';
  }
}

export async function handleKiloPassInvoicePaid(params: {
  eventId: string;
  invoice: Stripe.Invoice;
  stripe: Stripe;
}): Promise<void> {
  const { eventId, invoice, stripe } = params;

  const metadataFromInvoice = getKiloPassMetadataFromStripeMetadata(
    invoice.parent?.subscription_details?.metadata
  );

  // Only personal Kilo Pass invoices belong to this handler; organization invoices are routed
  // separately by classifyKiloPassInvoice.
  if (classifyKiloPassInvoice(invoice) !== 'personal') return;

  let settledProductMinor = productOnlyKiloPassAnalyticsAmount(invoice);
  let didMutateBalance = false;
  let kiloUserIdForCache: string | null = null;
  const affiliateSaleState: {
    context: KiloPassAffiliateSaleContext | null;
    shouldEnqueueAffiliateSale: boolean;
  } = {
    context: null,
    shouldEnqueueAffiliateSale: true,
  };
  const referralConversionState: {
    kiloPassSubscriptionId: string | null;
    userId: string | null;
    tier: KiloPassAffiliateSaleContext['tier'] | null;
    cadence: KiloPassAffiliateSaleContext['cadence'] | null;
    welcomePromoEligibilityReason: KiloPassWelcomePromoEligibilityReason | null;
    adverseEvent: PersonalStripeKiloPassAdversePaymentEvent | null;
  } = {
    kiloPassSubscriptionId: null,
    userId: null,
    tier: null,
    cadence: null,
    welcomePromoEligibilityReason: null,
    adverseEvent: null,
  };

  // Track context for failure audit logging
  let kiloUserIdForAudit: string | null = null;
  let stripeSubscriptionIdForAudit: string | null = null;
  let shouldTrackPurchase = false;

  let duplicateCardEnforcement: DuplicateCardEnforcement | null = null;
  let deferredHeldDuplicateCardBlock = false;
  const needsAuthorityFence = webAuthorityEnabled();

  try {
    duplicateCardEnforcement = await db.transaction(async tx => {
      // Acquire the per-subscription advisory lock BEFORE retrieving the live Stripe
      // subscription snapshot so a concurrent subscription reconciliation cannot commit
      // newer state (such as `canceled`) between the Stripe read and this upsert.
      const invoiceSubscriptionRef = invoice.parent?.subscription_details?.subscription;
      const preLockSubscriptionId =
        typeof invoiceSubscriptionRef === 'string'
          ? invoiceSubscriptionRef
          : (invoiceSubscriptionRef?.id ?? null);
      if (preLockSubscriptionId) {
        const preLockKey = `kilo-pass:subscription:${preLockSubscriptionId}`;
        await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${preLockKey}, 0))`);
      }

      const subscription = await getInvoiceSubscription({ invoice, stripe });
      if (!subscription) {
        throw new KiloPassError('Kilo Pass invoice has no subscription reference', {
          stripe_event_id: eventId,
          stripe_invoice_id: invoice.id,
        });
      }

      if (subscription.id !== preLockSubscriptionId) {
        const resolvedLockKey = `kilo-pass:subscription:${subscription.id}`;
        await tx.execute(
          sql`SELECT pg_advisory_xact_lock(hashtextextended(${resolvedLockKey}, 0))`
        );
      }

      const metadata = metadataFromInvoice ?? getKiloPassSubscriptionMetadata(subscription);
      if (!metadata) {
        throw new KiloPassError('Kilo Pass invoice has no metadata', {
          stripe_event_id: eventId,
          stripe_invoice_id: invoice.id,
          stripe_subscription_id: subscription.id,
        });
      }

      const priceMetadata = getKiloPassPriceMetadataFromInvoice(invoice);
      try {
        const serviceFeeSettlement = await settleKiloPassInvoiceServiceFee({
          invoice,
          stripe,
          store: createServiceFeeStores(tx).assessments,
          subscription,
        });
        settledProductMinor = productAmountFromServiceFeeSettlement(invoice, serviceFeeSettlement);
      } catch (error) {
        captureException(error, {
          tags: { source: 'kilo_pass_service_fee_settlement' },
          extra: {
            stripeEventId: eventId,
            stripeInvoiceId: invoice.id,
            stripeSubscriptionId: subscription.id,
          },
        });
        settledProductMinor = productOnlyKiloPassAnalyticsAmount(invoice);
      }

      const kiloUserId = metadata.kiloUserId;
      const tier = priceMetadata?.tier ?? metadata.tier;
      const cadence = priceMetadata?.cadence ?? metadata.cadence;

      kiloUserIdForCache = kiloUserId;
      kiloUserIdForAudit = kiloUserId;
      stripeSubscriptionIdForAudit = subscription.id;
      affiliateSaleState.context = {
        userId: kiloUserId,
        tier,
        cadence,
        ...(priceMetadata ? { itemSku: priceMetadata.priceId } : {}),
      };

      await appendKiloPassAuditLog(tx, {
        action: KiloPassAuditLogAction.StripeWebhookReceived,
        result: KiloPassAuditLogResult.Success,
        kiloUserId,
        stripeEventId: eventId,
        stripeInvoiceId: invoice.id,
        stripeSubscriptionId: subscription.id,
        payload: { type: 'invoice.paid' },
      });

      const isEligibleDuplicateCardAttempt =
        invoice.amount_paid > 0 && invoice.billing_reason === 'subscription_create';
      if (isEligibleDuplicateCardAttempt) {
        await acquireDuplicateCardSubscriptionLock(tx, subscription.id);
      }

      const issueMonth = getInvoiceIssueMonth(invoice);
      const existingSubscription = await tx.query.kilo_pass_subscriptions.findFirst({
        where: eq(kilo_pass_subscriptions.stripe_subscription_id, subscription.id),
      });
      if (
        isEligibleDuplicateCardAttempt &&
        existingSubscription &&
        existingSubscription.kilo_user_id !== kiloUserId
      ) {
        const conflict = new KiloPassError('Kilo Pass Stripe subscription attribution conflict', {
          stripe_event_id: eventId,
          stripe_invoice_id: invoice.id,
          stripe_subscription_id: subscription.id,
          kilo_user_id: kiloUserId,
        });
        captureException(conflict, {
          tags: { source: 'kilo_pass_duplicate_card_gate', stage: 'subscription_owner_conflict' },
          extra: {
            stripeEventId: eventId,
            stripeInvoiceId: invoice.id,
            stripeSubscriptionId: subscription.id,
            kiloUserId,
            conflictingKiloUserId: existingSubscription.kilo_user_id,
          },
        });
        throw conflict;
      }

      // Derive status and ended_at from the actual Stripe subscription to avoid
      // out-of-order events incorrectly "resurrecting" a canceled subscription.
      const subscriptionIsEnded = isStripeSubscriptionEnded(subscription.status);
      const derivedEndedAt = subscriptionIsEnded ? getStripeEndedAtIso(subscription) : null;

      const upserted = await tx
        .insert(kilo_pass_subscriptions)
        .values({
          kilo_user_id: kiloUserId,
          payment_provider: KiloPassPaymentProvider.Stripe,
          provider_subscription_id: subscription.id,
          stripe_subscription_id: subscription.id,
          tier,
          cadence,
          status: subscription.status,
          started_at: dayjs.unix(subscription.start_date).utc().toISOString(),
          ended_at: derivedEndedAt,
        })
        .onConflictDoUpdate({
          target: kilo_pass_subscriptions.stripe_subscription_id,
          set: {
            kilo_user_id: kiloUserId,
            payment_provider: KiloPassPaymentProvider.Stripe,
            provider_subscription_id: subscription.id,
            tier,
            cadence,
            status: subscription.status,
            ended_at: derivedEndedAt,
          },
        })
        .returning({
          id: kilo_pass_subscriptions.id,
          status: kilo_pass_subscriptions.status,
        });

      const row = upserted[0];
      if (!row) {
        throw new KiloPassError('Failed to upsert kilo_pass_subscriptions row', {
          stripe_event_id: eventId,
          stripe_invoice_id: invoice.id,
          stripe_subscription_id: subscription.id,
          kilo_user_id: kiloUserId,
        });
      }

      const kiloPassSubscriptionId = row.id;
      const priorStatus = existingSubscription?.status ?? null;
      if (derivedEndedAt) {
        await closePauseEvent(tx, {
          kiloPassSubscriptionId,
          resumedAt: dayjs().utc().toISOString(),
        });
      }

      let settledPaymentResolutionPromise: Promise<SettledInvoicePaymentResolution> | null = null;
      const getSettledPaymentResolution = (): Promise<SettledInvoicePaymentResolution> => {
        settledPaymentResolutionPromise ??= resolveSettledInvoicePayment({ invoice, stripe });
        return settledPaymentResolutionPromise;
      };

      const replayAuthority = isEligibleDuplicateCardAttempt
        ? await loadDuplicateCardReplayAuthority({
            tx,
            stripeInvoiceId: invoice.id,
            stripeSubscriptionId: subscription.id,
            kiloUserId,
          })
        : { kind: 'none' as const };
      let paymentFingerprintClaimResult: PaymentFingerprintClaimResult | null = null;
      let gateResult: DuplicateCardGateResult = { blocked: false };
      if (isEligibleDuplicateCardAttempt && replayAuthority.kind === 'blocked') {
        const settlement = await getSettledPaymentResolution();
        gateResult = {
          ...replayAuthority.gateResult,
          refundableTarget: settlement.kind === 'settled' ? settlement.refundableTarget : null,
        };
      } else if (isEligibleDuplicateCardAttempt && replayAuthority.kind === 'none') {
        paymentFingerprintClaimResult = await claimPaymentFingerprint({
          tx,
          stripeInvoiceId: invoice.id,
          settlement: await getSettledPaymentResolution(),
        });
        gateResult = await checkDuplicateCardFingerprintGate({
          tx,
          kiloUserId,
          claimResult: paymentFingerprintClaimResult,
        });
      }

      if (gateResult.blocked) {
        await appendKiloPassAuditLog(tx, {
          action: KiloPassAuditLogAction.DuplicateCardSubscriptionCanceled,
          result: KiloPassAuditLogResult.SkippedIdempotent,
          kiloUserId,
          kiloPassSubscriptionId,
          stripeEventId: eventId,
          stripeInvoiceId: invoice.id,
          stripeSubscriptionId: subscription.id,
          payload: {
            outcome: 'duplicate_card_blocked',
            fingerprintDigest: gateResult.fingerprintDigest,
            firstClaimSourceStripeInvoiceId: gateResult.firstClaimSourceStripeInvoiceId,
            firstClaimedAt: gateResult.firstClaimedAt,
            matchedKiloUserId: gateResult.matchedKiloUserId,
            matchedStripeSubscriptionId: gateResult.matchedStripeSubscriptionId,
          },
        });

        const duplicateCardEndedAt = dayjs().utc().toISOString();
        await tx
          .update(kilo_pass_subscriptions)
          .set({
            status: 'canceled',
            ended_at: duplicateCardEndedAt,
            ...getEndedKiloPassStreakFields(),
          })
          .where(eq(kilo_pass_subscriptions.id, kiloPassSubscriptionId));
        await closePauseEvent(tx, { kiloPassSubscriptionId, resumedAt: duplicateCardEndedAt });
        if (!needsAuthorityFence) {
          if (await requiresWebAuthorityHold(kiloUserId, tx)) {
            deferredHeldDuplicateCardBlock = true;
          } else {
            await blockUser({ kiloUserId, reason: 'kilo_pass_duplicate_card', dbOrTx: tx });
          }
        }

        affiliateSaleState.context = null;
        kiloUserIdForCache = null;
        return {
          kiloUserId,
          stripeInvoiceId: invoice.id,
          stripeSubscriptionId: subscription.id,
          kiloPassSubscriptionId,
          gateResult,
        };
      }

      if (metadata.kiloPassScheduledChangeId) {
        const didIssueYearlyRemainingCredits = await maybeIssueYearlyRemainingCredits({
          tx,
          stripe,
          stripeEventId: eventId,
          stripeInvoiceId: invoice.id,
          stripeSubscriptionId: subscription.id,
          issueMonth,
          scheduledChangeId: metadata.kiloPassScheduledChangeId,
        });
        await releaseScheduledChangeForSubscription({
          dbOrTx: tx,
          stripe,
          stripeEventId: eventId,
          stripeSubscriptionId: subscription.id,
          reason: didIssueYearlyRemainingCredits
            ? 'issue_yearly_remaining_credits'
            : 'invoice_paid',
        });
      }

      // Stripe can deliver a full refund or a dispute first. The invoice then grants no
      // credits, and it counts as neither a purchase, a sale, nor a referral. A partial
      // refund or a fraud warning still leaves the customer the base credits they paid for.
      const adversePayment = await getStripeAdversePaymentForInvoice(tx, {
        invoiceId: invoice.id,
      });
      if (adversePayment.reversed) {
        await appendKiloPassAuditLog(tx, {
          action: KiloPassAuditLogAction.BaseCreditsIssued,
          result: KiloPassAuditLogResult.SkippedIdempotent,
          kiloUserId,
          kiloPassSubscriptionId,
          stripeEventId: eventId,
          stripeInvoiceId: invoice.id,
          stripeSubscriptionId: subscription.id,
          payload: { outcome: 'adverse_payment_recorded', issueMonth, tier, cadence },
        });
        affiliateSaleState.context = null;
        return null;
      }

      referralConversionState.adverseEvent = adversePayment.event;
      referralConversionState.kiloPassSubscriptionId = kiloPassSubscriptionId;
      referralConversionState.userId = kiloUserId;
      referralConversionState.tier = tier;
      referralConversionState.cadence = cadence;

      const issuanceHeader = await createOrGetIssuanceHeader(tx, {
        subscriptionId: kiloPassSubscriptionId,
        issueMonth,
        source: KiloPassIssuanceSource.StripeInvoice,
        stripeInvoiceId: invoice.id,
      });
      const hasPositiveSettlement = invoice.amount_paid > 0;
      if (
        cadence === KiloPassCadence.Monthly &&
        hasPositiveSettlement &&
        paymentFingerprintClaimResult === null
      ) {
        paymentFingerprintClaimResult = await claimPaymentFingerprint({
          tx,
          stripeInvoiceId: invoice.id,
          settlement: await getSettledPaymentResolution(),
        });
      }
      const positiveSettlementReason =
        cadence === KiloPassCadence.Monthly
          ? (paymentFingerprintClaimResult?.welcomePromoReason ?? null)
          : null;
      referralConversionState.welcomePromoEligibilityReason = positiveSettlementReason;
      const initialWelcomePromoEligibilityReason =
        cadence === KiloPassCadence.Monthly
          ? await getOrCreateInitialMonthlyWelcomePromoReason({
              tx,
              subscriptionId: kiloPassSubscriptionId,
              issuanceId: issuanceHeader.issuanceId,
              stripeInvoiceId: invoice.id,
              hasPositiveSettlement,
              positiveSettlementReason,
            })
          : null;

      // Base credits are determined by the tier's monthly price, not the invoice amount.
      // This ensures credits are consistent regardless of tax, discounts, or proration.
      //
      // For yearly cadence, we still bill yearly, but issue base credits monthly.
      const tierConfig = KILO_PASS_TIER_CONFIG[tier];
      const baseAmountUsd = tierConfig.monthlyPriceUsd;
      const paidTermStart = getSubscriptionLineItemPeriodStart(invoice) ?? invoice.created;
      const purchasedAt = new Date(Math.min(invoice.created, paidTermStart) * 1000);

      const basePaidCredit = {
        source: 'pass' as const,
        purchasedAt,
        issuedAt: new Date((invoice.status_transitions?.paid_at ?? paidTermStart) * 1000),
        terms:
          invoice.billing_reason === 'subscription_create'
            ? invoice.parent?.subscription_details?.metadata?.paid_credit_policy === 'one_year'
              ? ('one_year' as const)
              : ('legacy' as const)
            : getPaidCreditTerms('pass', purchasedAt),
      };

      // Emit order: blocked early-return → subscription upsert (row lock) →
      // hasHandledKiloPassInvoicePaid check → append this run's Success row →
      // commit → emit via after().
      shouldTrackPurchase = !(await hasHandledKiloPassInvoicePaid(tx, invoice.id));

      await appendKiloPassAuditLog(tx, {
        action: KiloPassAuditLogAction.KiloPassInvoicePaidHandled,
        result: KiloPassAuditLogResult.Success,
        kiloUserId,
        kiloPassSubscriptionId,
        stripeEventId: eventId,
        stripeInvoiceId: invoice.id,
        stripeSubscriptionId: subscription.id,
        relatedMonthlyIssuanceId: issuanceHeader.issuanceId,
        payload: {
          issueMonth,
          tier,
          cadence,
          purchasedAt: purchasedAt.toISOString(),
          paidCreditTerms: basePaidCredit.terms,
          ...(priceMetadata ? { priceId: priceMetadata.priceId } : {}),
          issuanceHeaderWasCreated: issuanceHeader.wasCreated,
          ...(positiveSettlementReason ? { positiveSettlementReason } : {}),
          ...(initialWelcomePromoEligibilityReason ? { initialWelcomePromoEligibilityReason } : {}),
        },
      });

      const baseCreditsResult = await issueBaseCreditsForIssuance(tx, {
        issuanceId: issuanceHeader.issuanceId,
        subscriptionId: kiloPassSubscriptionId,
        kiloUserId,
        amountUsd: baseAmountUsd,
        stripeInvoiceId: invoice.id,
        description: `Kilo Pass base credits (${tier}, ${cadence})`,
        paidCredit: basePaidCredit,
      });
      didMutateBalance ||= baseCreditsResult.wasIssued;

      // If an earlier cron run issued `from_tier` base credits for this invoice's month (or
      // later cron months within this same yearly term while a released/overdue upgrade invoice
      // remained unpaid), top up only those bounded Base items — never touch later paid terms
      // or other invoices on replay.
      let totalTopUpShortfallCents = 0;
      if (!baseCreditsResult.wasIssued) {
        const targetAmountCents = Math.round(baseAmountUsd * 100);
        let termUpperBoundMonth: string | null = null;
        if (cadence === KiloPassCadence.Yearly) {
          const twelveMonthsLater = dayjs(`${issueMonth}T00:00:00.000Z`)
            .utc()
            .add(12, 'month')
            .format('YYYY-MM-01');
          const [nextInvoiceIssuance] = await tx
            .select({ issueMonth: kilo_pass_issuances.issue_month })
            .from(kilo_pass_issuances)
            .where(
              and(
                eq(kilo_pass_issuances.kilo_pass_subscription_id, kiloPassSubscriptionId),
                eq(kilo_pass_issuances.source, KiloPassIssuanceSource.StripeInvoice),
                gt(kilo_pass_issuances.issue_month, issueMonth)
              )
            )
            .orderBy(asc(kilo_pass_issuances.issue_month))
            .limit(1);
          termUpperBoundMonth =
            nextInvoiceIssuance && nextInvoiceIssuance.issueMonth < twelveMonthsLater
              ? nextInvoiceIssuance.issueMonth
              : twelveMonthsLater;
        }

        const underfundedBaseItems = await tx
          .select({
            itemId: kilo_pass_issuance_items.id,
            issuanceId: kilo_pass_issuances.id,
            itemIssueMonth: kilo_pass_issuances.issue_month,
            amountUsd: kilo_pass_issuance_items.amount_usd,
          })
          .from(kilo_pass_issuance_items)
          .innerJoin(
            kilo_pass_issuances,
            eq(kilo_pass_issuance_items.kilo_pass_issuance_id, kilo_pass_issuances.id)
          )
          .where(
            and(
              eq(kilo_pass_issuances.kilo_pass_subscription_id, kiloPassSubscriptionId),
              eq(kilo_pass_issuance_items.kind, KiloPassIssuanceItemKind.Base),
              termUpperBoundMonth
                ? or(
                    eq(kilo_pass_issuances.id, issuanceHeader.issuanceId),
                    and(
                      eq(kilo_pass_issuances.source, KiloPassIssuanceSource.Cron),
                      gt(kilo_pass_issuances.issue_month, issueMonth),
                      lt(kilo_pass_issuances.issue_month, termUpperBoundMonth)
                    )
                  )
                : eq(kilo_pass_issuances.id, issuanceHeader.issuanceId)
            )
          )
          .orderBy(asc(kilo_pass_issuances.issue_month));

        for (const baseItem of underfundedBaseItems) {
          // Leave `kilo_pass_issuance_items.amount_usd` immutable so it always matches its
          // linked cron `credit_transactions` row; compute prior top-ups from audit-linked
          // `kilo-pass-base-upgrade-topup:` transactions via the shared helper.
          const existingTopUpCents = await getBaseUpgradeTopUpCentsForIssuance(tx, {
            subscriptionId: kiloPassSubscriptionId,
            issuanceId: baseItem.issuanceId,
          });
          const existingAmountCents = Math.round(baseItem.amountUsd * 100) + existingTopUpCents;
          const shortfallCents = targetAmountCents - existingAmountCents;
          if (shortfallCents <= 0) continue;

          const userForTopUp = await tx.query.kilocode_users.findFirst({
            where: eq(kilocode_users.id, kiloUserId),
          });
          if (!userForTopUp) {
            throw new Error(`User not found: ${kiloUserId}`);
          }
          const topUpPaymentId = `kilo-pass-base-upgrade-topup:${invoice.id}:${baseItem.itemIssueMonth}`;
          const topUpCreditTransactionId = randomUUID();
          const topUpOk = await processTopUp(
            userForTopUp,
            shortfallCents,
            { type: 'stripe', stripe_payment_id: topUpPaymentId },
            {
              dbOrTx: tx,
              creditTransactionId: topUpCreditTransactionId,
              creditDescription: `Kilo Pass base credit top-up (${tier}, ${cadence}, ${baseItem.itemIssueMonth})`,
              skipPostTopUpFreeStuff: true,
              paidCredit: basePaidCredit,
            }
          );
          if (topUpOk) {
            await appendKiloPassAuditLog(tx, {
              action: KiloPassAuditLogAction.BaseCreditsIssued,
              result: KiloPassAuditLogResult.Success,
              kiloUserId,
              kiloPassSubscriptionId,
              stripeEventId: eventId,
              stripeInvoiceId: invoice.id,
              stripeSubscriptionId: subscription.id,
              relatedCreditTransactionId: topUpCreditTransactionId,
              relatedMonthlyIssuanceId: baseItem.issuanceId,
              payload: {
                kind: 'base_upgrade_topup',
                issueMonth: baseItem.itemIssueMonth,
                priorAmountUsd: existingAmountCents / 100,
                topUpAmountUsd: shortfallCents / 100,
                targetAmountUsd: targetAmountCents / 100,
              },
            });
            didMutateBalance = true;
            if (baseItem.itemIssueMonth === issueMonth) {
              totalTopUpShortfallCents += shortfallCents;
            }
          }
        }
      }

      let referralBonusBlocksNormalBonus = false;
      const resolvedStreakMonths = await resolveKiloPassStreakMonths(tx, {
        subscriptionId: kiloPassSubscriptionId,
        cadence,
        status: subscription.status,
        priorStatus,
        issueMonth,
      });
      const monthlyStreakMonths = resolvedStreakMonths;
      if (cadence === KiloPassCadence.Monthly) {
        // A referral bonus fills the issuance bonus slot. Keep the slot free for the welcome promo.
        const welcomePromoAccountContext = await getMonthlyWelcomePromoAccountContext(tx, {
          kiloUserId,
          subscriptionId: kiloPassSubscriptionId,
          paymentProvider: KiloPassPaymentProvider.Stripe,
        });
        const isWelcomePromoIssuance = computeMonthlyKiloPassBonusDecision({
          tier,
          startedAtIso: dayjs.unix(subscription.start_date).utc().toISOString(),
          streakMonths: monthlyStreakMonths,
          ...welcomePromoAccountContext,
          issueMonth,
        }).shouldIssueFirstMonthPromo;

        const referralBonusResult = await applyPendingKiloPassReferralBonusForIssuance(tx, {
          issuanceId: issuanceHeader.issuanceId,
          subscriptionId: kiloPassSubscriptionId,
          kiloUserId,
          stripeInvoiceId: invoice.id,
          deferForWelcomePromo: isWelcomePromoIssuance,
        });
        referralBonusBlocksNormalBonus =
          referralBonusResult.wasIssued || referralBonusResult.issuanceItemId !== null;
        didMutateBalance ||= referralBonusResult.wasIssued;
      }

      if (baseCreditsResult.wasIssued && !referralBonusBlocksNormalBonus) {
        await updateKiloPassThresholdAfterBaseCredits(tx, {
          kiloUserId,
          baseAmountUsd: tierConfig.monthlyPriceUsd,
        });
      } else if (totalTopUpShortfallCents > 0 && !referralBonusBlocksNormalBonus) {
        // Extend an already-pending threshold by the Month 1 shortfall instead of
        // resetting it to `used + shortfall` (which would unlock the bonus early).
        const latestUser = await tx.query.kilocode_users.findFirst({
          columns: {
            microdollars_used: true,
            total_microdollars_acquired: true,
            kilo_pass_threshold: true,
          },
          where: eq(kilocode_users.id, kiloUserId),
        });
        if (latestUser) {
          const shortfallMicrodollars = toMicrodollars(totalTopUpShortfallCents / 100);
          const targetThreshold =
            latestUser.kilo_pass_threshold !== null
              ? latestUser.kilo_pass_threshold + shortfallMicrodollars
              : latestUser.microdollars_used + shortfallMicrodollars;
          const nextThreshold = Math.min(targetThreshold, latestUser.total_microdollars_acquired);
          await tx
            .update(kilocode_users)
            .set({ kilo_pass_threshold: nextThreshold })
            .where(eq(kilocode_users.id, kiloUserId));
        }
      }

      if (cadence === KiloPassCadence.Yearly) {
        // Anchor the next monthly base grant to the same service-period basis as the
        // invoice issue month. Using paid_at would skip a month or drift across a
        // month boundary when payment lands after the service period starts (e.g. a
        // Dec 31 service period paid Jan 1), filling a December cron header that
        // collides with the next annual renewal's December invoice header.
        const servicePeriodStartSeconds =
          getSubscriptionLineItemPeriodStart(invoice) ?? invoice.created ?? null;
        if (servicePeriodStartSeconds === null) {
          throw new Error(
            `Invoice ${invoice.id} missing subscription service period start timestamp (required for yearly next_yearly_issue_at scheduling)`
          );
        }

        const servicePeriodStart = dayjs.unix(servicePeriodStartSeconds).utc();
        const nextDueAtIso = servicePeriodStart.add(1, 'month').toISOString();

        const existingNextYearlyIssueAt = existingSubscription?.next_yearly_issue_at ?? null;
        const nextYearlyIssueAtToSet =
          existingNextYearlyIssueAt !== null && existingNextYearlyIssueAt > nextDueAtIso
            ? existingNextYearlyIssueAt
            : nextDueAtIso;

        await tx
          .update(kilo_pass_subscriptions)
          .set({
            next_yearly_issue_at: nextYearlyIssueAtToSet,
            // Yearly cadence has no streak.
            current_streak_months: resolvedStreakMonths,
          })
          .where(eq(kilo_pass_subscriptions.id, kiloPassSubscriptionId));
        return null;
      }

      await tx
        .update(kilo_pass_subscriptions)
        .set({ current_streak_months: monthlyStreakMonths, next_yearly_issue_at: null })
        .where(eq(kilo_pass_subscriptions.id, kiloPassSubscriptionId));

      return null;
    });
    if (duplicateCardEnforcement && (needsAuthorityFence || deferredHeldDuplicateCardBlock)) {
      // The committed decision can be replayed if the block has to wait for readiness.
      const { kiloUserId } = duplicateCardEnforcement;
      await blockUser({ kiloUserId, reason: 'kilo_pass_duplicate_card' });
    }
  } catch (error) {
    // Write failure audit log outside the transaction (non-transactional)
    // so it persists even when the transaction rolls back. Omit
    // kiloPassSubscriptionId because the row may not exist after rollback.
    try {
      await appendKiloPassAuditLog(db, {
        action: KiloPassAuditLogAction.KiloPassInvoicePaidHandled,
        result: KiloPassAuditLogResult.Failed,
        kiloUserId: kiloUserIdForAudit,
        stripeEventId: eventId,
        stripeInvoiceId: invoice.id,
        stripeSubscriptionId: stripeSubscriptionIdForAudit,
        payload: {
          error: error instanceof Error ? error.message : String(error),
        },
      });
    } catch (auditError) {
      captureException(auditError, {
        tags: { source: 'kilo_pass_invoice_paid_failure_audit' },
        extra: { stripeEventId: eventId, stripeInvoiceId: invoice.id },
      });
    }

    throw error;
  }

  if (shouldTrackPurchase) {
    await runAfterResponse(async () => {
      if (!kiloUserIdForAudit) {
        captureException(
          new Error('kilo_pass_purchase_completed skipped: missing purchaser or state'),
          {
            tags: { source: 'kilo_pass_purchase_tracking' },
            extra: { stripeInvoiceId: invoice.id },
          }
        );
        return;
      }

      const [purchaser] = await db
        .select({ email: kilocode_users.google_user_email })
        .from(kilocode_users)
        .where(eq(kilocode_users.id, kiloUserIdForAudit))
        .limit(1);

      if (
        !purchaser?.email ||
        !referralConversionState.userId ||
        !referralConversionState.tier ||
        !referralConversionState.cadence
      ) {
        captureException(
          new Error('kilo_pass_purchase_completed skipped: missing purchaser or state'),
          {
            tags: { source: 'kilo_pass_purchase_tracking' },
            extra: { stripeInvoiceId: invoice.id },
          }
        );
        return;
      }

      trackKiloPassPurchaseCompleted({
        channel: 'stripe',
        distinctId: purchaser.email,
        userId: referralConversionState.userId,
        tier: referralConversionState.tier,
        cadence: referralConversionState.cadence,
        purchaseKind: purchaseKindFromBillingReason(invoice.billing_reason),
        stripeInvoiceId: invoice.id,
        amountPaidUsd: settledProductMinor / 100,
        currency: (invoice.currency ?? 'usd').toLowerCase(),
        livemode: invoice.livemode,
      });
    });
  }

  if (duplicateCardEnforcement) {
    invalidateAccountDeduplicationCache();
    invalidateOpenAiChatGptConnectorCache(duplicateCardEnforcement.kiloUserId);
    evictBotInferenceTokens({ subject: duplicateCardEnforcement.kiloUserId });
    await scheduleDeviceSessionRealtimeClose({ kiloUserId: duplicateCardEnforcement.kiloUserId });
    await enforceDuplicateCardBlock({
      enforcement: duplicateCardEnforcement,
      eventId,
      stripe,
    });
  }

  if (
    affiliateSaleState.context &&
    referralConversionState.kiloPassSubscriptionId &&
    referralConversionState.userId &&
    referralConversionState.tier &&
    referralConversionState.cadence
  ) {
    const convertedAt =
      invoice.status_transitions?.paid_at != null
        ? new Date(invoice.status_transitions.paid_at * 1000)
        : invoice.created != null
          ? new Date(invoice.created * 1000)
          : invoice.period_start != null
            ? new Date(invoice.period_start * 1000)
            : new Date();
    const reportingFields = getKiloPassAffiliateSaleReportingFields(affiliateSaleState.context);
    const referralDisposition = await processPersonalKiloPassStripePaidConversion({
      userId: referralConversionState.userId,
      kiloPassSubscriptionId: referralConversionState.kiloPassSubscriptionId,
      sourcePaymentId: invoice.id,
      orderId: invoice.id,
      amount: settledProductMinor / 100,
      currencyCode: invoice.currency ?? 'usd',
      itemCategory: reportingFields.itemCategory,
      itemName: reportingFields.itemName,
      ...('itemSku' in reportingFields && reportingFields.itemSku
        ? { itemSku: reportingFields.itemSku }
        : {}),
      sourceTier: referralConversionState.tier,
      cadence: referralConversionState.cadence,
      welcomePromoEligibilityReason: referralConversionState.welcomePromoEligibilityReason,
      convertedAt,
    });
    affiliateSaleState.shouldEnqueueAffiliateSale = referralDisposition.shouldEnqueueAffiliateSale;
    // The adverse webhook ran before this conversion existed, so it had no reward to cancel.
    if (referralConversionState.adverseEvent !== null) {
      await markPersonalKiloPassReferralPaymentAdverse({
        sourcePaymentId: invoice.id,
        reason: referralConversionState.adverseEvent,
        occurredAt: convertedAt,
      });
    }
  }

  if (affiliateSaleState.shouldEnqueueAffiliateSale) {
    await enqueueKiloPassAffiliateSaleForInvoice({
      eventId,
      invoice,
      stripe,
      context: affiliateSaleState.context,
      productAmountMinor: settledProductMinor,
    });
  }

  if (duplicateCardEnforcement) {
    await maybeSendDuplicateCardCanceledEmail({
      kiloUserId: duplicateCardEnforcement.kiloUserId,
      stripeInvoiceId: duplicateCardEnforcement.stripeInvoiceId,
    });
  }

  if (didMutateBalance && kiloUserIdForCache !== null) {
    await forceImmediateExpirationRecomputation(kiloUserIdForCache);
  }
}

/**
 * Release an active personal Kilo Pass scheduled change when its invoice is voided
 * (`invoice.voided`), such as when a subscription is paused with
 * `pause_collection.behavior = 'void'`. Unlike `uncollectible` (which Stripe still
 * allows to be paid later), a voided invoice is strictly terminal. Releasing the row
 * unblocks the yearly cron to resume `from_tier` issuance under the prior paid term's
 * 12-month cap without ever granting unpaid `to_tier` credits.
 */
export async function handleKiloPassVoidedScheduledChangeInvoice(params: {
  eventId: string;
  invoice: Stripe.Invoice;
  stripe?: Stripe;
}): Promise<{ released: boolean }> {
  const { eventId, invoice } = params;
  const metadata =
    getKiloPassMetadataFromStripeMetadata(invoice.parent?.subscription_details?.metadata) ??
    getKiloPassMetadataFromStripeMetadata(invoice.metadata);
  const scheduledChangeId = metadata?.kiloPassScheduledChangeId;
  if (!scheduledChangeId) {
    return { released: false };
  }

  const stripeSubscriptionRef = invoice.parent?.subscription_details?.subscription;
  const stripeSubscriptionId =
    typeof stripeSubscriptionRef === 'string'
      ? stripeSubscriptionRef
      : (stripeSubscriptionRef?.id ?? null);
  if (!stripeSubscriptionId) {
    return { released: false };
  }

  const stripe = params.stripe ?? (await getStripeClient());

  return await db.transaction(async tx => {
    const lockKey = `kilo-pass:subscription:${stripeSubscriptionId}`;
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`);

    const activeScheduledChange = await tx.query.kilo_pass_scheduled_changes.findFirst({
      columns: {
        id: true,
        kilo_user_id: true,
        stripe_subscription_id: true,
        stripe_schedule_id: true,
        effective_at: true,
      },
      where: and(
        eq(kilo_pass_scheduled_changes.id, scheduledChangeId),
        eq(kilo_pass_scheduled_changes.stripe_subscription_id, stripeSubscriptionId),
        isNull(kilo_pass_scheduled_changes.deleted_at)
      ),
    });
    if (!activeScheduledChange) {
      return { released: false };
    }

    const subscriptionRow = await tx.query.kilo_pass_subscriptions.findFirst({
      columns: { id: true },
      where: eq(kilo_pass_subscriptions.stripe_subscription_id, stripeSubscriptionId),
    });
    if (subscriptionRow) {
      const effectiveMonth = computeIssueMonth(dayjs(activeScheduledChange.effective_at).utc());
      const paidIssuance = await tx.query.kilo_pass_issuances.findFirst({
        columns: { id: true },
        where: and(
          eq(kilo_pass_issuances.kilo_pass_subscription_id, subscriptionRow.id),
          eq(kilo_pass_issuances.source, KiloPassIssuanceSource.StripeInvoice),
          gte(kilo_pass_issuances.issue_month, effectiveMonth)
        ),
      });
      if (paidIssuance) {
        return { released: false };
      }
    }

    // Also verify directly with Stripe in case a replacement invoice for this same
    // scheduled change has already been paid while its `invoice.paid` webhook is still
    // in flight or delayed.
    if (
      await hasPaidScheduledChangeInvoice({
        stripe,
        stripeSubscriptionId,
        scheduledChangeId: activeScheduledChange.id,
      })
    ) {
      return { released: false };
    }

    await releaseScheduledChangeForSubscription({
      dbOrTx: tx,
      stripe,
      stripeEventId: eventId,
      stripeSubscriptionId,
      stripeScheduleIdIfMissingRow: activeScheduledChange.stripe_schedule_id,
      kiloUserIdIfMissingRow: activeScheduledChange.kilo_user_id,
      reason: 'invoice_terminal',
    });

    await appendKiloPassAuditLog(tx, {
      action: KiloPassAuditLogAction.StripeWebhookReceived,
      result: KiloPassAuditLogResult.Success,
      kiloUserId: activeScheduledChange.kilo_user_id,
      kiloPassSubscriptionId: subscriptionRow?.id ?? null,
      stripeEventId: eventId,
      stripeInvoiceId: invoice.id,
      stripeSubscriptionId,
      payload: {
        scope: 'kilo_pass_scheduled_change',
        type: 'invoice.voided',
        scheduledChangeId: activeScheduledChange.id,
        action: 'released_unpaid_scheduled_change',
      },
    });

    return { released: true };
  });
}
