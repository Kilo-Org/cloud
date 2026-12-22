import { createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { kilo_pass_scheduled_changes, kilocode_users } from '@kilocode/db/schema';
import { and, inArray, isNull, sql } from 'drizzle-orm';
import pLimit from 'p-limit';
import * as z from 'zod';
import { captureException } from '@sentry/nextjs';
import { TRPCError } from '@trpc/server';
import { getStripeClient } from '@kilocode/web-shared/lib/stripe-client';
import {
  cancelAndRefundKiloPassForUser,
  getKiloPassCancelSkipReason,
  type CancelAndRefundKiloPassBlockOutcome,
  type CancelAndRefundKiloPassStripeClient,
} from '@/lib/kilo-pass/cancel-and-refund';
import {
  getKiloPassStatesForUsers,
  type KiloPassSubscriptionState,
} from '@kilocode/web-shared/lib/kilo-pass/state';
import { isReservedDeletionBlockReason } from '@/lib/user/block';
import {
  type AdminActionEntry,
  adminAuditErrorCode,
  recordAdminAction,
  redactEmailAddressesInAuditText,
  userActionTarget,
} from '@kilocode/web-shared/lib/admin/admin-action-audit';
import { superadminProcedure } from '@/lib/trpc/admin-procedures';

const BulkCancelSchema = z.object({
  emails: z.array(z.string().email()).min(1).max(500),
  reason: z.string().trim().min(1).max(500),
  refundLatestPayment: z.boolean().default(true),
});

export const BULK_CANCEL_CONCURRENCY = 5;

type BulkResultStatus =
  | 'cancelled'
  | 'cancelled_and_refunded'
  | 'skipped_no_user'
  | 'skipped_no_subscription'
  | 'skipped_already_canceled'
  | 'skipped_store_managed'
  | 'error';

type BulkResultRow = {
  email: string;
  userId: string | null;
  status: BulkResultStatus;
  refundedAmountCents: number | null;
  balanceResetAmountUsd: number | null;
  alreadyBlocked: boolean;
  blockOutcome: CancelAndRefundKiloPassBlockOutcome | null;
  error: string | null;
  /** A stable code for a thrown error (its class or tRPC code), never its message. */
  errorCode?: string;
};

function dedupeEmails(emails: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of emails) {
    const normalized = raw.trim().toLowerCase();
    if (!normalized) continue;
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    out.push(normalized);
  }
  return out;
}

export async function runBulkCancelAndRefundKiloPass({
  emails,
  reason,
  adminKiloUserId,
  stripe,
  refundLatestPayment,
  onResult,
}: {
  emails: readonly string[];
  reason: string;
  adminKiloUserId: string;
  stripe: CancelAndRefundKiloPassStripeClient;
  refundLatestPayment: boolean;
  /** Called once per account as soon as its outcome is known, so a partial batch stays attributable. */
  onResult?: (row: BulkResultRow) => Promise<void>;
}): Promise<{
  results: BulkResultRow[];
  summary: {
    total: number;
    cancelled: number;
    skipped: number;
    errored: number;
    totalRefundedCents: number;
  };
}> {
  const uniqueEmails = dedupeEmails(emails);
  const resultsByIndex: (BulkResultRow | undefined)[] = new Array(uniqueEmails.length);

  async function record(index: number, row: BulkResultRow): Promise<void> {
    resultsByIndex[index] = row;
    await onResult?.(row);
  }

  function skippedRow(
    email: string,
    userId: string | null,
    status: BulkResultStatus
  ): BulkResultRow {
    return {
      email,
      userId,
      status,
      refundedAmountCents: null,
      balanceResetAmountUsd: null,
      alreadyBlocked: false,
      blockOutcome: null,
      error: null,
    };
  }

  // `google_user_email` preserves provider casing and is case-sensitively
  // unique. Normalize both sides with lower() in one batched query so a
  // differently-cased paste still matches. If multiple rows share the
  // normalized value, report an error instead of selecting one arbitrarily.
  const normalizedEmail = sql<string>`lower(${kilocode_users.google_user_email})`;
  const matchingUsers =
    uniqueEmails.length === 0
      ? []
      : await db
          .select({ id: kilocode_users.id, email: normalizedEmail })
          .from(kilocode_users)
          .where(inArray(normalizedEmail, uniqueEmails));

  const userIdsByEmail = new Map<string, string[]>();
  for (const user of matchingUsers) {
    const existing = userIdsByEmail.get(user.email);
    if (existing) {
      existing.push(user.id);
    } else {
      userIdsByEmail.set(user.email, [user.id]);
    }
  }

  type ActionableCancel = {
    index: number;
    email: string;
    userId: string;
    stripeSubscriptionId: string;
    subscription: KiloPassSubscriptionState;
  };
  const matchedUsers: { index: number; email: string; userId: string }[] = [];
  for (const [index, email] of uniqueEmails.entries()) {
    const matchingIds = userIdsByEmail.get(email) ?? [];
    if (matchingIds.length === 0) {
      await record(index, skippedRow(email, null, 'skipped_no_user'));
      continue;
    }

    if (matchingIds.length > 1) {
      await record(index, {
        email,
        userId: null,
        status: 'error',
        refundedAmountCents: null,
        balanceResetAmountUsd: null,
        alreadyBlocked: false,
        blockOutcome: null,
        error: 'Multiple accounts match this email (case-insensitive); resolve manually',
      });
      continue;
    }

    const userId = matchingIds[0];
    if (!userId) {
      await record(index, skippedRow(email, null, 'skipped_no_user'));
      continue;
    }
    matchedUsers.push({ index, email, userId });
  }

  const states = await getKiloPassStatesForUsers(
    db,
    matchedUsers.map(user => user.userId)
  );

  const actionable: ActionableCancel[] = [];
  for (const candidate of matchedUsers) {
    const subscription = states.get(candidate.userId) ?? null;
    const skipReason = getKiloPassCancelSkipReason(subscription);
    if (skipReason || !subscription) {
      const status: BulkResultStatus =
        skipReason?.kind === 'already_canceled'
          ? 'skipped_already_canceled'
          : skipReason?.kind === 'store_managed_subscription'
            ? 'skipped_store_managed'
            : 'skipped_no_subscription';
      await record(candidate.index, skippedRow(candidate.email, candidate.userId, status));
      continue;
    }
    const stripeSubscriptionId = subscription.stripeSubscriptionId;
    if (!stripeSubscriptionId) {
      await record(
        candidate.index,
        skippedRow(candidate.email, candidate.userId, 'skipped_no_subscription')
      );
      continue;
    }
    actionable.push({
      index: candidate.index,
      email: candidate.email,
      userId: candidate.userId,
      stripeSubscriptionId,
      subscription,
    });
  }

  const scheduledChanges =
    actionable.length === 0
      ? []
      : await db
          .select({
            stripeSubscriptionId: kilo_pass_scheduled_changes.stripe_subscription_id,
            stripeScheduleId: kilo_pass_scheduled_changes.stripe_schedule_id,
          })
          .from(kilo_pass_scheduled_changes)
          .where(
            and(
              inArray(
                kilo_pass_scheduled_changes.stripe_subscription_id,
                actionable.map(item => item.stripeSubscriptionId)
              ),
              isNull(kilo_pass_scheduled_changes.deleted_at)
            )
          );
  const scheduledChangeBySubscription = new Map<string, string>(
    scheduledChanges.map(row => [row.stripeSubscriptionId, row.stripeScheduleId] as const)
  );

  const limit = pLimit(BULK_CANCEL_CONCURRENCY);
  await Promise.all(
    actionable.map(item =>
      limit(async () => {
        const stripeScheduleId = scheduledChangeBySubscription.get(item.stripeSubscriptionId);
        try {
          const result = await cancelAndRefundKiloPassForUser({
            db,
            stripe,
            userId: item.userId,
            reason,
            adminKiloUserId,
            refundLatestPayment,
            noteSuffix: '[bulk]',
            prefetched: {
              user: { id: item.userId },
              subscription: item.subscription,
              scheduledChange: stripeScheduleId ? { stripe_schedule_id: stripeScheduleId } : null,
            },
          });

          if (result.status === 'skipped') {
            const reasonKind = result.reason.kind;
            const status: BulkResultStatus =
              reasonKind === 'no_subscription'
                ? 'skipped_no_subscription'
                : reasonKind === 'already_canceled'
                  ? 'skipped_already_canceled'
                  : 'skipped_store_managed';
            await record(item.index, skippedRow(item.email, item.userId, status));
            return;
          }

          await record(item.index, {
            email: item.email,
            userId: item.userId,
            status: result.status,
            refundedAmountCents: result.refundedAmountCents,
            balanceResetAmountUsd: result.balanceResetAmountUsd,
            alreadyBlocked: result.alreadyBlocked,
            blockOutcome: result.blockOutcome,
            error: null,
          });
        } catch (err) {
          captureException(err, {
            tags: { source: 'admin.kiloPass.cancelAndRefundKiloPassBulk' },
            extra: { email: item.email, userId: item.userId },
          });
          await record(item.index, {
            email: item.email,
            userId: item.userId,
            status: 'error',
            refundedAmountCents: null,
            balanceResetAmountUsd: null,
            alreadyBlocked: false,
            blockOutcome: null,
            error: err instanceof Error ? err.message : String(err),
            errorCode: adminAuditErrorCode(err),
          });
        }
      })
    )
  );

  const results = resultsByIndex.filter((row): row is BulkResultRow => row !== undefined);

  const summary = results.reduce(
    (acc, row) => {
      acc.total += 1;
      if (row.status === 'cancelled' || row.status === 'cancelled_and_refunded') {
        acc.cancelled += 1;
        acc.totalRefundedCents += row.refundedAmountCents ?? 0;
      } else if (row.status === 'error') {
        acc.errored += 1;
      } else {
        acc.skipped += 1;
      }
      return acc;
    },
    { total: 0, cancelled: 0, skipped: 0, errored: 0, totalRefundedCents: 0 }
  );

  return { results, summary };
}

/**
 * One entry per account the batch acted on. Skipped accounts are not audited: no
 * action ran for them. A row that errored mid-way may have created a Stripe
 * refund before the failure, so it is recorded as a failure with the error's
 * code rather than left unattributed.
 *
 * `cancelled_and_refunded` does not prove a refund was created: the helper
 * reports it whenever a refund was requested, even when there was no paid
 * invoice, no payment intent, or Stripe had already refunded the charge. The
 * wording keys off the refunded amount instead.
 */
function bulkAuditEntry(
  row: BulkResultRow,
  params: { batchId: string; reason: string; refundLatestPayment: boolean }
): AdminActionEntry | null {
  if (!row.userId) return null;

  // No provider error text: the audit table is browsable by every platform
  // admin and the message can quote arbitrary Stripe or database values.
  // `batchId` groups the rows one request wrote; the caller passes the reason
  // already sanitized for recording.
  const metadata = {
    batchId: params.batchId,
    status: row.status,
    reason: params.reason,
    refundLatestPayment: params.refundLatestPayment,
    refundedAmountCents: row.refundedAmountCents,
    balanceResetAmountUsd: row.balanceResetAmountUsd,
    alreadyBlocked: row.alreadyBlocked,
    blockOutcome: row.blockOutcome,
  };
  const target = userActionTarget(row.userId);

  if (row.status === 'error') {
    return {
      action: 'kilo_pass.cancel_refund',
      outcome: 'failure',
      errorCode: row.errorCode ?? 'Error',
      target,
      message: 'Kilo Pass cancel attempted with unknown outcome via bulk admin cancel',
      metadata,
    };
  }
  if (row.status !== 'cancelled' && row.status !== 'cancelled_and_refunded') return null;

  const outcome =
    row.refundedAmountCents != null
      ? 'and refunded the latest payment'
      : params.refundLatestPayment
        ? 'with no refundable payment'
        : 'without a Stripe refund';
  return {
    action: 'kilo_pass.cancel_refund',
    target,
    message: `Cancelled Kilo Pass ${outcome} via bulk admin cancel`,
    metadata,
  };
}

export const adminKiloPassRouter = createTRPCRouter({
  cancelAndRefundKiloPassBulk: superadminProcedure
    .meta({ adminAudit: { kind: 'handler', actions: ['kilo_pass.cancel_refund'] } })
    .input(BulkCancelSchema)
    .mutation(async ({ input, ctx }) => {
      const batchId = crypto.randomUUID();
      let recordedCount = 0;
      // The helper writes the reason to the target user records (block reason,
      // admin note and credit transaction description); the audit rows repeat it.
      const reason = redactEmailAddressesInAuditText(input.reason);
      if (isReservedDeletionBlockReason(reason)) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'Block reason prefix is reserved for account deletion',
        });
      }
      const outcome = await runBulkCancelAndRefundKiloPass({
        emails: input.emails,
        adminKiloUserId: ctx.user.id,
        stripe: await getStripeClient(),
        reason,
        refundLatestPayment: input.refundLatestPayment,
        onResult: async row => {
          const entry = bulkAuditEntry(row, {
            batchId,
            reason,
            refundLatestPayment: input.refundLatestPayment,
          });
          if (entry) {
            await recordAdminAction(ctx, entry);
            recordedCount += 1;
          }
        },
      });
      if (recordedCount === 0) {
        await recordAdminAction(ctx, {
          action: 'kilo_pass.cancel_refund',
          target: null,
          message: 'Bulk Kilo Pass cancel changed no users',
          metadata: {
            batchId,
            total: outcome.summary.total,
            skipped: outcome.summary.skipped,
          },
        });
      }

      console.log(
        `[admin.kiloPass.cancelAndRefundKiloPassBulk] admin=${ctx.user.id} batch=${batchId} total=${outcome.summary.total} cancelled=${outcome.summary.cancelled} skipped=${outcome.summary.skipped} errored=${outcome.summary.errored} refundLatestPayment=${input.refundLatestPayment} refundedCents=${outcome.summary.totalRefundedCents}`
      );

      return outcome;
    }),
});
