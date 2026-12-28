import 'server-only';

import {
  kilo_pass_issuances,
  kilo_pass_scheduled_changes,
  kilo_pass_subscriptions,
} from '@kilocode/db/schema';
import {
  KiloPassAuditLogResult,
  KiloPassCadence,
  KiloPassIssuanceSource,
  KiloPassAuditLogAction,
  KiloPassPaymentProvider,
  type KiloPassTier,
} from '@kilocode/web-shared/lib/kilo-pass/enums';
import type { DrizzleTransaction, db as defaultDb } from '@kilocode/web-shared/lib/drizzle';
import { and, asc, desc, eq, inArray, isNotNull, isNull, lte, not, sql } from 'drizzle-orm';
import { KILO_PASS_TIER_CONFIG } from '@kilocode/web-shared/lib/kilo-pass/constants';
import {
  appendKiloPassAuditLog,
  createOrGetIssuanceHeader,
  issueBaseCreditsForIssuance,
} from '@kilocode/web-shared/lib/kilo-pass/issuance';
import { computeIssueMonth } from '@kilocode/web-shared/lib/kilo-pass/issue-month';
import {
  getFundingStripeInvoiceIdForIssuance,
  getStripeAdversePaymentForInvoice,
} from '@kilocode/web-shared/lib/kilo-pass/adverse-payment';
import { forceImmediateExpirationRecomputation } from '@kilocode/web-shared/lib/balanceCache';
import { dayjs } from '@kilocode/web-shared/lib/kilo-pass/dayjs';
import { KILO_PASS_TERMINAL_SCHEDULE_STATUSES } from './scheduled-change-release';
import { updateKiloPassThresholdAfterBaseCredits } from './subscription-accounting';

type Db = typeof defaultDb;

/**
 * Maximum number of catch-up steps per subscription per cron run.
 * 12 months = 1 year of catch-up per run.
 */
export const MAX_CATCHUP_STEPS_PER_SUBSCRIPTION = 12;

export type RunYearlyMonthlyBaseCronResult = {
  ran: boolean;
  nowIso: string;
  runId: string;
  dueSubscriptionCount: number;
  processedSubscriptionCount: number;
  catchupStepCount: number;
  baseIssuedCount: number;
  baseSkippedIdempotentCount: number;
  nextYearlyIssueAtAdvancedCount: number;
};

type DueSubscription = {
  subscriptionId: string;
  kiloUserId: string;
  stripeSubscriptionId: string | null;
  tier: KiloPassTier;
  nextYearlyIssueAt: string | null;
  startedAt: string | null;
};

function computeNextYearlyIssueAt(params: {
  nextYearlyIssueAt: string;
  startedAt: string | null;
}): string {
  const current = dayjs(params.nextYearlyIssueAt).utc();
  const startedAt = params.startedAt ? dayjs(params.startedAt).utc() : null;
  if (!startedAt || !startedAt.isValid()) {
    return current.add(1, 'month').toISOString();
  }

  const currentDate = current.toDate();
  const targetMonthIndex = current.month() + 1;
  const targetYear = current.year() + Math.floor(targetMonthIndex / 12);
  const targetMonth = targetMonthIndex % 12;
  const targetDay = Math.min(
    startedAt.date(),
    new Date(Date.UTC(targetYear, targetMonth + 1, 0)).getUTCDate()
  );
  return new Date(
    Date.UTC(
      targetYear,
      targetMonth,
      targetDay,
      currentDate.getUTCHours(),
      currentDate.getUTCMinutes(),
      currentDate.getUTCSeconds(),
      currentDate.getUTCMilliseconds()
    )
  ).toISOString();
}

type YearlyMonthlyBaseStepResult = {
  issueMonth: string;
  nextYearlyIssueAtNewIso: string;
  issuanceId: string | null;
  issuanceHeaderWasCreated: boolean;
  baseWasIssued: boolean;
  baseCreditTransactionId: string | null;
  /** Why the paid period funds no further month, or null when this step advanced it. */
  halt: 'period_complete' | 'payment_reversed' | null;
};

type HaltedForReversedPayment = { issueMonth: string; nextYearlyIssueAt: string };

type DeferredScheduledChangeInfo = {
  scheduledChangeId: string;
  effectiveAt: string;
  toTier: KiloPassTier;
  toCadence: KiloPassCadence;
  issueMonth: string;
  nextYearlyIssueAt: string;
};
async function issueYearlyCadenceMonthlyBaseOnce(
  tx: DrizzleTransaction,
  params: {
    subscriptionId: string;
    kiloUserId: string;
    tier: KiloPassTier;
    nextYearlyIssueAt: string;
    startedAt: string | null;
  }
): Promise<YearlyMonthlyBaseStepResult> {
  const { subscriptionId, kiloUserId, tier, nextYearlyIssueAt, startedAt } = params;

  const issueMonth = computeIssueMonth(dayjs(nextYearlyIssueAt).utc());
  const nextYearlyIssueAtNewIso = computeNextYearlyIssueAt({
    nextYearlyIssueAt,
    startedAt,
  });

  const halted = (
    halt: NonNullable<YearlyMonthlyBaseStepResult['halt']>
  ): YearlyMonthlyBaseStepResult => ({
    issueMonth,
    nextYearlyIssueAtNewIso,
    issuanceId: null,
    issuanceHeaderWasCreated: false,
    baseWasIssued: false,
    baseCreditTransactionId: null,
    halt,
  });

  // A fully refunded or disputed yearly payment funds no more months. The cursor
  // stays put, so a dispute that is won later resumes the skipped months.
  const fundingInvoiceId = await getFundingStripeInvoiceIdForIssuance(tx, {
    subscriptionId,
    cadence: KiloPassCadence.Yearly,
    issueMonth,
    stripeInvoiceId: null,
  });
  if (
    fundingInvoiceId &&
    (await getStripeAdversePaymentForInvoice(tx, { invoiceId: fundingInvoiceId })).reversed
  ) {
    return halted('payment_reversed');
  }

  // Count total issuances since the last invoice-sourced issuance (start of yearly period)
  const lastInvoiceIssuance = await tx
    .select({ issueMonth: kilo_pass_issuances.issue_month })
    .from(kilo_pass_issuances)
    .where(
      and(
        eq(kilo_pass_issuances.kilo_pass_subscription_id, subscriptionId),
        eq(kilo_pass_issuances.source, KiloPassIssuanceSource.StripeInvoice)
      )
    )
    .orderBy(desc(kilo_pass_issuances.issue_month))
    .limit(1);

  const periodStartMonth = lastInvoiceIssuance[0]?.issueMonth;
  if (periodStartMonth) {
    const totalIssuances = await tx
      .select({ count: sql<number>`count(*)::int` })
      .from(kilo_pass_issuances)
      .where(
        and(
          eq(kilo_pass_issuances.kilo_pass_subscription_id, subscriptionId),
          sql`${kilo_pass_issuances.issue_month} >= ${periodStartMonth}`
        )
      );

    const count = totalIssuances[0]?.count ?? 0;
    if (count >= 12) {
      // All 12 months issued for this yearly period. Leave the cursor at the current
      // due boundary so the previous (month 12) period remains the active bonus window
      // until the Year 2 invoice.paid handler advances it.
      return halted('period_complete');
    }
  }

  // Use GREATEST() to ensure monotonic advancement - prevents regression under overlapping runs.
  await tx
    .update(kilo_pass_subscriptions)
    .set({
      next_yearly_issue_at: sql`GREATEST(${kilo_pass_subscriptions.next_yearly_issue_at}, ${nextYearlyIssueAtNewIso})`,
    })
    .where(eq(kilo_pass_subscriptions.id, subscriptionId));

  const issuanceHeader = await createOrGetIssuanceHeader(tx, {
    subscriptionId,
    issueMonth,
    source: KiloPassIssuanceSource.Cron,
    stripeInvoiceId: null,
  });

  const tierConfig = KILO_PASS_TIER_CONFIG[tier];
  const baseAmountUsd = tierConfig.monthlyPriceUsd;

  // `issueBaseCreditsForIssuance()` uses this as the Stripe-payment idempotency key.
  // For yearly cadence monthly base issuance, we generate a stable per-(subscription, month) key.
  const syntheticStripeInvoiceId = `kilo-pass-yearly-base:${subscriptionId}:${issueMonth}`;

  const baseResult = await issueBaseCreditsForIssuance(tx, {
    issuanceId: issuanceHeader.issuanceId,
    subscriptionId,
    kiloUserId,
    amountUsd: baseAmountUsd,
    stripeInvoiceId: syntheticStripeInvoiceId,
    description: `Kilo Pass base credits (${tier}, yearly, ${issueMonth})`,
    issuedAt: nextYearlyIssueAt,
  });

  if (baseResult.wasIssued) {
    await updateKiloPassThresholdAfterBaseCredits(tx, {
      kiloUserId,
      baseAmountUsd,
    });
  }

  return {
    issueMonth,
    nextYearlyIssueAtNewIso,
    issuanceId: issuanceHeader.issuanceId,
    issuanceHeaderWasCreated: issuanceHeader.wasCreated,
    baseWasIssued: baseResult.wasIssued,
    baseCreditTransactionId: baseResult.creditTransactionId,
    halt: null,
  };
}

export async function runKiloPassYearlyMonthlyBaseCron(
  db: Db,
  params?: {
    now?: Date;
  }
): Promise<RunYearlyMonthlyBaseCronResult> {
  const now = params?.now ? dayjs(params.now) : dayjs();
  const nowIso = now.utc().toISOString();
  const runId = crypto.randomUUID();

  await appendKiloPassAuditLog(db, {
    // Reuse the existing audit-log action value to satisfy the DB check constraint.
    // We disambiguate via `payload.kind`.
    action: KiloPassAuditLogAction.YearlyMonthlyBaseCronStarted,
    result: KiloPassAuditLogResult.Success,
    payload: { scope: 'run', kind: 'yearly_monthly_base', runId, nowIso },
  });

  const dueSubscriptions: DueSubscription[] = await db
    .select({
      subscriptionId: kilo_pass_subscriptions.id,
      kiloUserId: kilo_pass_subscriptions.kilo_user_id,
      stripeSubscriptionId: kilo_pass_subscriptions.stripe_subscription_id,
      tier: kilo_pass_subscriptions.tier,
      nextYearlyIssueAt: kilo_pass_subscriptions.next_yearly_issue_at,
      startedAt: kilo_pass_subscriptions.started_at,
    })
    .from(kilo_pass_subscriptions)
    .where(
      and(
        eq(kilo_pass_subscriptions.cadence, KiloPassCadence.Yearly),
        inArray(kilo_pass_subscriptions.status, ['active', 'paused']),
        eq(kilo_pass_subscriptions.payment_provider, KiloPassPaymentProvider.Stripe),
        isNotNull(kilo_pass_subscriptions.stripe_subscription_id),
        isNotNull(kilo_pass_subscriptions.next_yearly_issue_at),
        lte(kilo_pass_subscriptions.next_yearly_issue_at, nowIso)
      )
    )
    .orderBy(desc(kilo_pass_subscriptions.next_yearly_issue_at));

  let processedSubscriptionCount = 0;
  let catchupStepCount = 0;
  let baseIssuedCount = 0;
  let baseSkippedIdempotentCount = 0;
  let nextYearlyIssueAtAdvancedCount = 0;

  const nowUtcMs = now.utc().valueOf();

  for (const subscription of dueSubscriptions) {
    const nextYearlyIssueAt = subscription.nextYearlyIssueAt;
    const stripeSubscriptionId = subscription.stripeSubscriptionId;
    if (!nextYearlyIssueAt || !stripeSubscriptionId) {
      // Should be impossible due to the `isNotNull()` filters.
      continue;
    }

    const issueMonth = computeIssueMonth(dayjs(nextYearlyIssueAt).utc());

    await appendKiloPassAuditLog(db, {
      action: KiloPassAuditLogAction.YearlyMonthlyBaseCronStarted,
      result: KiloPassAuditLogResult.Success,
      kiloUserId: subscription.kiloUserId,
      kiloPassSubscriptionId: subscription.subscriptionId,
      stripeSubscriptionId,
      payload: {
        scope: 'subscription',
        kind: 'yearly_monthly_base',
        runId,
        issueMonth,
        nextYearlyIssueAt,
      },
    });

    let subscriptionSteps: YearlyMonthlyBaseStepResult[] = [];
    let deferredForScheduledChange: DeferredScheduledChangeInfo | null = null;
    let haltedForReversedPayment: HaltedForReversedPayment | null = null;
    let failedDueAt: string | null = null;

    try {
      const txResult = await db.transaction(async tx => {
        const lockKey = `kilo-pass:subscription:${stripeSubscriptionId}`;
        await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`);

        const currentSubscription = await tx.query.kilo_pass_subscriptions.findFirst({
          columns: {
            id: true,
            kilo_user_id: true,
            stripe_subscription_id: true,
            tier: true,
            cadence: true,
            status: true,
            payment_provider: true,
            next_yearly_issue_at: true,
          },
          where: eq(kilo_pass_subscriptions.id, subscription.subscriptionId),
        });

        if (
          !currentSubscription ||
          currentSubscription.cadence !== KiloPassCadence.Yearly ||
          !['active', 'paused'].includes(currentSubscription.status) ||
          currentSubscription.payment_provider !== KiloPassPaymentProvider.Stripe ||
          !currentSubscription.stripe_subscription_id ||
          !currentSubscription.next_yearly_issue_at
        ) {
          return { steps: [], deferredForScheduledChange: null, haltedForReversedPayment: null };
        }

        const activeScheduledChange = await tx.query.kilo_pass_scheduled_changes.findFirst({
          columns: {
            id: true,
            from_tier: true,
            to_tier: true,
            to_cadence: true,
            effective_at: true,
          },
          where: and(
            eq(kilo_pass_scheduled_changes.stripe_subscription_id, stripeSubscriptionId),
            isNull(kilo_pass_scheduled_changes.deleted_at),
            not(inArray(kilo_pass_scheduled_changes.status, KILO_PASS_TERMINAL_SCHEDULE_STATUSES))
          ),
        });

        // If a scheduled change was released at or after its effective time (e.g.
        // cancelSubscription, cancelScheduledChange, or a voided/uncollectible invoice)
        // without a paid Stripe invoice at/after its effective month, Stripe already
        // flipped the subscription phase to `to_tier` while leaving it active. Fall back
        // to the earliest unpaid effective change's `from_tier` (still bounded by the
        // prior paid term's 12-month cap) so unpaid upgraded-tier credits are never issued.
        const [latestPaidIssuance] = await tx
          .select({ issueMonth: kilo_pass_issuances.issue_month })
          .from(kilo_pass_issuances)
          .where(
            and(
              eq(kilo_pass_issuances.kilo_pass_subscription_id, currentSubscription.id),
              eq(kilo_pass_issuances.source, KiloPassIssuanceSource.StripeInvoice)
            )
          )
          .orderBy(desc(kilo_pass_issuances.issue_month))
          .limit(1);
        const latestPaidIssueMonth = latestPaidIssuance?.issueMonth ?? null;

        const effectiveReleasedChanges = await tx
          .select({
            id: kilo_pass_scheduled_changes.id,
            fromTier: kilo_pass_scheduled_changes.from_tier,
            effectiveAt: kilo_pass_scheduled_changes.effective_at,
          })
          .from(kilo_pass_scheduled_changes)
          .where(
            and(
              eq(kilo_pass_scheduled_changes.stripe_subscription_id, stripeSubscriptionId),
              isNotNull(kilo_pass_scheduled_changes.deleted_at),
              lte(kilo_pass_scheduled_changes.effective_at, nowIso),
              sql`${kilo_pass_scheduled_changes.deleted_at} >= ${kilo_pass_scheduled_changes.effective_at} - interval '5 minutes'`
            )
          )
          .orderBy(asc(kilo_pass_scheduled_changes.effective_at));

        const earliestUnpaidReleasedChange =
          effectiveReleasedChanges.find(change => {
            const changeEffectiveMonth = computeIssueMonth(dayjs(change.effectiveAt).utc());
            return latestPaidIssueMonth === null || changeEffectiveMonth > latestPaidIssueMonth;
          }) ?? null;

        const scheduledChangeEffectiveUtc = activeScheduledChange
          ? dayjs(activeScheduledChange.effective_at).utc()
          : null;
        const scheduledChangeEffectiveMonth = scheduledChangeEffectiveUtc
          ? computeIssueMonth(scheduledChangeEffectiveUtc)
          : null;

        const steps: YearlyMonthlyBaseStepResult[] = [];
        let deferred: DeferredScheduledChangeInfo | null = null;
        let haltedForReversal: HaltedForReversedPayment | null = null;
        let stepsForSubscription = 0;
        let dueAt = dayjs(currentSubscription.next_yearly_issue_at).utc().toISOString();

        while (
          dayjs(dueAt).utc().valueOf() <= nowUtcMs &&
          stepsForSubscription < MAX_CATCHUP_STEPS_PER_SUBSCRIPTION
        ) {
          const dueIssueMonth = computeIssueMonth(dayjs(dueAt).utc());
          if (
            activeScheduledChange &&
            scheduledChangeEffectiveUtc &&
            scheduledChangeEffectiveMonth !== null &&
            dueIssueMonth >= scheduledChangeEffectiveMonth
          ) {
            // Defer to Stripe's scheduled-change `invoice.paid` webhook so we never
            // grant credits during Stripe's ~1h draft-invoice window or shadow the
            // new annual term's `stripe_invoice` issuance header with a `cron` row.
            deferred = {
              scheduledChangeId: activeScheduledChange.id,
              effectiveAt: scheduledChangeEffectiveUtc.toISOString(),
              toTier: activeScheduledChange.to_tier,
              toCadence: activeScheduledChange.to_cadence,
              issueMonth: dueIssueMonth,
              nextYearlyIssueAt: dueAt,
            };
            break;
          }

          failedDueAt = dueAt;
          const stepTier = earliestUnpaidReleasedChange
            ? earliestUnpaidReleasedChange.fromTier
            : activeScheduledChange &&
                scheduledChangeEffectiveUtc &&
                nowUtcMs >= scheduledChangeEffectiveUtc.valueOf()
              ? activeScheduledChange.from_tier
              : currentSubscription.tier;

          const step = await issueYearlyCadenceMonthlyBaseOnce(tx, {
            subscriptionId: currentSubscription.id,
            kiloUserId: currentSubscription.kilo_user_id,
            tier: stepTier,
            nextYearlyIssueAt: dueAt,
            startedAt: subscription.startedAt,
          });

          if (step.halt !== null) {
            if (step.halt === 'payment_reversed') {
              haltedForReversal = { issueMonth: step.issueMonth, nextYearlyIssueAt: dueAt };
            }
            break;
          }

          steps.push(step);
          stepsForSubscription += 1;
          dueAt = step.nextYearlyIssueAtNewIso;
        }

        return {
          steps,
          deferredForScheduledChange: deferred,
          haltedForReversedPayment: haltedForReversal,
        };
      });
      subscriptionSteps = txResult.steps;
      deferredForScheduledChange = txResult.deferredForScheduledChange;
      haltedForReversedPayment = txResult.haltedForReversedPayment;
    } catch (error) {
      await appendKiloPassAuditLog(db, {
        action: KiloPassAuditLogAction.BaseCreditsIssued,
        result: KiloPassAuditLogResult.Failed,
        kiloUserId: subscription.kiloUserId,
        kiloPassSubscriptionId: subscription.subscriptionId,
        stripeSubscriptionId: subscription.stripeSubscriptionId,
        payload: {
          kind: 'yearly_monthly_base',
          runId,
          nextYearlyIssueAt: failedDueAt ?? nextYearlyIssueAt,
          tier: subscription.tier,
          error: error instanceof Error ? error.message : String(error),
        },
      });
      throw error;
    }

    if (subscriptionSteps.length > 0) {
      catchupStepCount += subscriptionSteps.length;
      nextYearlyIssueAtAdvancedCount += subscriptionSteps.length;

      for (const step of subscriptionSteps) {
        if (step.baseWasIssued) baseIssuedCount += 1;
        else baseSkippedIdempotentCount += 1;

        await appendKiloPassAuditLog(db, {
          action: KiloPassAuditLogAction.YearlyMonthlyBaseCronCompleted,
          result: KiloPassAuditLogResult.Success,
          kiloUserId: subscription.kiloUserId,
          kiloPassSubscriptionId: subscription.subscriptionId,
          stripeSubscriptionId: subscription.stripeSubscriptionId,
          relatedMonthlyIssuanceId: step.issuanceId,
          relatedCreditTransactionId: step.baseCreditTransactionId,
          payload: {
            scope: 'subscription',
            kind: 'yearly_monthly_base',
            runId,
            issueMonth: step.issueMonth,
            issuanceHeaderWasCreated: step.issuanceHeaderWasCreated,
            baseWasIssued: step.baseWasIssued,
            nextYearlyIssueAtAdvancedTo: step.nextYearlyIssueAtNewIso,
          },
        });
      }

      await forceImmediateExpirationRecomputation(subscription.kiloUserId);
      processedSubscriptionCount += 1;
    }

    if (deferredForScheduledChange) {
      await appendKiloPassAuditLog(db, {
        action: KiloPassAuditLogAction.YearlyMonthlyBaseCronCompleted,
        result: KiloPassAuditLogResult.SkippedIdempotent,
        kiloUserId: subscription.kiloUserId,
        kiloPassSubscriptionId: subscription.subscriptionId,
        stripeSubscriptionId,
        payload: {
          scope: 'subscription',
          kind: 'yearly_monthly_base',
          runId,
          reason: 'pending_scheduled_change',
          ...deferredForScheduledChange,
        },
      });
    }

    if (haltedForReversedPayment) {
      await appendKiloPassAuditLog(db, {
        action: KiloPassAuditLogAction.YearlyMonthlyBaseCronCompleted,
        result: KiloPassAuditLogResult.SkippedIdempotent,
        kiloUserId: subscription.kiloUserId,
        kiloPassSubscriptionId: subscription.subscriptionId,
        stripeSubscriptionId,
        payload: {
          scope: 'subscription',
          kind: 'yearly_monthly_base',
          runId,
          reason: 'funding_payment_reversed',
          ...haltedForReversedPayment,
        },
      });
    }
  }

  await appendKiloPassAuditLog(db, {
    action: KiloPassAuditLogAction.YearlyMonthlyBaseCronCompleted,
    result: KiloPassAuditLogResult.Success,
    payload: {
      scope: 'run',
      kind: 'yearly_monthly_base',
      runId,
      nowIso,
      dueSubscriptionCount: dueSubscriptions.length,
      processedSubscriptionCount,
      catchupStepCount,
      baseIssuedCount,
      baseSkippedIdempotentCount,
      nextYearlyIssueAtAdvancedCount,
    },
  });

  return {
    ran: true,
    nowIso,
    runId,
    dueSubscriptionCount: dueSubscriptions.length,
    processedSubscriptionCount,
    catchupStepCount,
    baseIssuedCount,
    baseSkippedIdempotentCount,
    nextYearlyIssueAtAdvancedCount,
  };
}
