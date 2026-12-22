import {
  credit_transactions,
  impact_referral_conversions,
  impact_referral_reward_applications,
  impact_referral_rewards,
  kilo_pass_audit_log,
  kilo_pass_issuance_items,
  kilo_pass_issuances,
  kilo_pass_subscriptions,
  kilocode_users,
} from '@kilocode/db/schema';
import type { User } from '@kilocode/db/schema';
import {
  ImpactReferralProduct,
  ImpactReferralRewardKind,
  ImpactReferralRewardStatus,
} from '@kilocode/db/schema-types';
import { KiloPassAuditLogResult } from './enums';
import { KiloPassAuditLogAction } from './enums';
import { KiloPassCadence } from './enums';
import { KiloPassIssuanceItemKind } from './enums';
import { KiloPassIssuanceSource } from './enums';

import type { DrizzleConnection, DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { processTopUp } from '@kilocode/web-shared/lib/credits';
import type { PaidCreditGrant } from '@kilocode/web-shared/lib/paidCreditPolicy';
import { getPaidCreditTerms } from '@kilocode/web-shared/lib/paidCreditPolicy.server';
import { KiloPassPaymentProvider } from './enums';
import {
  grantCreditForCategory,
  type GrantCreditOptions,
} from '@kilocode/web-shared/lib/promotionalCredits';
import { toMicrodollars } from '@kilocode/web-shared/lib/microdollars';
import { and, asc, eq, gt, inArray, isNull, lt, lte, ne, sql } from 'drizzle-orm';

import { computeKiloPassBonusUsd } from '@kilocode/web-shared/lib/kilo-pass/bonus-decision';
import { dayjs } from '@kilocode/web-shared/lib/kilo-pass/dayjs';

export const KILO_PASS_BONUS_LIKE_ITEM_KINDS = [
  KiloPassIssuanceItemKind.Bonus,
  KiloPassIssuanceItemKind.PromoFirstMonth50Pct,
  KiloPassIssuanceItemKind.ReferralBonus,
];

/**
 * Sum audit-linked `kilo-pass-base-upgrade-topup:` credits for one issuance.
 *
 * `kilo_pass_issuance_items` stays immutable at the original cron Base credit amount
 * so history and credit rows match 1:1; callers computing remaining upgrade shortfall
 * or usage-triggered bonus base share this helper so the two cannot drift.
 */
export async function getBaseUpgradeTopUpCentsForIssuance(
  dbOrTx: DrizzleConnection,
  params: {
    subscriptionId: string;
    issuanceId: string;
  }
): Promise<number> {
  const [row] = await dbOrTx
    .select({
      totalMicrodollars: sql<number>`coalesce(sum(${credit_transactions.amount_microdollars}), 0)::float`,
    })
    .from(kilo_pass_audit_log)
    .innerJoin(
      credit_transactions,
      eq(kilo_pass_audit_log.related_credit_transaction_id, credit_transactions.id)
    )
    .where(
      and(
        eq(kilo_pass_audit_log.kilo_pass_subscription_id, params.subscriptionId),
        eq(kilo_pass_audit_log.related_monthly_issuance_id, params.issuanceId),
        eq(kilo_pass_audit_log.action, KiloPassAuditLogAction.BaseCreditsIssued),
        eq(kilo_pass_audit_log.result, KiloPassAuditLogResult.Success),
        sql`starts_with(${credit_transactions.stripe_payment_id}, 'kilo-pass-base-upgrade-topup:')`
      )
    );
  return Math.round((row?.totalMicrodollars ?? 0) / 10_000);
}

async function computeKiloPassBonusExpiryDate(
  tx: DrizzleTransaction,
  params: {
    issuanceId: string;
    subscriptionId: string;
  }
): Promise<Date | null> {
  const issuanceRows = await tx
    .select({ issueMonth: kilo_pass_issuances.issue_month })
    .from(kilo_pass_issuances)
    .where(eq(kilo_pass_issuances.id, params.issuanceId))
    .limit(1);

  const issueMonth = issuanceRows[0]?.issueMonth;
  if (!issueMonth) {
    return null;
  }

  const subscriptionRows = await tx
    .select({
      cadence: kilo_pass_subscriptions.cadence,
      nextYearlyIssueAt: kilo_pass_subscriptions.next_yearly_issue_at,
      startedAt: kilo_pass_subscriptions.started_at,
    })
    .from(kilo_pass_subscriptions)
    .where(eq(kilo_pass_subscriptions.id, params.subscriptionId))
    .limit(1);

  const subscription = subscriptionRows[0];
  if (!subscription) {
    return null;
  }

  if (subscription.cadence === KiloPassCadence.Yearly) {
    const nextYearlyIssueAt = subscription.nextYearlyIssueAt;
    if (nextYearlyIssueAt != null) {
      const parsed = dayjs(nextYearlyIssueAt).utc();
      if (parsed.isValid()) {
        // For yearly cadence, monthly bonus periods are anchored to the subscription schedule.
        // `next_yearly_issue_at` represents the end of the current subscription-month period.
        return parsed.toDate();
      }
    }
  }

  if (subscription.cadence === KiloPassCadence.Monthly) {
    const startedAt = subscription.startedAt;
    if (!startedAt) {
      return null;
    }

    const startedAtUtc = dayjs(startedAt).utc();
    if (!startedAtUtc.isValid()) {
      return null;
    }

    const issueMonthStartUtc = dayjs(`${issueMonth}T00:00:00.000Z`).utc();
    if (!issueMonthStartUtc.isValid()) {
      return null;
    }

    const startedAtMonthStartUtc = startedAtUtc.startOf('month');
    const monthOffset = issueMonthStartUtc.diff(startedAtMonthStartUtc, 'month');

    if (monthOffset < 0) {
      return null;
    }

    // For monthly cadence, bonus credits expire at the next Stripe billing boundary.
    // We approximate the billing boundary by anchoring to `started_at` and advancing by whole months.
    const currentPeriodStartUtc = startedAtUtc.add(monthOffset, 'month');
    const currentPeriodEndUtc = currentPeriodStartUtc.add(1, 'month');
    return currentPeriodEndUtc.toDate();
  }

  return null;
}

type AppendKiloPassAuditLogParams = {
  action: KiloPassAuditLogAction;
  result: KiloPassAuditLogResult;
  kiloUserId?: string | null;
  kiloPassSubscriptionId?: string | null;
  idempotencyKey?: string | null;
  stripeEventId?: string | null;
  stripeInvoiceId?: string | null;
  stripeSubscriptionId?: string | null;
  relatedCreditTransactionId?: string | null;
  relatedMonthlyIssuanceId?: string | null;
  payload?: Record<string, unknown>;
};

export async function appendKiloPassAuditLog(
  db: DrizzleConnection,
  params: AppendKiloPassAuditLogParams
): Promise<void> {
  const {
    action,
    result,
    kiloUserId,
    kiloPassSubscriptionId,
    idempotencyKey,
    stripeEventId,
    stripeInvoiceId,
    stripeSubscriptionId,
    relatedCreditTransactionId,
    relatedMonthlyIssuanceId,
    payload,
  } = params;

  await db.insert(kilo_pass_audit_log).values({
    action,
    result,
    kilo_user_id: kiloUserId ?? null,
    kilo_pass_subscription_id: kiloPassSubscriptionId ?? null,
    idempotency_key: idempotencyKey ?? null,
    stripe_event_id: stripeEventId ?? null,
    stripe_invoice_id: stripeInvoiceId ?? null,
    stripe_subscription_id: stripeSubscriptionId ?? null,
    related_credit_transaction_id: relatedCreditTransactionId ?? null,
    related_monthly_issuance_id: relatedMonthlyIssuanceId ?? null,
    payload_json: payload ?? {},
  });
}

export async function createOrGetIssuanceHeader(
  tx: DrizzleTransaction,
  params: {
    subscriptionId: string;
    issueMonth: string;
    source: KiloPassIssuanceSource;
    stripeInvoiceId?: string | null;
  }
): Promise<{ issuanceId: string; wasCreated: boolean }> {
  const { subscriptionId, issueMonth, source, stripeInvoiceId } = params;

  const insertResult = await tx
    .insert(kilo_pass_issuances)
    .values({
      kilo_pass_subscription_id: subscriptionId,
      issue_month: issueMonth,
      source,
      stripe_invoice_id: stripeInvoiceId ?? null,
    })
    .onConflictDoNothing()
    .returning({ issuanceId: kilo_pass_issuances.id });

  const insertedIssuanceId = insertResult[0]?.issuanceId;
  if (insertedIssuanceId) {
    return { issuanceId: insertedIssuanceId, wasCreated: true };
  }

  if (stripeInvoiceId) {
    const byInvoice = await tx
      .select({
        issuanceId: kilo_pass_issuances.id,
        subscriptionId: kilo_pass_issuances.kilo_pass_subscription_id,
        issueMonth: kilo_pass_issuances.issue_month,
      })
      .from(kilo_pass_issuances)
      .where(eq(kilo_pass_issuances.stripe_invoice_id, stripeInvoiceId))
      .limit(1);

    const existing = byInvoice[0];
    if (existing) {
      if (existing.subscriptionId !== subscriptionId || existing.issueMonth !== issueMonth) {
        throw new Error(
          `createOrGetIssuanceHeader: stripeInvoiceId=${stripeInvoiceId} already exists for subscriptionId=${existing.subscriptionId} issueMonth=${existing.issueMonth}, but was requested for subscriptionId=${subscriptionId} issueMonth=${issueMonth}`
        );
      }

      return { issuanceId: existing.issuanceId, wasCreated: false };
    }
  }

  const bySubscriptionMonth = await tx
    .select({
      issuanceId: kilo_pass_issuances.id,
      source: kilo_pass_issuances.source,
      stripeInvoiceId: kilo_pass_issuances.stripe_invoice_id,
    })
    .from(kilo_pass_issuances)
    .where(
      and(
        eq(kilo_pass_issuances.kilo_pass_subscription_id, subscriptionId),
        eq(kilo_pass_issuances.issue_month, issueMonth)
      )
    )
    .for('update')
    .limit(1);

  const existingBySubMonth = bySubscriptionMonth[0];
  if (existingBySubMonth) {
    if (
      source === KiloPassIssuanceSource.StripeInvoice &&
      stripeInvoiceId &&
      existingBySubMonth.source === KiloPassIssuanceSource.Cron &&
      existingBySubMonth.stripeInvoiceId === null
    ) {
      await tx
        .update(kilo_pass_issuances)
        .set({
          source: KiloPassIssuanceSource.StripeInvoice,
          stripe_invoice_id: stripeInvoiceId,
        })
        .where(
          and(
            eq(kilo_pass_issuances.id, existingBySubMonth.issuanceId),
            eq(kilo_pass_issuances.source, KiloPassIssuanceSource.Cron),
            isNull(kilo_pass_issuances.stripe_invoice_id)
          )
        );
    }

    return { issuanceId: existingBySubMonth.issuanceId, wasCreated: false };
  }

  throw new Error(
    `createOrGetIssuanceHeader: issuance not found after conflict for subscriptionId=${subscriptionId} issueMonth=${issueMonth}`
  );
}

function roundUsdToCents(usd: number): number {
  return Math.round(usd * 100);
}

function centsToUsd(cents: number): number {
  return cents / 100;
}

async function lockIssuanceRow(tx: DrizzleTransaction, issuanceId: string): Promise<void> {
  const lockRows = await tx
    .select({ issuanceId: kilo_pass_issuances.id })
    .from(kilo_pass_issuances)
    .where(eq(kilo_pass_issuances.id, issuanceId))
    .for('update')
    .limit(1);

  if (lockRows.length === 0) {
    throw new Error(`Issuance not found: ${issuanceId}`);
  }
}

export { lockIssuanceRow };

async function getExistingIssuanceItem(
  tx: DrizzleTransaction,
  params: {
    issuanceId: string;
    kind: KiloPassIssuanceItemKind;
  }
): Promise<{
  issuanceItemId: string;
  creditTransactionId: string;
} | null> {
  const { issuanceId, kind } = params;
  const rows = await tx
    .select({
      issuanceItemId: kilo_pass_issuance_items.id,
      creditTransactionId: kilo_pass_issuance_items.credit_transaction_id,
    })
    .from(kilo_pass_issuance_items)
    .where(
      and(
        eq(kilo_pass_issuance_items.kilo_pass_issuance_id, issuanceId),
        eq(kilo_pass_issuance_items.kind, kind)
      )
    )
    .limit(1);

  const row = rows[0];
  if (!row) return null;
  return row;
}

async function getUserForCreditMutations(
  tx: DrizzleTransaction,
  kiloUserId: string
): Promise<User> {
  const rows = await tx
    .select()
    .from(kilocode_users)
    .where(eq(kilocode_users.id, kiloUserId))
    .limit(1);
  const user = rows[0];
  if (!user) {
    throw new Error(`User not found: ${kiloUserId}`);
  }
  return user;
}

export type IssueCreditResult = {
  wasIssued: boolean;
  issuanceItemId: string | null;
  creditTransactionId: string | null;
  amountUsd: number;
  amountMicrodollars: number;
};

export async function issueBaseCreditsForIssuance(
  tx: DrizzleTransaction,
  params: {
    issuanceId: string;
    subscriptionId: string;
    kiloUserId: string;
    amountUsd: number;
    /**
     * The Stripe Invoice ID here is used as the Stripe Payment ID for `processTopUp`.
     * Even though it isn't a payment ID, it's good enough because it's guaranteed to be unique.
     */
    stripeInvoiceId?: string | null;
    providerPaymentId?: string | null;
    description: string;
    paidCredit?: PaidCreditGrant;
    issuedAt?: Date | string;
  }
): Promise<IssueCreditResult> {
  const {
    issuanceId,
    subscriptionId,
    kiloUserId,
    amountUsd,
    stripeInvoiceId,
    providerPaymentId,
    description,
  } = params;
  const creditPaymentId = stripeInvoiceId ?? providerPaymentId;
  if (!creditPaymentId) {
    throw new Error('issueBaseCreditsForIssuance requires a payment id');
  }

  await lockIssuanceRow(tx, issuanceId);

  const existing = await getExistingIssuanceItem(tx, {
    issuanceId,
    kind: KiloPassIssuanceItemKind.Base,
  });

  if (existing) {
    await appendKiloPassAuditLog(tx, {
      action: KiloPassAuditLogAction.BaseCreditsIssued,
      result: KiloPassAuditLogResult.SkippedIdempotent,
      kiloUserId,
      kiloPassSubscriptionId: subscriptionId,
      stripeInvoiceId: stripeInvoiceId ?? null,
      relatedCreditTransactionId: existing.creditTransactionId,
      relatedMonthlyIssuanceId: issuanceId,
      payload: { reason: 'issuance_item_already_exists', kind: KiloPassIssuanceItemKind.Base },
    });

    return {
      wasIssued: false,
      issuanceItemId: existing.issuanceItemId,
      creditTransactionId: existing.creditTransactionId,
      amountUsd,
      amountMicrodollars: 0,
    };
  }

  const user = await getUserForCreditMutations(tx, kiloUserId);
  const originalBaselineMicrodollarsUsed = user.microdollars_used;
  const amountCents = roundUsdToCents(amountUsd);
  const amountMicrodollars = toMicrodollars(centsToUsd(amountCents));
  const subscription = await tx.query.kilo_pass_subscriptions.findFirst({
    where: eq(kilo_pass_subscriptions.id, subscriptionId),
  });
  const issuance = await tx.query.kilo_pass_issuances.findFirst({
    where: eq(kilo_pass_issuances.id, issuanceId),
  });
  if (!subscription || !issuance) throw new Error('Pass issuance context is missing');
  const [termCredit] = params.paidCredit
    ? []
    : await tx
        .select({
          policy: credit_transactions.paid_credit_policy,
          stripePaymentId: credit_transactions.stripe_payment_id,
          issueMonth: kilo_pass_issuances.issue_month,
          issuanceCreatedAt: kilo_pass_issuances.created_at,
          stripeInvoiceId: kilo_pass_issuances.stripe_invoice_id,
        })
        .from(kilo_pass_issuances)
        .innerJoin(
          kilo_pass_issuance_items,
          eq(kilo_pass_issuance_items.kilo_pass_issuance_id, kilo_pass_issuances.id)
        )
        .innerJoin(
          credit_transactions,
          eq(credit_transactions.id, kilo_pass_issuance_items.credit_transaction_id)
        )
        .where(
          and(
            eq(kilo_pass_issuances.kilo_pass_subscription_id, subscriptionId),
            eq(kilo_pass_issuances.source, KiloPassIssuanceSource.StripeInvoice),
            lte(kilo_pass_issuances.issue_month, issuance.issue_month),
            eq(kilo_pass_issuance_items.kind, KiloPassIssuanceItemKind.Base)
          )
        )
        .orderBy(sql`${kilo_pass_issuances.issue_month} DESC`)
        .limit(1);

  // If the latest `stripe_invoice` header was promoted from a raced `cron` issuance
  // (its Base credit_transaction has a `kilo-pass-yearly-base:` payment ID), honor any
  // explicit upgrade top-up transaction's policy; only when no top-up row exists (e.g.
  // backfill-promoted historical headers), derive policy from the actual invoice-handled
  // or header timestamp rather than the first of the issuance month.
  let inheritedTermPolicy: 'legacy' | 'one_year' =
    termCredit?.policy === 'one_year' ? 'one_year' : 'legacy';
  if (
    !params.paidCredit &&
    termCredit &&
    inheritedTermPolicy !== 'one_year' &&
    termCredit.stripePaymentId?.startsWith('kilo-pass-yearly-base:')
  ) {
    let foundExplicitTopUp = false;
    if (termCredit.stripeInvoiceId) {
      const [topUpCredit] = await tx
        .select({ policy: credit_transactions.paid_credit_policy })
        .from(credit_transactions)
        .where(
          and(
            eq(credit_transactions.kilo_user_id, kiloUserId),
            eq(
              credit_transactions.stripe_payment_id,
              `kilo-pass-base-upgrade-topup:${termCredit.stripeInvoiceId}:${termCredit.issueMonth}`
            )
          )
        )
        .limit(1);
      if (topUpCredit) {
        foundExplicitTopUp = true;
        inheritedTermPolicy = topUpCredit.policy === 'one_year' ? 'one_year' : 'legacy';
      }
    }
    if (!foundExplicitTopUp) {
      let resolvedFromAudit: 'legacy' | 'one_year' | null = null;
      let termTimestamp = termCredit.issuanceCreatedAt;
      if (termCredit.stripeInvoiceId) {
        const [handledAudit] = await tx
          .select({ payload: kilo_pass_audit_log.payload_json })
          .from(kilo_pass_audit_log)
          .where(
            and(
              eq(kilo_pass_audit_log.kilo_pass_subscription_id, subscriptionId),
              eq(kilo_pass_audit_log.stripe_invoice_id, termCredit.stripeInvoiceId),
              eq(kilo_pass_audit_log.action, KiloPassAuditLogAction.KiloPassInvoicePaidHandled),
              eq(kilo_pass_audit_log.result, KiloPassAuditLogResult.Success)
            )
          )
          .orderBy(asc(kilo_pass_audit_log.created_at))
          .limit(1);
        const payload = handledAudit?.payload;
        if (payload?.paidCreditTerms === 'one_year' || payload?.paidCreditTerms === 'legacy') {
          resolvedFromAudit = payload.paidCreditTerms;
        } else if (typeof payload?.purchasedAt === 'string') {
          termTimestamp = payload.purchasedAt;
        }
      }
      inheritedTermPolicy =
        resolvedFromAudit ??
        (getPaidCreditTerms('pass', termTimestamp) === 'one_year' ? 'one_year' : 'legacy');
    }
  }

  const paidCredit: PaidCreditGrant = params.paidCredit ?? {
    source: subscription.payment_provider === KiloPassPaymentProvider.AppStore ? 'apple' : 'pass',
    purchasedAt: subscription.started_at ?? issuance.created_at,
    issuedAt: params.issuedAt ?? issuance.created_at,
    terms: inheritedTermPolicy,
  };

  // Use processTopUp() as the canonical way to create paid credits, while keeping
  // Kilo Pass issuance atomic by executing on the same transaction.
  const attemptedCreditTransactionId = crypto.randomUUID();
  const topUpOk = await processTopUp(
    user,
    amountCents,
    {
      type: 'stripe',
      stripe_payment_id: creditPaymentId,
    },
    {
      dbOrTx: tx,
      creditTransactionId: attemptedCreditTransactionId,
      creditDescription: description,
      skipPostTopUpFreeStuff: true,
      paidCredit,
    }
  );

  const creditTransactionId = topUpOk
    ? attemptedCreditTransactionId
    : (
        await tx
          .select({ id: credit_transactions.id })
          .from(credit_transactions)
          .where(eq(credit_transactions.stripe_payment_id, creditPaymentId))
          .limit(1)
      )[0]?.id;

  if (!creditTransactionId) {
    throw new Error(
      `processTopUp returned ok=${topUpOk} but no credit_transactions row exists (stripe_payment_id=${creditPaymentId})`
    );
  }

  const issuanceItemInsert = await tx
    .insert(kilo_pass_issuance_items)
    .values({
      kilo_pass_issuance_id: issuanceId,
      kind: KiloPassIssuanceItemKind.Base,
      credit_transaction_id: creditTransactionId,
      amount_usd: centsToUsd(amountCents),
      bonus_percent_applied: null,
    })
    .returning({ issuanceItemId: kilo_pass_issuance_items.id });

  const issuanceItemId = issuanceItemInsert[0]?.issuanceItemId;
  if (!issuanceItemId) {
    throw new Error('Failed to insert issuance item for base credits');
  }

  await appendKiloPassAuditLog(tx, {
    action: KiloPassAuditLogAction.BaseCreditsIssued,
    result: topUpOk ? KiloPassAuditLogResult.Success : KiloPassAuditLogResult.SkippedIdempotent,
    kiloUserId,
    kiloPassSubscriptionId: subscriptionId,
    stripeInvoiceId: stripeInvoiceId ?? null,
    relatedCreditTransactionId: creditTransactionId,
    relatedMonthlyIssuanceId: issuanceId,
    payload: {
      kind: KiloPassIssuanceItemKind.Base,
      amountUsd: centsToUsd(amountCents),
      stripeInvoiceId: stripeInvoiceId ?? null,
      providerPaymentId: providerPaymentId ?? null,
      originalBaselineMicrodollarsUsed,
    },
  });

  return {
    wasIssued: topUpOk,
    issuanceItemId,
    creditTransactionId,
    amountUsd: centsToUsd(amountCents),
    amountMicrodollars: topUpOk ? amountMicrodollars : 0,
  };
}

async function getExistingBonusLikeIssuanceItem(
  tx: DrizzleTransaction,
  params: { issuanceId: string }
): Promise<{
  issuanceItemId: string;
  creditTransactionId: string;
  kind: KiloPassIssuanceItemKind;
} | null> {
  const rows = await tx
    .select({
      issuanceItemId: kilo_pass_issuance_items.id,
      creditTransactionId: kilo_pass_issuance_items.credit_transaction_id,
      kind: kilo_pass_issuance_items.kind,
    })
    .from(kilo_pass_issuance_items)
    .where(
      and(
        eq(kilo_pass_issuance_items.kilo_pass_issuance_id, params.issuanceId),
        inArray(kilo_pass_issuance_items.kind, KILO_PASS_BONUS_LIKE_ITEM_KINDS)
      )
    )
    .limit(1);

  return rows[0] ?? null;
}

export type KiloPassReferralBonusApplicationResult = IssueCreditResult & {
  rewardId: string | null;
  expiredRewardIds: string[];
};

export async function applyPendingKiloPassReferralBonusForIssuance(
  tx: DrizzleTransaction,
  params: {
    issuanceId: string;
    subscriptionId: string;
    kiloUserId: string;
    stripeInvoiceId?: string | null;
    /** The issuance pays the welcome promo, so pending referral rewards wait for a later issuance. */
    deferForWelcomePromo?: boolean;
  }
): Promise<KiloPassReferralBonusApplicationResult> {
  const { issuanceId, subscriptionId, kiloUserId, stripeInvoiceId, deferForWelcomePromo } = params;

  await lockIssuanceRow(tx, issuanceId);

  const issuanceRows = await tx
    .select({
      issueMonth: kilo_pass_issuances.issue_month,
      stripeInvoiceId: kilo_pass_issuances.stripe_invoice_id,
      createdAt: kilo_pass_issuances.created_at,
    })
    .from(kilo_pass_issuances)
    .where(eq(kilo_pass_issuances.id, issuanceId))
    .limit(1);

  const issuance = issuanceRows[0];
  if (!issuance) {
    throw new Error(`Issuance not found: ${issuanceId}`);
  }

  const applicationCutoff = issuance.createdAt;
  const sourcePaymentId = stripeInvoiceId ?? issuance.stripeInvoiceId;

  const expiredRewards = await tx
    .update(impact_referral_rewards)
    .set({
      status: ImpactReferralRewardStatus.Expired,
      reversed_at: applicationCutoff,
      review_reason: 'expired_before_kilo_pass_referral_bonus_application',
    })
    .where(
      and(
        eq(impact_referral_rewards.product, ImpactReferralProduct.KiloPass),
        eq(impact_referral_rewards.reward_kind, ImpactReferralRewardKind.KiloPassBonus),
        eq(impact_referral_rewards.beneficiary_user_id, kiloUserId),
        inArray(impact_referral_rewards.status, [
          ImpactReferralRewardStatus.Pending,
          ImpactReferralRewardStatus.Earned,
        ]),
        sql`${impact_referral_rewards.expires_at} IS NOT NULL`,
        lte(impact_referral_rewards.expires_at, applicationCutoff),
        isNull(impact_referral_rewards.applied_at),
        isNull(impact_referral_rewards.consumed_kilo_pass_issuance_id)
      )
    )
    .returning({ id: impact_referral_rewards.id });

  const existingBonusLikeItem = await getExistingBonusLikeIssuanceItem(tx, { issuanceId });
  if (existingBonusLikeItem) {
    return {
      wasIssued: false,
      rewardId: null,
      expiredRewardIds: expiredRewards.map(reward => reward.id),
      issuanceItemId: existingBonusLikeItem.issuanceItemId,
      creditTransactionId: existingBonusLikeItem.creditTransactionId,
      amountUsd: 0,
      amountMicrodollars: 0,
    };
  }

  if (deferForWelcomePromo) {
    return {
      wasIssued: false,
      rewardId: null,
      expiredRewardIds: expiredRewards.map(reward => reward.id),
      issuanceItemId: null,
      creditTransactionId: null,
      amountUsd: 0,
      amountMicrodollars: 0,
    };
  }

  const rewardRows = await tx
    .select({
      id: impact_referral_rewards.id,
      rewardAmountUsd: impact_referral_rewards.reward_amount_usd,
      rewardPercent: impact_referral_rewards.reward_percent,
      sourcePaymentId: impact_referral_conversions.source_payment_id,
    })
    .from(impact_referral_rewards)
    .innerJoin(
      impact_referral_conversions,
      eq(impact_referral_conversions.id, impact_referral_rewards.conversion_id)
    )
    .where(
      and(
        eq(impact_referral_rewards.product, ImpactReferralProduct.KiloPass),
        eq(impact_referral_rewards.reward_kind, ImpactReferralRewardKind.KiloPassBonus),
        eq(impact_referral_rewards.beneficiary_user_id, kiloUserId),
        inArray(impact_referral_rewards.status, [
          ImpactReferralRewardStatus.Pending,
          ImpactReferralRewardStatus.Earned,
        ]),
        isNull(impact_referral_rewards.applied_at),
        isNull(impact_referral_rewards.consumed_kilo_pass_issuance_id),
        lt(impact_referral_rewards.earned_at, applicationCutoff),
        gt(impact_referral_rewards.expires_at, applicationCutoff),
        sourcePaymentId
          ? ne(impact_referral_conversions.source_payment_id, sourcePaymentId)
          : undefined
      )
    )
    .orderBy(asc(impact_referral_rewards.earned_at), asc(impact_referral_rewards.created_at))
    .for('update')
    .limit(1);

  const reward = rewardRows[0];
  if (!reward || reward.rewardAmountUsd == null) {
    return {
      wasIssued: false,
      rewardId: null,
      expiredRewardIds: expiredRewards.map(expiredReward => expiredReward.id),
      issuanceItemId: null,
      creditTransactionId: null,
      amountUsd: 0,
      amountMicrodollars: 0,
    };
  }

  const user = await getUserForCreditMutations(tx, kiloUserId);
  const rewardCents = roundUsdToCents(reward.rewardAmountUsd);
  const rewardAmountUsd = centsToUsd(rewardCents);
  const rewardAmountMicrodollars = toMicrodollars(rewardAmountUsd);
  const bonusPercentApplied = reward.rewardPercent ?? 0.5;

  const creditExpiryDate = await computeKiloPassBonusExpiryDate(tx, {
    issuanceId,
    subscriptionId,
  });

  const creditCategory = 'kilo-pass-bonus';
  const grantResult = await grantCreditForCategory(user, {
    credit_category: creditCategory,
    counts_as_selfservice: false,
    amount_usd: rewardAmountUsd,
    description: `Kilo Pass referral bonus (${issuance.issueMonth})`,
    credit_expiry_date: creditExpiryDate ?? undefined,
    dbOrTx: tx,
  });
  if (!grantResult.success) {
    throw new Error(`Failed to grant Kilo Pass referral bonus credits: ${grantResult.message}`);
  }

  const creditTransactionId = grantResult.credit_transaction_id;
  const issuanceItemInsert = await tx
    .insert(kilo_pass_issuance_items)
    .values({
      kilo_pass_issuance_id: issuanceId,
      kind: KiloPassIssuanceItemKind.ReferralBonus,
      credit_transaction_id: creditTransactionId,
      amount_usd: rewardAmountUsd,
      bonus_percent_applied: bonusPercentApplied,
    })
    .returning({ issuanceItemId: kilo_pass_issuance_items.id });

  const issuanceItemId = issuanceItemInsert[0]?.issuanceItemId;
  if (!issuanceItemId) {
    throw new Error('Failed to insert issuance item for referral bonus credits');
  }

  const appliedAt = new Date().toISOString();
  const appliedRows = await tx
    .update(impact_referral_rewards)
    .set({
      status: ImpactReferralRewardStatus.Applied,
      applies_to_kilo_pass_subscription_id: subscriptionId,
      consumed_kilo_pass_issuance_id: issuanceId,
      consumed_kilo_pass_issuance_item_id: issuanceItemId,
      applied_at: appliedAt,
      review_reason: null,
    })
    .where(
      and(
        eq(impact_referral_rewards.id, reward.id),
        inArray(impact_referral_rewards.status, [
          ImpactReferralRewardStatus.Pending,
          ImpactReferralRewardStatus.Earned,
        ]),
        isNull(impact_referral_rewards.applied_at),
        isNull(impact_referral_rewards.consumed_kilo_pass_issuance_id)
      )
    )
    .returning({ id: impact_referral_rewards.id });

  if (!appliedRows[0]) {
    throw new Error(`Failed to mark Kilo Pass referral reward applied: ${reward.id}`);
  }

  const existingApplication = await tx.query.impact_referral_reward_applications.findFirst({
    columns: { id: true },
    where: eq(impact_referral_reward_applications.reward_id, reward.id),
  });

  if (!existingApplication) {
    const issueMonthStart = `${issuance.issueMonth}T00:00:00.000Z`;
    await tx.insert(impact_referral_reward_applications).values({
      product: ImpactReferralProduct.KiloPass,
      reward_id: reward.id,
      beneficiary_user_id: kiloUserId,
      subscription_id: subscriptionId,
      previous_renewal_boundary: issueMonthStart,
      new_renewal_boundary: creditExpiryDate?.toISOString() ?? issueMonthStart,
      local_operation_id: creditTransactionId,
      stripe_operation_id: sourcePaymentId ?? null,
      applied_at: appliedAt,
    });
  }

  await appendKiloPassAuditLog(tx, {
    action: KiloPassAuditLogAction.BonusCreditsIssued,
    result: KiloPassAuditLogResult.Success,
    kiloUserId,
    kiloPassSubscriptionId: subscriptionId,
    stripeInvoiceId: sourcePaymentId ?? null,
    relatedCreditTransactionId: creditTransactionId,
    relatedMonthlyIssuanceId: issuanceId,
    payload: {
      kind: KiloPassIssuanceItemKind.ReferralBonus,
      rewardId: reward.id,
      bonusPercentApplied,
      bonusAmountUsd: rewardAmountUsd,
      creditCategory,
    },
  });

  return {
    wasIssued: true,
    rewardId: reward.id,
    expiredRewardIds: expiredRewards.map(expiredReward => expiredReward.id),
    issuanceItemId,
    creditTransactionId,
    amountUsd: rewardAmountUsd,
    amountMicrodollars: rewardAmountMicrodollars,
  };
}

export async function issueBonusCreditsForIssuance(
  tx: DrizzleTransaction,
  params: {
    issuanceId: string;
    subscriptionId: string;
    kiloUserId: string;
    baseAmountUsd: number;
    bonusPercentApplied: number;
    stripeInvoiceId?: string | null;
    description: string;
    auditPayload?: Record<string, unknown>;
  }
): Promise<IssueCreditResult> {
  const {
    issuanceId,
    subscriptionId,
    kiloUserId,
    baseAmountUsd,
    bonusPercentApplied,
    stripeInvoiceId,
    description,
    auditPayload,
  } = params;

  const withAuditPayload = (payload: Record<string, unknown>): Record<string, unknown> => {
    if (!auditPayload) return payload;

    return {
      ...payload,
      ...auditPayload,
    };
  };

  await lockIssuanceRow(tx, issuanceId);

  const existing = await getExistingIssuanceItem(tx, {
    issuanceId,
    kind: KiloPassIssuanceItemKind.Bonus,
  });

  if (existing) {
    await appendKiloPassAuditLog(tx, {
      action: KiloPassAuditLogAction.BonusCreditsSkippedIdempotent,
      result: KiloPassAuditLogResult.SkippedIdempotent,
      kiloUserId,
      kiloPassSubscriptionId: subscriptionId,
      stripeInvoiceId: stripeInvoiceId ?? null,
      relatedCreditTransactionId: existing.creditTransactionId,
      relatedMonthlyIssuanceId: issuanceId,
      payload: withAuditPayload({
        reason: 'issuance_item_already_exists',
        kind: KiloPassIssuanceItemKind.Bonus,
      }),
    });

    return {
      wasIssued: false,
      issuanceItemId: existing.issuanceItemId,
      creditTransactionId: existing.creditTransactionId,
      amountUsd: 0,
      amountMicrodollars: 0,
    };
  }

  const existingPromo = await getExistingIssuanceItem(tx, {
    issuanceId,
    kind: KiloPassIssuanceItemKind.PromoFirstMonth50Pct,
  });

  if (existingPromo) {
    await appendKiloPassAuditLog(tx, {
      action: KiloPassAuditLogAction.BonusCreditsSkippedIdempotent,
      result: KiloPassAuditLogResult.SkippedIdempotent,
      kiloUserId,
      kiloPassSubscriptionId: subscriptionId,
      stripeInvoiceId: stripeInvoiceId ?? null,
      relatedMonthlyIssuanceId: issuanceId,
      payload: withAuditPayload({
        reason: 'existing_promo_item',
        promoIssuanceItemId: existingPromo.issuanceItemId,
      }),
    });

    return {
      wasIssued: false,
      issuanceItemId: null,
      creditTransactionId: null,
      amountUsd: 0,
      amountMicrodollars: 0,
    };
  }

  const existingReferralBonus = await getExistingIssuanceItem(tx, {
    issuanceId,
    kind: KiloPassIssuanceItemKind.ReferralBonus,
  });

  if (existingReferralBonus) {
    await appendKiloPassAuditLog(tx, {
      action: KiloPassAuditLogAction.BonusCreditsSkippedIdempotent,
      result: KiloPassAuditLogResult.SkippedIdempotent,
      kiloUserId,
      kiloPassSubscriptionId: subscriptionId,
      stripeInvoiceId: stripeInvoiceId ?? null,
      relatedMonthlyIssuanceId: issuanceId,
      payload: withAuditPayload({
        reason: 'existing_referral_bonus_item',
        referralBonusIssuanceItemId: existingReferralBonus.issuanceItemId,
      }),
    });

    return {
      wasIssued: false,
      issuanceItemId: null,
      creditTransactionId: null,
      amountUsd: 0,
      amountMicrodollars: 0,
    };
  }

  const user = await getUserForCreditMutations(tx, kiloUserId);
  const baseCents = roundUsdToCents(baseAmountUsd);
  const bonusUsd = computeKiloPassBonusUsd({ baseAmountUsd, bonusPercentApplied });
  const bonusMicrodollars = toMicrodollars(bonusUsd);

  const creditExpiryDate = await computeKiloPassBonusExpiryDate(tx, {
    issuanceId,
    subscriptionId,
  });

  const creditCategory = 'kilo-pass-bonus';
  const options = {
    credit_category: creditCategory,
    counts_as_selfservice: false,
    amount_usd: bonusUsd,
    description,
    credit_expiry_date: creditExpiryDate ?? undefined,
    dbOrTx: tx,
  } satisfies GrantCreditOptions;

  const grantResult = await grantCreditForCategory(user, options);
  if (!grantResult.success) {
    throw new Error(`Failed to grant bonus credits: ${grantResult.message}`);
  }

  const creditTransactionId = grantResult.credit_transaction_id;

  const issuanceItemInsert = await tx
    .insert(kilo_pass_issuance_items)
    .values({
      kilo_pass_issuance_id: issuanceId,
      kind: KiloPassIssuanceItemKind.Bonus,
      credit_transaction_id: creditTransactionId,
      amount_usd: bonusUsd,
      bonus_percent_applied: bonusPercentApplied,
    })
    .returning({ issuanceItemId: kilo_pass_issuance_items.id });

  const issuanceItemId = issuanceItemInsert[0]?.issuanceItemId;
  if (!issuanceItemId) {
    throw new Error('Failed to insert issuance item for bonus credits');
  }

  await appendKiloPassAuditLog(tx, {
    action: KiloPassAuditLogAction.BonusCreditsIssued,
    result: KiloPassAuditLogResult.Success,
    kiloUserId,
    kiloPassSubscriptionId: subscriptionId,
    stripeInvoiceId: stripeInvoiceId ?? null,
    relatedCreditTransactionId: creditTransactionId,
    relatedMonthlyIssuanceId: issuanceId,
    payload: withAuditPayload({
      kind: KiloPassIssuanceItemKind.Bonus,
      baseAmountUsd: centsToUsd(baseCents),
      bonusPercentApplied,
      bonusAmountUsd: bonusUsd,
      creditCategory,
    }),
  });

  return {
    wasIssued: true,
    issuanceItemId,
    creditTransactionId,
    amountUsd: bonusUsd,
    amountMicrodollars: bonusMicrodollars,
  };
}
