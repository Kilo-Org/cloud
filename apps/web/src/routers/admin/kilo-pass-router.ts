import { createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  kilo_pass_scheduled_changes,
  kilocode_users,
  uts_web_authority_versions,
} from '@kilocode/db/schema';
import { and, inArray, isNull, sql } from 'drizzle-orm';
import * as z from 'zod';
import { captureException } from '@sentry/nextjs';
import { TRPCError } from '@trpc/server';
import { getStripeClient } from '@kilocode/web-shared/lib/stripe-client';
import { getKiloPassStatesForUsers } from '@kilocode/web-shared/lib/kilo-pass/state';
import { authorityHoldTablePresent } from '@kilocode/web-shared/lib/uts-bff/web-authority-hold';
import { getDeliveredEmailAddress } from '@kilocode/web-shared/lib/email-address';
import {
  cancelAndRefundKiloPassForUser,
  type CancelAndRefundKiloPassStripeClient,
} from '@/lib/kilo-pass/cancel-and-refund';
import {
  KILO_PASS_BULK_CANCEL_MAX_EMAILS,
  KILO_PASS_BULK_CANCEL_MAX_REASON_LENGTH,
  type KiloPassBulkCancelResultRow,
  type KiloPassBulkCancelResultStatus,
} from '@/lib/admin/kilo-pass-bulk-cancel';
import { isReservedDeletionBlockReason } from '@/lib/user/block';
import { sanitizeErrorForTelemetry } from '@/lib/sanitize-error-for-telemetry';
import {
  type AdminActionEntry,
  adminAuditErrorCode,
  recordAdminAction,
  recordAdminActions,
  redactEmailAddressesInAuditText,
  userActionTarget,
} from '@kilocode/web-shared/lib/admin/admin-action-audit';
import { superadminProcedure } from '@/lib/trpc/admin-procedures';
import { isCurrentUserSuperadmin } from '@/lib/admin/admin-permissions';

export const BULK_AUDIT_FLUSH_SIZE = 50;

/**
 * Buffers audit entries from concurrent workers and flushes them in bounded
 * chunks. Entries arriving after the batch has settled still flush themselves,
 * so a worker that finishes after a sibling rejects cannot strand its entry.
 */
export async function runWithBulkAudit<TOutcome>({
  flushEntries,
  run,
  flushSize = BULK_AUDIT_FLUSH_SIZE,
}: {
  flushEntries: (entries: AdminActionEntry[]) => Promise<void>;
  run: (onEntry: (entry: AdminActionEntry) => Promise<void>) => Promise<TOutcome>;
  flushSize?: number;
}): Promise<TOutcome> {
  const auditBuffer: AdminActionEntry[] = [];
  let finalized = false;

  async function flushAuditBuffer(): Promise<void> {
    if (auditBuffer.length === 0) return;
    // Splice synchronously before awaiting so concurrent workers cannot
    // add to the same chunk or duplicate entries already being written.
    const chunk = auditBuffer.splice(0, auditBuffer.length);
    await flushEntries(chunk);
  }

  try {
    return await run(async entry => {
      auditBuffer.push(entry);
      if (finalized || auditBuffer.length >= flushSize) {
        await flushAuditBuffer();
      }
    });
  } finally {
    finalized = true;
    await flushAuditBuffer();
  }
}

const BulkCancelSchema = z.object({
  emails: z.array(z.string().email()).min(1).max(KILO_PASS_BULK_CANCEL_MAX_EMAILS),
  reason: z.string().trim().min(1).max(KILO_PASS_BULK_CANCEL_MAX_REASON_LENGTH),
  refundLatestPayment: z.boolean().default(true),
});

function dedupeEmails(emails: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of emails) {
    const normalized = getDeliveredEmailAddress(raw);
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
  concurrency = 5,
  assertActorAuthorized,
}: {
  emails: readonly string[];
  reason: string;
  adminKiloUserId: string;
  stripe: CancelAndRefundKiloPassStripeClient;
  refundLatestPayment: boolean;
  /** Called once per account as soon as its outcome is known, so a partial batch stays attributable. */
  onResult?: (row: KiloPassBulkCancelResultRow) => Promise<void>;
  /** Maximum external Stripe calls that run in parallel. */
  concurrency?: number;
  /** Re-checks actor authorization before each account; defaults to a primary superadmin read. */
  assertActorAuthorized?: () => Promise<void>;
}): Promise<{
  results: KiloPassBulkCancelResultRow[];
  summary: {
    total: number;
    cancelled: number;
    skipped: number;
    errored: number;
    totalRefundedCents: number;
  };
}> {
  const uniqueEmails = dedupeEmails(emails);
  const results: KiloPassBulkCancelResultRow[] = new Array(uniqueEmails.length);

  if (uniqueEmails.length === 0) {
    return {
      results: [],
      summary: { total: 0, cancelled: 0, skipped: 0, errored: 0, totalRefundedCents: 0 },
    };
  }

  async function record(index: number, row: KiloPassBulkCancelResultRow): Promise<void> {
    results[index] = row;
    await onResult?.(row);
  }

  // `google_user_email` stores the provider email as-is (no case normalization)
  // and is case-sensitively unique. Look up case-insensitively in one batched
  // query so a pasted lowercase address matches a stored mixed-case address. If
  // two rows differ only in case, bail out for that email rather than picking one.
  const holdTablePresent = await authorityHoldTablePresent(db);
  const matchedUsers = await db
    .select({
      id: kilocode_users.id,
      stripe_customer_id: kilocode_users.stripe_customer_id,
      email: sql<string>`lower(${kilocode_users.google_user_email})`,
      holdRequired: holdTablePresent
        ? sql<boolean>`EXISTS (
            SELECT 1
            FROM ${uts_web_authority_versions} AS v
            WHERE v.stream = 'user'
              AND v.subject = ${kilocode_users.id}
              AND v.hold_required = true
              AND v.deleted = false
          )`
        : sql<boolean>`false`,
    })
    .from(kilocode_users)
    .where(inArray(sql`lower(${kilocode_users.google_user_email})`, uniqueEmails));

  type BulkCancelUser = {
    id: string;
    stripe_customer_id: string | null;
    holdRequired: boolean;
  };
  const usersByEmail = new Map<string, BulkCancelUser[]>();
  for (const matched of matchedUsers) {
    const existing = usersByEmail.get(matched.email);
    const user: BulkCancelUser = {
      id: matched.id,
      stripe_customer_id: matched.stripe_customer_id,
      holdRequired: matched.holdRequired,
    };
    if (existing) {
      existing.push(user);
    } else {
      usersByEmail.set(matched.email, [user]);
    }
  }

  const activeIndexes: number[] = [];
  const activeEmails: string[] = [];
  const activeUsers: BulkCancelUser[] = [];

  for (let index = 0; index < uniqueEmails.length; index++) {
    const email = uniqueEmails[index];
    const matchingUsers = usersByEmail.get(email) ?? [];

    if (matchingUsers.length === 0) {
      await record(index, {
        email,
        userId: null,
        status: 'skipped_no_user',
        refundedAmountCents: null,
        balanceResetAmountUsd: null,
        alreadyBlocked: false,
        blockOutcome: null,
        error: null,
      });
      continue;
    }

    if (matchingUsers.length > 1) {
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

    const user = matchingUsers[0];
    activeIndexes.push(index);
    activeEmails.push(email);
    activeUsers.push(user);
  }

  // Batch the per-user reads needed before any Stripe call: subscription
  // state and active scheduled changes. This keeps the pre-Stripe work at
  // three queries regardless of batch size.
  const subscriptionStates = await getKiloPassStatesForUsers(
    db,
    activeUsers.map(user => user.id)
  );
  const stripeSubscriptionIds = [
    ...new Set(
      [...subscriptionStates.values()]
        .map(state => state.stripeSubscriptionId)
        .filter((id): id is string => id != null)
    ),
  ];
  const scheduledChangesByStripeSubscription = new Map<string, { stripe_schedule_id: string }>();
  if (stripeSubscriptionIds.length > 0) {
    const scheduledChanges = await db
      .select({
        stripe_subscription_id: kilo_pass_scheduled_changes.stripe_subscription_id,
        stripe_schedule_id: kilo_pass_scheduled_changes.stripe_schedule_id,
      })
      .from(kilo_pass_scheduled_changes)
      .where(
        and(
          inArray(kilo_pass_scheduled_changes.stripe_subscription_id, stripeSubscriptionIds),
          isNull(kilo_pass_scheduled_changes.deleted_at)
        )
      );
    for (const scheduledChange of scheduledChanges) {
      if (!scheduledChangesByStripeSubscription.has(scheduledChange.stripe_subscription_id)) {
        scheduledChangesByStripeSubscription.set(scheduledChange.stripe_subscription_id, {
          stripe_schedule_id: scheduledChange.stripe_schedule_id,
        });
      }
    }
  }

  async function processAccount(index: number): Promise<void> {
    const email = activeEmails[index];
    const user = activeUsers[index];
    const userId = user.id;
    const subscription = subscriptionStates.get(userId) ?? null;
    const stripeSubscriptionId = subscription?.stripeSubscriptionId ?? null;
    const scheduledChange = stripeSubscriptionId
      ? (scheduledChangesByStripeSubscription.get(stripeSubscriptionId) ?? null)
      : null;

    try {
      const result = await cancelAndRefundKiloPassForUser({
        db,
        stripe,
        userId,
        reason,
        adminKiloUserId,
        refundLatestPayment,
        noteSuffix: '[bulk]',
        preloaded: {
          user: { id: user.id, stripe_customer_id: user.stripe_customer_id },
          subscription,
          scheduledChange,
          holdRequired: user.holdRequired,
        },
      });

      if (result.status === 'skipped') {
        const reasonKind = result.reason.kind;
        const status: KiloPassBulkCancelResultStatus =
          reasonKind === 'no_subscription'
            ? 'skipped_no_subscription'
            : reasonKind === 'already_canceled'
              ? 'skipped_already_canceled'
              : 'skipped_store_managed';
        await record(activeIndexes[index], {
          email,
          userId,
          status,
          refundedAmountCents: null,
          balanceResetAmountUsd: null,
          alreadyBlocked: false,
          blockOutcome: null,
          error: null,
        });
        return;
      }

      await record(activeIndexes[index], {
        email,
        userId,
        status: result.status,
        refundedAmountCents: result.refundedAmountCents,
        balanceResetAmountUsd: result.balanceResetAmountUsd,
        alreadyBlocked: result.alreadyBlocked,
        blockOutcome: result.blockOutcome,
        error: null,
      });
    } catch (err) {
      captureException(sanitizeErrorForTelemetry(err, [email, userId]), {
        tags: { source: 'admin.kiloPass.cancelAndRefundKiloPassBulk' },
      });
      await record(activeIndexes[index], {
        email,
        userId,
        status: 'error',
        refundedAmountCents: null,
        balanceResetAmountUsd: null,
        alreadyBlocked: false,
        blockOutcome: null,
        error: err instanceof Error ? err.message : String(err),
        errorCode: adminAuditErrorCode(err),
      });
    }
  }

  const workerCount = Math.min(
    activeIndexes.length,
    Math.max(1, Math.floor(Number.isFinite(concurrency) ? concurrency : 5))
  );
  const checkActorAuthorized =
    assertActorAuthorized ??
    (async () => {
      if (!(await isCurrentUserSuperadmin(adminKiloUserId))) {
        throw new TRPCError({ code: 'FORBIDDEN', message: 'Superadmin access required' });
      }
    });
  let nextActiveIndex = 0;
  const stopState: { stopped: boolean; error: unknown } = { stopped: false, error: null };
  async function worker(): Promise<void> {
    while (true) {
      if (stopState.stopped) return;
      if (nextActiveIndex >= activeIndexes.length) return;
      try {
        await checkActorAuthorized();
      } catch (error) {
        if (!stopState.stopped) {
          stopState.stopped = true;
          stopState.error = error;
        }
        return;
      }
      if (stopState.stopped) return;
      const index = nextActiveIndex++;
      if (index >= activeIndexes.length) return;
      await processAccount(index);
    }
  }
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  if (stopState.stopped) {
    throw stopState.error;
  }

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
  row: KiloPassBulkCancelResultRow,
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
      const outcome = await runWithBulkAudit({
        flushEntries: async chunk => {
          await recordAdminActions(ctx, chunk);
          recordedCount += chunk.length;
        },
        run: async onEntry =>
          runBulkCancelAndRefundKiloPass({
            emails: input.emails,
            adminKiloUserId: ctx.user.id,
            stripe: await getStripeClient(),
            reason,
            refundLatestPayment: input.refundLatestPayment,
            assertActorAuthorized: async () => {
              if (
                !(await isCurrentUserSuperadmin(ctx.user.id, {
                  webSessionPepper: ctx.webSessionPepper,
                }))
              ) {
                throw new TRPCError({ code: 'FORBIDDEN', message: 'Superadmin access required' });
              }
            },
            onResult: async row => {
              const entry = bulkAuditEntry(row, {
                batchId,
                reason,
                refundLatestPayment: input.refundLatestPayment,
              });
              if (entry) await onEntry(entry);
            },
          }),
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
