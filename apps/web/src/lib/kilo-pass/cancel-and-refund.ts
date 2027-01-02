import 'server-only';

import type Stripe from 'stripe';
import { and, eq, isNull } from 'drizzle-orm';
import {
  kilo_pass_scheduled_changes,
  kilo_pass_subscriptions,
  kilocode_users,
  user_admin_notes,
} from '@kilocode/db/schema';
import type { db as defaultDb, DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { withWebAuthorityWriter } from '@kilocode/web-shared/lib/uts-bff/web-authority-outbox';
import { requiresWebAuthorityHold } from '@kilocode/web-shared/lib/uts-bff/web-authority-hold';
import {
  getKiloPassStateForUser,
  type KiloPassSubscriptionState,
} from '@kilocode/web-shared/lib/kilo-pass/state';
import { isKiloPassSubscriptionEndedStatus } from '@kilocode/worker-utils/kilo-pass-bonus-projection';
import { closePauseEvent } from '@kilocode/web-shared/lib/kilo-pass/pause-events';
import { releaseScheduledChangeForSubscription } from '@/lib/kilo-pass/scheduled-change-release';
import { fromMicrodollars } from '@kilocode/app-shared/utils';
import { KiloPassPaymentProvider } from '@kilocode/web-shared/lib/kilo-pass/enums';
import { assertNotReservedBlockReason, blockUser } from '@/lib/user/block';
import { invalidateAccountDeduplicationCache } from '@/lib/admin/account-deduplication';
import { evictBotInferenceTokens } from '@/lib/bot/inference-token-cache';
import { retireCreditBalance } from '@kilocode/web-shared/lib/creditAdjustments';
import { scheduleDeviceSessionRealtimeClose } from '@/lib/auth/device-session-realtime';
import { getEndedKiloPassStreakFields } from '@/lib/kilo-pass/subscription-accounting';
import { isBlockedAccount } from '@kilocode/web-shared/lib/user/account-status';
import { invalidateOpenAiChatGptConnectorCache } from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/connector-cache';
import type { CancelAndRefundKiloPassBlockOutcome } from '@/lib/admin/kilo-pass-bulk-cancel';

type Db = typeof defaultDb;

export type CancelAndRefundKiloPassStripeClient = Pick<
  Stripe,
  'subscriptions' | 'invoices' | 'invoicePayments' | 'refunds' | 'errors' | 'subscriptionSchedules'
>;

export type CancelAndRefundKiloPassReason =
  | { kind: 'no_subscription' }
  | { kind: 'already_canceled' }
  | { kind: 'store_managed_subscription'; paymentProvider: 'apple' };

export type { CancelAndRefundKiloPassBlockOutcome };

export type CancelAndRefundKiloPassResult =
  | {
      status: 'cancelled' | 'cancelled_and_refunded';
      refundedAmountCents: number | null;
      balanceResetAmountUsd: number | null;
      alreadyBlocked: boolean;
      blockOutcome: CancelAndRefundKiloPassBlockOutcome;
    }
  | {
      status: 'skipped';
      reason: CancelAndRefundKiloPassReason;
    };

export type CancelAndRefundKiloPassPreloaded = {
  user: {
    id: string;
    stripe_customer_id: string | null;
  };
  subscription: KiloPassSubscriptionState | null;
  scheduledChange: { stripe_schedule_id: string } | null;
  /** Batch-resolved authority hold state for this user, when the caller preloaded it. */
  holdRequired?: boolean;
};

export type CancelAndRefundKiloPassParams = {
  db: Db;
  stripe: CancelAndRefundKiloPassStripeClient;
  userId: string;
  reason: string;
  adminKiloUserId: string;
  refundLatestPayment?: boolean;
  noteSuffix?: string;
  /** Batch lookups already performed by the caller for this user. */
  preloaded?: CancelAndRefundKiloPassPreloaded;
};

function isAlreadyCanceledStripeSubscriptionError(error: unknown): boolean {
  if (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'resource_missing' &&
    'statusCode' in error &&
    error.statusCode === 404
  ) {
    return true;
  }
  const message = error instanceof Error ? error.message : String(error);
  const normalizedMessage = message.toLowerCase();
  return (
    (normalizedMessage.includes('already') && normalizedMessage.includes('cancel')) ||
    normalizedMessage.includes('has been canceled') ||
    normalizedMessage.includes('is canceled')
  );
}

/**
 * Cancels a user's Kilo Pass subscription, optionally refunds the latest Stripe
 * payment, zeroes their balance, blocks the account if not already blocked, and
 * appends an admin note.
 *
 * Each invocation runs its own DB transaction for the local mutations; the
 * Stripe-side calls happen before the transaction to minimize open transaction
 * time. Expected skip conditions (no subscription / already canceled) are
 * returned as structured results rather than thrown. Any other error (user not
 * found, Stripe failure not matching `charge_already_refunded`, DB failure) is
 * thrown so the caller can decide how to surface it.
 */
export async function cancelAndRefundKiloPassForUser({
  db,
  stripe,
  userId,
  reason,
  adminKiloUserId,
  refundLatestPayment = true,
  noteSuffix,
  preloaded,
}: CancelAndRefundKiloPassParams): Promise<CancelAndRefundKiloPassResult> {
  assertNotReservedBlockReason(reason);
  const user =
    preloaded?.user ??
    (await db.query.kilocode_users.findFirst({
      columns: {
        id: true,
        stripe_customer_id: true,
      },
      where: eq(kilocode_users.id, userId),
    }));

  if (!user) {
    throw new Error(`User not found: ${userId}`);
  }

  const subscription = preloaded
    ? preloaded.subscription
    : await getKiloPassStateForUser(db, userId);
  if (!subscription) {
    return { status: 'skipped', reason: { kind: 'no_subscription' } };
  }

  if (isKiloPassSubscriptionEndedStatus(subscription.status)) {
    return { status: 'skipped', reason: { kind: 'already_canceled' } };
  }

  if (subscription.paymentProvider !== KiloPassPaymentProvider.Stripe) {
    return {
      status: 'skipped',
      reason: { kind: 'store_managed_subscription', paymentProvider: 'apple' },
    };
  }

  const stripeSubscriptionId = subscription.stripeSubscriptionId;
  if (!stripeSubscriptionId) {
    return { status: 'skipped', reason: { kind: 'no_subscription' } };
  }

  const scheduledChange = preloaded
    ? preloaded.scheduledChange
    : await db.query.kilo_pass_scheduled_changes.findFirst({
        columns: { stripe_schedule_id: true },
        where: and(
          eq(kilo_pass_scheduled_changes.stripe_subscription_id, stripeSubscriptionId),
          isNull(kilo_pass_scheduled_changes.deleted_at)
        ),
      });

  if (scheduledChange) {
    await releaseScheduledChangeForSubscription({
      dbOrTx: db,
      stripe,
      stripeSubscriptionId,
      stripeScheduleIdIfMissingRow: scheduledChange.stripe_schedule_id,
      kiloUserIdIfMissingRow: userId,
      reason: 'cancel_subscription',
    });
  }

  try {
    await stripe.subscriptions.cancel(stripeSubscriptionId);
  } catch (error) {
    if (!isAlreadyCanceledStripeSubscriptionError(error)) {
      throw error;
    }
  }

  let refundedAmountCents: number | null = null;
  if (refundLatestPayment) {
    const paidInvoices = await stripe.invoices.list({
      subscription: stripeSubscriptionId,
      status: 'paid',
      limit: 1,
    });
    const paidInvoice = paidInvoices.data[0];
    if (paidInvoice) {
      const payments = await stripe.invoicePayments.list({
        invoice: paidInvoice.id,
        status: 'paid',
        limit: 1,
      });
      const rawPaymentIntent = payments.data[0]?.payment.payment_intent;
      const paymentIntentId =
        typeof rawPaymentIntent === 'string' ? rawPaymentIntent : rawPaymentIntent?.id;
      if (paymentIntentId) {
        try {
          const refund = await stripe.refunds.create({
            payment_intent: paymentIntentId,
          });
          refundedAmountCents = refund.amount;
        } catch (err) {
          if (
            !(err instanceof stripe.errors.StripeInvalidRequestError) ||
            err.code !== 'charge_already_refunded'
          ) {
            throw err;
          }
        }
      }
    }
  }

  // Whether THIS call transitioned the user from unblocked to blocked. Driven
  // by blockUser's guarded result rather than the pre-transaction snapshot, so
  // a concurrent block landing between the read above and the update here does
  // not get misreported as our own block.
  let didBlock = false;
  let blockOutcome: CancelAndRefundKiloPassBlockOutcome = 'already_blocked';
  const holdRequired = preloaded?.holdRequired ?? (await requiresWebAuthorityHold(userId));
  if (holdRequired) {
    const [target] = await db
      .select({
        is_super_admin: kilocode_users.is_super_admin,
        blocked_reason: kilocode_users.blocked_reason,
        blocked_at: kilocode_users.blocked_at,
      })
      .from(kilocode_users)
      .where(eq(kilocode_users.id, userId));
    if (target?.is_super_admin && !isBlockedAccount(target)) {
      blockOutcome = 'superadmin_not_blocked';
    } else {
      didBlock = await blockUser({
        kiloUserId: userId,
        reason,
        blockedByKiloUserId: adminKiloUserId,
      });
      blockOutcome = didBlock ? 'blocked' : 'already_blocked';
    }
  }
  const settleCancellation = async (tx: DrizzleTransaction) => {
    const endedAt = new Date().toISOString();
    await tx
      .update(kilo_pass_subscriptions)
      .set({
        status: 'canceled',
        cancel_at_period_end: false,
        ended_at: endedAt,
        ...getEndedKiloPassStreakFields(),
      })
      .where(eq(kilo_pass_subscriptions.stripe_subscription_id, stripeSubscriptionId));
    await closePauseEvent(tx, {
      kiloPassSubscriptionId: subscription.subscriptionId,
      resumedAt: endedAt,
    });

    if (!holdRequired) {
      const [target] = await tx
        .select({
          is_super_admin: kilocode_users.is_super_admin,
          blocked_reason: kilocode_users.blocked_reason,
          blocked_at: kilocode_users.blocked_at,
        })
        .from(kilocode_users)
        .where(eq(kilocode_users.id, userId))
        .for('update');

      if (target?.is_super_admin && !isBlockedAccount(target)) {
        blockOutcome = 'superadmin_not_blocked';
      } else {
        didBlock = await blockUser({
          kiloUserId: userId,
          reason,
          blockedByKiloUserId: adminKiloUserId,
          dbOrTx: tx,
        });
        blockOutcome = didBlock ? 'blocked' : 'already_blocked';
      }
    }

    const retired = await retireCreditBalance(tx, {
      owner: { type: 'user', id: userId },
      actorId: adminKiloUserId,
      creditCategory: refundLatestPayment
        ? 'admin-cancel-refund-kilo-pass'
        : 'admin-cancel-kilo-pass-no-refund',
      description: `Balance zeroed by admin: ${reason}`,
    });
    const balanceReset = retired > 0 ? fromMicrodollars(retired) : null;

    const noteParts = [
      refundLatestPayment
        ? `Kilo Pass cancelled and refunded by admin.`
        : `Kilo Pass cancelled by admin.`,
      `Reason: ${reason}`,
      refundLatestPayment
        ? refundedAmountCents != null
          ? `Refunded: $${(refundedAmountCents / 100).toFixed(2)}`
          : 'No invoice to refund.'
        : 'Stripe refund skipped.',
      balanceReset != null
        ? `Balance reset: $${balanceReset.toFixed(2)} zeroed.`
        : 'Balance was already $0.',
      blockOutcome === 'blocked'
        ? 'Account blocked.'
        : blockOutcome === 'superadmin_not_blocked'
          ? 'Account is a superadmin and was not blocked.'
          : 'Account was already blocked.',
    ];
    if (noteSuffix) {
      noteParts.push(noteSuffix);
    }
    await tx.insert(user_admin_notes).values({
      kilo_user_id: userId,
      note_content: noteParts.join(' '),
      admin_kilo_user_id: adminKiloUserId,
    });

    return balanceReset;
  };
  const balanceResetAmountUsd = await withWebAuthorityWriter(settleCancellation, { database: db });

  if (didBlock) {
    invalidateAccountDeduplicationCache();
    invalidateOpenAiChatGptConnectorCache(userId);
    evictBotInferenceTokens({ subject: userId });
    await scheduleDeviceSessionRealtimeClose({ kiloUserId: userId });
  }

  return {
    status: refundLatestPayment ? 'cancelled_and_refunded' : 'cancelled',
    refundedAmountCents,
    balanceResetAmountUsd,
    alreadyBlocked: blockOutcome === 'already_blocked',
    blockOutcome,
  };
}
