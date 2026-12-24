import { credit_transactions, transactional_email_log } from '@kilocode/db/schema';

import type { User } from '@kilocode/db/schema';
import { kilocode_users } from '@kilocode/db/schema';
import { db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { and, sql, eq } from 'drizzle-orm';
import { captureException } from '@sentry/nextjs';
import Stripe from 'stripe';
import { after } from 'next/server';
import { processFirstTopupBonus } from '@kilocode/web-shared/lib/firstTopupBonus';
import { grantCreditForCategory } from '@kilocode/web-shared/lib/promotionalCredits';
import { IS_IN_AUTOMATED_TEST } from '@kilocode/web-shared/lib/config.server';
import { sendCreditsTopUpEmail } from '@kilocode/web-shared/lib/email';
import { getStripeClient } from '@kilocode/web-shared/lib/stripe-client';
import {
  resolvePaidCreditPolicy,
  type PaidCreditGrant,
} from '@kilocode/web-shared/lib/paidCreditPolicy';
import { reconcileCreditExpirationsInTransaction } from '@kilocode/db/credit-expiration';
import { recordRefundDebtRepayment } from '@kilocode/db/credit-refund-repayments';

export type StripeConfig = { type: 'stripe'; stripe_payment_id: string };

type ProcessTopUpOptions = {
  paidCredit?: PaidCreditGrant;
  /** If true, this is a native auto top-up (not Orb) */
  isAutoTopUp?: boolean;

  /** Observed service fee in minor units. Omitted or 0 hides the email fee row. */
  serviceFeeCents?: number;

  /** Gross amount paid in minor units, including fee and tax when present. */
  grossPaidCents?: number;

  /** Credits granted in minor units. Defaults to the trusted principal. */
  creditsCents?: number;

  /**
   * Optional transaction handle.
   *
   * When provided, all DB writes are executed on this transaction.
   */
  dbOrTx?: DrizzleTransaction;

  /**
   * Override the credit transaction description.
   *
   * Useful for non-user-initiated credits (e.g. Kilo Pass).
   */
  creditDescription?: string;

  /**
   * Provide a precomputed credit transaction id.
   *
   * This enables downstream logic to reference the id without requiring
   * the credit_transactions insert to return it.
   */
  creditTransactionId?: string;

  /**
   * If true, skip any bonus processing (first top-up bonus, auto-top-up promo, etc).
   *
   * This is required for flows where `processTopUp()` is used as a generic
   * "create a paid credit transaction" primitive.
   */
  skipPostTopUpFreeStuff?: boolean;

  /**
   * Runs at the start of the transaction that inserts the credit transaction,
   * before the owner row lock taken by credit expiration reconciliation. Use it
   * to acquire related row locks in the same order as other transactions that
   * update the same rows.
   */
  beforeCreditTransaction?: (tx: DrizzleTransaction) => Promise<void>;

  /**
   * Runs inside the transaction that inserts the credit transaction, and only
   * when a new row is inserted. Throwing rolls back the credit insert and
   * balance update.
   */
  onCreditTransactionInserted?: (tx: DrizzleTransaction) => Promise<void>;
};

const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const CREDITS_TOP_UP_CONFIRMATION_EMAIL_TYPE = 'credits_top_up_confirmation';

export async function processTopUp(
  user: User,
  amountInCents: number,
  config: StripeConfig,
  options: ProcessTopUpOptions = {}
) {
  const {
    isAutoTopUp = false,
    dbOrTx,
    creditDescription: creditDescriptionOverride,
    creditTransactionId: creditTransactionIdOverride,
    skipPostTopUpFreeStuff = false,
    serviceFeeCents = 0,
    grossPaidCents = amountInCents,
    creditsCents = amountInCents,
  } = options;

  const creditDescription =
    creditDescriptionOverride ??
    (isAutoTopUp ? `Auto top-up via ${config.type}` : `Top-up via ${config.type}`);
  const creditAmountInMicrodollars = amountInCents * 10_000;

  const new_credit_transaction_id = creditTransactionIdOverride ?? crypto.randomUUID();
  const policy = resolvePaidCreditPolicy(
    options.paidCredit ?? { source: 'stripe', purchasedAt: new Date(), terms: 'legacy' }
  );

  const insertCreditTransactionAndUpdateBalance = async (tx: DrizzleTransaction) => {
    await options.beforeCreditTransaction?.(tx);

    const current = await reconcileCreditExpirationsInTransaction(
      { type: 'user', id: user.id },
      tx
    );
    const baseline = Math.min(current.microdollars_used, current.total_microdollars_acquired);
    const creditTransactionOptions = {
      id: new_credit_transaction_id,
      kilo_user_id: user.id,
      is_free: false,
      amount_microdollars: creditAmountInMicrodollars,
      description: creditDescription,
      original_baseline_microdollars_used: current.microdollars_used,
      expiration_baseline_microdollars_used: baseline,
      stripe_payment_id: config.stripe_payment_id,
      retired_microdollars:
        policy.paid_credit_policy === 'settlement' ? creditAmountInMicrodollars : 0,
      ...policy,
    } satisfies typeof credit_transactions.$inferInsert;
    const attemptToInsert = await tx
      .insert(credit_transactions)
      .values(creditTransactionOptions)
      .onConflictDoNothing();
    const didInsertCreditTransaction = (attemptToInsert.rowCount ?? 0) > 0;

    if (!didInsertCreditTransaction) return false;
    if (policy.paid_credit_policy !== 'settlement') {
      await recordRefundDebtRepayment(tx, {
        owner: { type: 'user', id: user.id },
        transactionId: new_credit_transaction_id,
        priorAcquired: current.total_microdollars_acquired,
        priorUsed: current.microdollars_used,
        amountMicrodollars: creditAmountInMicrodollars,
      });
    }

    const updateResult = await tx
      .update(kilocode_users)
      .set({
        total_microdollars_acquired: sql`${kilocode_users.total_microdollars_acquired} + ${Math.round(creditAmountInMicrodollars)}`,
        ...(policy.expiry_date && {
          next_credit_expiration_at: sql`LEAST(${kilocode_users.next_credit_expiration_at}, ${policy.expiry_date}::timestamptz)`,
        }),
      })
      .where(eq(kilocode_users.id, user.id));

    if ((updateResult.rowCount ?? 0) === 0) {
      throw new Error(`Failed to update user balance for top-up: kilo_user_id=${user.id}`);
    }

    await options.onCreditTransactionInserted?.(tx);

    return true;
  };

  const didInsertCreditTransaction = dbOrTx
    ? await insertCreditTransactionAndUpdateBalance(dbOrTx)
    : await db.transaction(insertCreditTransactionAndUpdateBalance);

  if (!didInsertCreditTransaction) {
    if (!skipPostTopUpFreeStuff) {
      await recoverTopUpConfirmationEmailIfMissing({
        user,
        amountInCents,
        serviceFeeCents,
        grossPaidCents,
        creditsCents,
        stripeChargeOrInvoiceId: config.stripe_payment_id,
        isAutoTopUp,
      });
    }
    return false;
  }

  if (skipPostTopUpFreeStuff) return true;

  // We're using `after` to ensure that the bonus processing happens after we've responded with the OK to Stripe
  // This is important because Stripe expects a response within a certain timeframe, and if we end up doing too much in
  // sync, we risk timing out, which will make Stripe retry the webhook.
  const processPostTopUpFreeStuff = async () => {
    await runPostTopUpBestEffortStep({
      source: 'credits_topup_first_bonus',
      user,
      stripeChargeOrInvoiceId: config.stripe_payment_id,
      isAutoTopUp,
      step: () => processFirstTopupBonus(user),
    });
    if (isAutoTopUp) {
      await runPostTopUpBestEffortStep({
        source: 'credits_topup_auto_topup_promo',
        user,
        stripeChargeOrInvoiceId: config.stripe_payment_id,
        isAutoTopUp,
        step: () =>
          grantCreditForCategory(user, {
            credit_category: 'auto-top-up-promo-2025-12-19',
            counts_as_selfservice: false,
          }),
      });
    }

    await maybeSendTopUpConfirmationEmail({
      user,
      amountInCents,
      serviceFeeCents,
      grossPaidCents,
      creditsCents,
      stripeChargeOrInvoiceId: config.stripe_payment_id,
      isAutoTopUp,
    });

    if (!IS_IN_AUTOMATED_TEST) await delay(10000);
  };

  if (IS_IN_AUTOMATED_TEST) await processPostTopUpFreeStuff();
  else after(processPostTopUpFreeStuff);
  return true;
}

async function runPostTopUpBestEffortStep(params: {
  source: string;
  user: User;
  stripeChargeOrInvoiceId: string;
  isAutoTopUp: boolean;
  step: () => Promise<unknown>;
}): Promise<void> {
  const { source, user, stripeChargeOrInvoiceId, isAutoTopUp, step } = params;
  try {
    await step();
  } catch (error) {
    captureException(error, {
      tags: { source },
      extra: { kilo_user_id: user.id, stripeChargeOrInvoiceId, isAutoTopUp },
    });
  }
}

/**
 * Best-effort at-most-once dedupe via an insert-before-send marker in
 * `transactional_email_log`. Every send attempt, first-attempt and
 * webhook-retry recovery, first inserts a marker row keyed by
 * (email_type, idempotency_key) with `onConflictDoNothing()`. A rowCount of 0
 * means an earlier attempt already claimed this payment, so we bail without
 * sending again. If the provider was not configured (e.g. Mailgun env missing
 * in preview/test), the marker is cleared so a future retry can re-attempt,
 * since we know for certain no send was attempted.
 *
 * IMPORTANT: once the marker is inserted, it is only ever rolled back for
 * *known-safe* reasons (`provider_not_configured`, i.e. the provider API was
 * never called). If `sendCreditsTopUpEmail` throws — e.g. a network timeout
 * or an ambiguous 5xx from Mailgun — we do NOT know whether the provider
 * actually accepted/delivered the message before the exception surfaced.
 * Deleting the marker in that case previously caused duplicate top-up emails:
 * a Stripe webhook retry (or `recoverTopUpConfirmationEmailIfMissing`) would
 * see the marker gone, re-insert it, and re-send an email that may have
 * already gone out. We intentionally leave the marker in place for any
 * ambiguous failure and accept the (rarer, less harmful) risk of a missed
 * email over a duplicate one.
 *
 * Known gap shared with the other insert-before-send email paths in this
 * codebase (`services/kiloclaw-billing/src/lifecycle.ts` ~L850 and the
 * `kiloclaw_email_log`-gated sends in `apps/web/src/app/api/internal/kiloclaw/`):
 * a crash between the marker insert and the provider send permanently
 * suppresses the email on retry; the marker looks "already sent". Fixing
 * that properly requires a real outbox (pending/sent/terminal state +
 * provider idempotency keys) applied uniformly across all of the above call
 * sites. Tracked as follow-up tech debt.
 *
 * @param params User, top-up amount, Stripe payment identity, and auto-top-up flag.
 * @returns A promise that resolves after the idempotency check and best-effort send attempt.
 */
async function maybeSendTopUpConfirmationEmail(params: {
  user: User;
  amountInCents: number;
  serviceFeeCents?: number;
  grossPaidCents?: number;
  creditsCents?: number;
  stripeChargeOrInvoiceId: string;
  isAutoTopUp: boolean;
  purchaseDate?: Date;
}): Promise<void> {
  const {
    user,
    amountInCents,
    serviceFeeCents = 0,
    grossPaidCents = amountInCents,
    creditsCents = amountInCents,
    stripeChargeOrInvoiceId,
    isAutoTopUp,
    purchaseDate,
  } = params;
  try {
    const insertResult = await db
      .insert(transactional_email_log)
      .values({
        user_id: user.id,
        email_type: CREDITS_TOP_UP_CONFIRMATION_EMAIL_TYPE,
        idempotency_key: stripeChargeOrInvoiceId,
      })
      .onConflictDoNothing();

    if ((insertResult.rowCount ?? 0) === 0) {
      // An earlier attempt already sent this top-up email. Don't re-send.
      return;
    }

    const receiptUrl = await resolveStripeReceiptUrl(stripeChargeOrInvoiceId);
    const [creditTransaction] = await db
      .select({
        expiryDate: credit_transactions.expiry_date,
        createdAt: credit_transactions.created_at,
      })
      .from(credit_transactions)
      .where(
        and(
          eq(credit_transactions.kilo_user_id, user.id),
          eq(credit_transactions.stripe_payment_id, stripeChargeOrInvoiceId)
        )
      )
      .limit(1);
    const sendResult = await sendCreditsTopUpEmail({
      to: user.google_user_email,
      variant: isAutoTopUp ? 'auto' : 'manual',
      principalCents: amountInCents,
      serviceFeeCents,
      grossPaidCents,
      creditsCents,
      purchaseDate:
        purchaseDate ?? (creditTransaction ? new Date(creditTransaction.createdAt) : new Date()),
      creditExpiryDate: creditTransaction?.expiryDate
        ? new Date(creditTransaction.expiryDate)
        : null,
      receiptUrl,
    });

    // An unconfigured provider never received the receipt, so a webhook retry
    // may safely re-attempt; delete the marker to allow it. Keep it otherwise
    // so we never send the receipt twice for this payment.
    if (!sendResult.sent && sendResult.reason === 'provider_not_configured') {
      await deleteTopUpEmailMarker(stripeChargeOrInvoiceId);
    }
  } catch (error) {
    captureException(error, {
      tags: { source: 'credits_topup_email' },
      extra: { kilo_user_id: user.id, stripeChargeOrInvoiceId, isAutoTopUp },
    });
    // Do NOT delete the marker here: the exception may have surfaced after
    // the provider already accepted/delivered the email (ambiguous
    // failure), and rolling the marker back would let a webhook retry or
    // the recovery path re-send a duplicate. We prefer missing one email
    // over duplicate sends.
  }
}

/**
 * Called from the duplicate-webhook path in `processTopUp`, where the credit
 * transaction is already committed but the first attempt may have exited
 * before sending the email. Runs the same marker-gated send so a successful
 * prior send still dedupes on the unique index.
 *
 * @param params User, top-up amount, Stripe payment identity, and auto-top-up flag.
 * @returns A promise that resolves after the recovery send is performed or scheduled.
 */
async function recoverTopUpConfirmationEmailIfMissing(params: {
  user: User;
  amountInCents: number;
  serviceFeeCents?: number;
  grossPaidCents?: number;
  creditsCents?: number;
  stripeChargeOrInvoiceId: string;
  isAutoTopUp: boolean;
}): Promise<void> {
  const [creditTransaction] = await db
    .select({ createdAt: credit_transactions.created_at })
    .from(credit_transactions)
    .where(
      and(
        eq(credit_transactions.kilo_user_id, params.user.id),
        eq(credit_transactions.stripe_payment_id, params.stripeChargeOrInvoiceId)
      )
    )
    .limit(1);

  const purchaseDate = creditTransaction ? new Date(creditTransaction.createdAt) : undefined;
  const recoveryParams = { ...params, purchaseDate };

  if (IS_IN_AUTOMATED_TEST) {
    await maybeSendTopUpConfirmationEmail(recoveryParams);
  } else {
    after(() => maybeSendTopUpConfirmationEmail(recoveryParams));
  }
}

async function deleteTopUpEmailMarker(stripeChargeOrInvoiceId: string): Promise<void> {
  await db
    .delete(transactional_email_log)
    .where(
      and(
        eq(transactional_email_log.email_type, CREDITS_TOP_UP_CONFIRMATION_EMAIL_TYPE),
        eq(transactional_email_log.idempotency_key, stripeChargeOrInvoiceId)
      )
    );
}

export async function resolveStripeReceiptUrl(
  stripeChargeOrInvoiceId: string,
  options: { skipInAutomatedTest?: boolean } = {}
): Promise<string | null> {
  // Skip outbound Stripe calls in automated tests — they are expensive,
  // flake-prone, and unnecessary for exercising the email path.
  if (IS_IN_AUTOMATED_TEST && options.skipInAutomatedTest !== false) return null;

  // Stripe charge IDs start with `ch_`; invoice IDs start with `in_`.
  // Payment intent IDs (`pi_`) are used for organization top-ups.
  try {
    const stripeClient = await getStripeClient();
    if (stripeChargeOrInvoiceId.startsWith('ch_')) {
      const charge = await stripeClient.charges.retrieve(stripeChargeOrInvoiceId);
      return charge.receipt_url ?? null;
    }
    if (stripeChargeOrInvoiceId.startsWith('in_')) {
      const invoice = await stripeClient.invoices.retrieve(stripeChargeOrInvoiceId);
      return invoice.hosted_invoice_url ?? null;
    }
    if (stripeChargeOrInvoiceId.startsWith('pi_')) {
      const pi = await stripeClient.paymentIntents.retrieve(stripeChargeOrInvoiceId, {
        expand: ['latest_charge'],
      });
      const latestCharge = pi.latest_charge;
      if (latestCharge && typeof latestCharge !== 'string') {
        return latestCharge.receipt_url ?? null;
      }
      return null;
    }
    return null;
  } catch (error) {
    // Receipt URLs are a nice-to-have — never fail the email flow. Narrow
    // the silenced set to the one expected subclass and surface everything
    // else, matching the autoTopUp.ts / admin-router.ts pattern of
    // swallowing specific known-benign Stripe errors and reporting the rest.
    //
    // `StripeInvalidRequestError` is the expected outcome when the charge /
    // invoice / payment-intent was refunded or voided between payment and
    // this lookup, or when the ID is otherwise unrecognizable to Stripe.
    // Everything else — rate-limit / API 5xx / auth failure after key
    // rotation / non-Stripe programmer error — is engineer-actionable.
    if (error instanceof Stripe.errors.StripeInvalidRequestError) {
      return null;
    }
    captureException(error, {
      tags: { source: 'credits_topup_receipt_lookup' },
      extra: { stripeChargeOrInvoiceId },
    });
    return null;
  }
}
