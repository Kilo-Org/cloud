import 'server-only';

import {
  kilo_pass_audit_log,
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
import { and, desc, eq, gte, inArray, isNotNull, isNull, lte, or, sql } from 'drizzle-orm';
import { KILO_PASS_TIER_CONFIG } from '@kilocode/web-shared/lib/kilo-pass/constants';
import {
  appendKiloPassAuditLog,
  createOrGetIssuanceHeader,
  issueBaseCreditsForIssuance,
} from '@kilocode/web-shared/lib/kilo-pass/issuance';
import { computeIssueMonth } from '@kilocode/web-shared/lib/kilo-pass/issue-month';
import { forceImmediateExpirationRecomputation } from '@kilocode/web-shared/lib/balanceCache';
import { dayjs } from '@kilocode/web-shared/lib/kilo-pass/dayjs';
import { sentryLogger } from '@kilocode/web-shared/lib/utils.server';
import { updateKiloPassThresholdAfterBaseCredits } from './subscription-accounting';

type Db = typeof defaultDb;

const logLongUnpaidTierChangeHold = sentryLogger('kilo-pass-yearly-monthly-base-cron', 'warning');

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
  baseHeldForUnpaidTierChangeCount: number;
  nextYearlyIssueAtAdvancedCount: number;
};

type DueSubscription = {
  subscriptionId: string;
  kiloUserId: string;
  stripeSubscriptionId: string | null;
  tier: KiloPassTier;
  nextYearlyIssueAt: string | null;
};

const UNPAID_YEARLY_UPGRADE_REASON = 'yearly_upgrade_not_paid';
const UNPAID_TIER_CHANGE_HOLD_ALERT_AFTER_HOURS = 24;

type UnpaidTierChangeHold = {
  reason: typeof UNPAID_YEARLY_UPGRADE_REASON;
  issueMonth: string;
  dueAt: string;
  upgradeId: string;
  upgradeToTier: KiloPassTier;
  upgradeEffectiveAt: string;
  upgradeIssueMonth: string;
};

async function findUnpaidYearlyUpgradeHold(
  tx: DrizzleTransaction,
  params: { subscription: DueSubscription; dueAt: string }
): Promise<UnpaidTierChangeHold | null> {
  const { subscription, dueAt } = params;
  if (!subscription.stripeSubscriptionId) return null;

  const effectiveChanges = await tx
    .select({
      id: kilo_pass_scheduled_changes.id,
      fromTier: kilo_pass_scheduled_changes.from_tier,
      toTier: kilo_pass_scheduled_changes.to_tier,
      effectiveAt: kilo_pass_scheduled_changes.effective_at,
    })
    .from(kilo_pass_scheduled_changes)
    .where(
      and(
        eq(kilo_pass_scheduled_changes.stripe_subscription_id, subscription.stripeSubscriptionId),
        eq(kilo_pass_scheduled_changes.from_cadence, KiloPassCadence.Yearly),
        eq(kilo_pass_scheduled_changes.to_cadence, KiloPassCadence.Yearly),
        lte(kilo_pass_scheduled_changes.effective_at, dueAt),
        // Stripe can complete or release a schedule after applying its phase but before payment.
        or(
          isNull(kilo_pass_scheduled_changes.deleted_at),
          gte(kilo_pass_scheduled_changes.deleted_at, kilo_pass_scheduled_changes.effective_at)
        )
      )
    )
    .orderBy(desc(kilo_pass_scheduled_changes.effective_at));
  const upgrade = effectiveChanges.find(
    change =>
      KILO_PASS_TIER_CONFIG[change.toTier].monthlyPriceUsd >
      KILO_PASS_TIER_CONFIG[change.fromTier].monthlyPriceUsd
  );
  if (!upgrade) return null;

  const upgradeEffectiveAt = dayjs(upgrade.effectiveAt).utc();
  const upgradeIssueMonth = computeIssueMonth(upgradeEffectiveAt);
  const audit = kilo_pass_audit_log;
  const payload = audit.payload_json;
  const periodStart = sql`${payload}->'yearlyInvoicePeriodStart'`;
  const [paidInvoice] = await tx
    .select({ id: audit.id })
    .from(audit)
    .innerJoin(kilo_pass_issuances, eq(kilo_pass_issuances.id, audit.related_monthly_issuance_id))
    .where(
      and(
        eq(audit.kilo_pass_subscription_id, subscription.subscriptionId),
        eq(audit.action, KiloPassAuditLogAction.KiloPassInvoicePaidHandled),
        eq(audit.result, KiloPassAuditLogResult.Success),
        isNotNull(audit.stripe_invoice_id),
        eq(kilo_pass_issuances.kilo_pass_subscription_id, subscription.subscriptionId),
        eq(kilo_pass_issuances.source, KiloPassIssuanceSource.StripeInvoice),
        gte(kilo_pass_issuances.issue_month, upgradeIssueMonth),
        sql`${payload}->>'tier' = ${upgrade.toTier}`,
        sql`${payload}->>'cadence' = ${KiloPassCadence.Yearly}`,
        or(
          and(
            sql`jsonb_typeof(${periodStart}) = 'number'`,
            sql`${periodStart} >= to_jsonb(${upgradeEffectiveAt.unix()}::bigint)`
          ),
          // Historical audits have no term start. Accept only the header's own
          // invoice with a recorded Stripe price, not a tier from live metadata.
          and(
            sql`not (${payload} ? 'yearlyInvoicePeriodStart')`,
            sql`jsonb_typeof(${payload}->'priceId') = 'string'`,
            eq(audit.stripe_invoice_id, kilo_pass_issuances.stripe_invoice_id),
            gte(audit.created_at, upgradeEffectiveAt.toISOString())
          )
        )
      )
    )
    .limit(1);
  if (paidInvoice) return null;

  const dueAtUtc = dayjs(dueAt).utc();
  return {
    reason: UNPAID_YEARLY_UPGRADE_REASON,
    issueMonth: computeIssueMonth(dueAtUtc),
    dueAt: dueAtUtc.toISOString(),
    upgradeId: upgrade.id,
    upgradeToTier: upgrade.toTier,
    upgradeEffectiveAt: upgradeEffectiveAt.toISOString(),
    upgradeIssueMonth,
  };
}

function unpaidTierChangeHoldAuditKey(subscriptionId: string, issueMonth: string): string {
  return `yearly_monthly_base_hold:${subscriptionId}:${issueMonth}:${UNPAID_YEARLY_UPGRADE_REASON}`;
}

function longUnpaidTierChangeHoldAuditKey(holdAuditKey: string): string {
  return `${holdAuditKey}:long_hold`;
}

/** Returns the first created_at of each hold audit key recorded for this subscription month. */
async function findUnpaidTierChangeHoldAudits(
  db: Db,
  params: { subscriptionId: string; issueMonth: string }
): Promise<Map<string, string>> {
  const holdAuditKey = unpaidTierChangeHoldAuditKey(params.subscriptionId, params.issueMonth);
  const keys = [holdAuditKey, longUnpaidTierChangeHoldAuditKey(holdAuditKey)];

  const rows = await db
    .select({
      key: kilo_pass_audit_log.idempotency_key,
      createdAt: kilo_pass_audit_log.created_at,
    })
    .from(kilo_pass_audit_log)
    .where(
      and(
        eq(kilo_pass_audit_log.kilo_pass_subscription_id, params.subscriptionId),
        inArray(kilo_pass_audit_log.idempotency_key, keys)
      )
    )
    .orderBy(desc(kilo_pass_audit_log.created_at));

  return new Map(rows.flatMap(row => (row.key ? [[row.key, row.createdAt] as const] : [])));
}

async function recordUnpaidTierChangeHold(
  db: Db,
  params: {
    subscription: DueSubscription;
    runId: string;
    now: dayjs.Dayjs;
    hold: UnpaidTierChangeHold;
    priorHoldAudits: Map<string, string>;
  }
): Promise<void> {
  const { subscription, runId, now, hold, priorHoldAudits } = params;
  const holdAuditKey = unpaidTierChangeHoldAuditKey(subscription.subscriptionId, hold.issueMonth);
  const audit = {
    action: KiloPassAuditLogAction.BaseCreditsIssued,
    result: KiloPassAuditLogResult.SkippedIdempotent,
    kiloUserId: subscription.kiloUserId,
    kiloPassSubscriptionId: subscription.subscriptionId,
    stripeSubscriptionId: subscription.stripeSubscriptionId,
  };
  const payload = {
    kind: 'yearly_monthly_base',
    reason: hold.reason,
    runId,
    issueMonth: hold.issueMonth,
    nextYearlyIssueAt: hold.dueAt,
    rowTier: subscription.tier,
    upgradeId: hold.upgradeId,
    upgradeToTier: hold.upgradeToTier,
    upgradeEffectiveAt: hold.upgradeEffectiveAt,
    upgradeIssueMonth: hold.upgradeIssueMonth,
  };

  const heldSince = priorHoldAudits.get(holdAuditKey);
  if (!heldSince) {
    await appendKiloPassAuditLog(db, { ...audit, idempotencyKey: holdAuditKey, payload });
    return;
  }

  const longHoldAuditKey = longUnpaidTierChangeHoldAuditKey(holdAuditKey);
  const heldSinceUtc = dayjs(new Date(heldSince)).utc();
  if (
    priorHoldAudits.has(longHoldAuditKey) ||
    now.diff(heldSinceUtc, 'hour') < UNPAID_TIER_CHANGE_HOLD_ALERT_AFTER_HOURS
  ) {
    return;
  }

  const heldSinceIso = heldSinceUtc.toISOString();
  await appendKiloPassAuditLog(db, {
    ...audit,
    idempotencyKey: longHoldAuditKey,
    payload: { ...payload, longHold: true, heldSince: heldSinceIso },
  });
  logLongUnpaidTierChangeHold(
    `Kilo Pass yearly base issuance held for over ${UNPAID_TIER_CHANGE_HOLD_ALERT_AFTER_HOURS} hours`,
    {
      kiloPassSubscriptionId: subscription.subscriptionId,
      reason: hold.reason,
      issueMonth: hold.issueMonth,
      heldSince: heldSinceIso,
    }
  );
}

async function issueYearlyCadenceMonthlyBaseOnce(
  tx: DrizzleTransaction,
  params: {
    subscriptionId: string;
    kiloUserId: string;
    tier: KiloPassTier;
    nextYearlyIssueAt: string;
  }
): Promise<{
  issueMonth: string;
  nextYearlyIssueAtNewIso: string;
  issuanceId: string | null;
  issuanceHeaderWasCreated: boolean;
  baseWasIssued: boolean;
  baseCreditTransactionId: string | null;
}> {
  const { subscriptionId, kiloUserId, tier, nextYearlyIssueAt } = params;

  const issueMonth = computeIssueMonth(dayjs(nextYearlyIssueAt).utc());
  const nextYearlyIssueAtNewIso = dayjs(nextYearlyIssueAt).utc().add(1, 'month').toISOString();

  // Use GREATEST() to ensure monotonic advancement - prevents regression under overlapping runs.
  // Persist before the cap check so every step, including a skipped one, leaves the due set.
  await tx
    .update(kilo_pass_subscriptions)
    .set({
      next_yearly_issue_at: sql`GREATEST(${kilo_pass_subscriptions.next_yearly_issue_at}, ${nextYearlyIssueAtNewIso})`,
    })
    .where(eq(kilo_pass_subscriptions.id, subscriptionId));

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
      // All 12 months issued for this yearly period — cursor already advanced above
      return {
        issueMonth,
        nextYearlyIssueAtNewIso: dayjs(nextYearlyIssueAt).utc().add(1, 'month').toISOString(),
        issuanceId: null,
        issuanceHeaderWasCreated: false,
        baseWasIssued: false,
        baseCreditTransactionId: null,
      };
    }
  }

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
  let baseHeldForUnpaidTierChangeCount = 0;
  let nextYearlyIssueAtAdvancedCount = 0;

  for (const subscription of dueSubscriptions) {
    const nextYearlyIssueAt = subscription.nextYearlyIssueAt;
    if (!nextYearlyIssueAt) {
      // Should be impossible due to the `isNotNull()` filter.
      continue;
    }

    const issueMonth = computeIssueMonth(dayjs(nextYearlyIssueAt).utc());
    const priorHoldAudits = await findUnpaidTierChangeHoldAudits(db, {
      subscriptionId: subscription.subscriptionId,
      issueMonth,
    });

    if (priorHoldAudits.size === 0) {
      await appendKiloPassAuditLog(db, {
        action: KiloPassAuditLogAction.YearlyMonthlyBaseCronStarted,
        result: KiloPassAuditLogResult.Success,
        kiloUserId: subscription.kiloUserId,
        kiloPassSubscriptionId: subscription.subscriptionId,
        stripeSubscriptionId: subscription.stripeSubscriptionId,
        payload: {
          scope: 'subscription',
          kind: 'yearly_monthly_base',
          runId,
          issueMonth,
          nextYearlyIssueAt,
        },
      });
    }

    let subscriptionSteps: Awaited<ReturnType<typeof issueYearlyCadenceMonthlyBaseOnce>>[] = [];
    let unpaidTierChangeHold: UnpaidTierChangeHold | null = null;
    let failedDueAt: string | null = null;

    try {
      ({ steps: subscriptionSteps, hold: unpaidTierChangeHold } = await db.transaction(async tx => {
        const steps: Awaited<ReturnType<typeof issueYearlyCadenceMonthlyBaseOnce>>[] = [];
        let stepsForSubscription = 0;
        let dueAt = nextYearlyIssueAt;

        while (dueAt <= nowIso && stepsForSubscription < MAX_CATCHUP_STEPS_PER_SUBSCRIPTION) {
          failedDueAt = dueAt;

          const hold = await findUnpaidYearlyUpgradeHold(tx, { subscription, dueAt });
          if (hold) return { steps, hold };

          const step = await issueYearlyCadenceMonthlyBaseOnce(tx, {
            subscriptionId: subscription.subscriptionId,
            kiloUserId: subscription.kiloUserId,
            tier: subscription.tier,
            nextYearlyIssueAt: dueAt,
          });

          steps.push(step);
          stepsForSubscription += 1;
          dueAt = step.nextYearlyIssueAtNewIso;
        }

        return { steps, hold: null };
      }));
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

    if (unpaidTierChangeHold) {
      baseHeldForUnpaidTierChangeCount += 1;
      console.info(
        JSON.stringify({
          event: 'kilo_pass_yearly_base_held',
          kiloPassSubscriptionId: subscription.subscriptionId,
          runId,
          reason: unpaidTierChangeHold.reason,
          issueMonth: unpaidTierChangeHold.issueMonth,
          upgradeIssueMonth: unpaidTierChangeHold.upgradeIssueMonth,
        })
      );
      await recordUnpaidTierChangeHold(db, {
        subscription,
        runId,
        now,
        hold: unpaidTierChangeHold,
        priorHoldAudits:
          unpaidTierChangeHold.issueMonth === issueMonth
            ? priorHoldAudits
            : await findUnpaidTierChangeHoldAudits(db, {
                subscriptionId: subscription.subscriptionId,
                issueMonth: unpaidTierChangeHold.issueMonth,
              }),
      });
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
      baseHeldForUnpaidTierChangeCount,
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
    baseHeldForUnpaidTierChangeCount,
    nextYearlyIssueAtAdvancedCount,
  };
}
