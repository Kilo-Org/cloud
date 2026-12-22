import 'server-only';

import { kilo_pass_scheduled_changes } from '@kilocode/db/schema';
import { auto_deleted_at } from '@kilocode/web-shared/lib/drizzle';
import type { DrizzleTransaction, db as defaultDb } from '@kilocode/web-shared/lib/drizzle';
import { and, eq, inArray, isNull, not } from 'drizzle-orm';

import {
  KiloPassAuditLogAction,
  KiloPassAuditLogResult,
  KiloPassScheduledChangeStatus,
} from '@kilocode/web-shared/lib/kilo-pass/enums';
import type Stripe from 'stripe';
import { appendKiloPassAuditLog } from '@kilocode/web-shared/lib/kilo-pass/issuance';
import { getKiloPassMetadataFromStripeMetadata } from '@kilocode/web-shared/lib/kilo-pass/stripe-handlers-metadata';

type Db = typeof defaultDb;
type DbOrTx = Db | DrizzleTransaction;

export type StripeSubscriptionSchedulesClient = {
  subscriptionSchedules: {
    release: (scheduleId: string) => Promise<unknown>;
    retrieve?: (scheduleId: string) => Promise<{ status: string }>;
  };
};

export type StripeInvoicesListClient = {
  invoices: {
    list: (params: Stripe.InvoiceListParams) => Promise<{
      data: Stripe.Invoice[];
      has_more?: boolean;
    }>;
  };
};

export async function listAllStripeSubscriptionInvoicesByStatus(params: {
  stripe: StripeInvoicesListClient;
  stripeSubscriptionId: string;
  status: Stripe.InvoiceListParams.Status;
}): Promise<Stripe.Invoice[]> {
  const invoices: Stripe.Invoice[] = [];
  let startingAfter: string | undefined;

  for (;;) {
    const page = await params.stripe.invoices.list({
      subscription: params.stripeSubscriptionId,
      status: params.status,
      limit: 100,
      ...(startingAfter ? { starting_after: startingAfter } : {}),
    });
    invoices.push(...page.data);

    const lastInvoiceId = page.data.at(-1)?.id;
    if (!page.has_more || !lastInvoiceId) {
      return invoices;
    }
    startingAfter = lastInvoiceId;
  }
}

export function invoiceMatchesScheduledChangeId(
  invoice: Pick<Stripe.Invoice, 'metadata' | 'parent'>,
  scheduledChangeId: string
): boolean {
  const invMeta =
    getKiloPassMetadataFromStripeMetadata(invoice.parent?.subscription_details?.metadata) ??
    getKiloPassMetadataFromStripeMetadata(invoice.metadata);
  return invMeta?.kiloPassScheduledChangeId === scheduledChangeId;
}

export async function hasPaidScheduledChangeInvoice(params: {
  stripe: StripeInvoicesListClient;
  stripeSubscriptionId: string;
  scheduledChangeId: string;
}): Promise<boolean> {
  const paidInvoices = await listAllStripeSubscriptionInvoicesByStatus({
    stripe: params.stripe,
    stripeSubscriptionId: params.stripeSubscriptionId,
    status: 'paid',
  });
  return paidInvoices.some(inv => invoiceMatchesScheduledChangeId(inv, params.scheduledChangeId));
}

export const KILO_PASS_TERMINAL_SCHEDULE_STATUSES = [
  KiloPassScheduledChangeStatus.Released,
  KiloPassScheduledChangeStatus.Canceled,
  KiloPassScheduledChangeStatus.Completed,
] as const;

export function isTerminalKiloPassScheduleStatus(status: KiloPassScheduledChangeStatus): boolean {
  return KILO_PASS_TERMINAL_SCHEDULE_STATUSES.includes(
    status as (typeof KILO_PASS_TERMINAL_SCHEDULE_STATUSES)[number]
  );
}

export async function reconcileKiloPassScheduledChangeTerminalStatus(params: {
  dbOrTx: DbOrTx;
  scheduledChangeId: string;
  status: KiloPassScheduledChangeStatus;
}): Promise<boolean> {
  if (!isTerminalKiloPassScheduleStatus(params.status)) return false;

  const updatedRows = await params.dbOrTx
    .update(kilo_pass_scheduled_changes)
    .set({ status: params.status, ...auto_deleted_at })
    .where(
      and(
        eq(kilo_pass_scheduled_changes.id, params.scheduledChangeId),
        isNull(kilo_pass_scheduled_changes.deleted_at),
        not(inArray(kilo_pass_scheduled_changes.status, KILO_PASS_TERMINAL_SCHEDULE_STATUSES))
      )
    )
    .returning({ id: kilo_pass_scheduled_changes.id });

  return updatedRows.length > 0;
}

export function maybeMapStripeScheduleStatusToDb(
  status: string
): KiloPassScheduledChangeStatus | null {
  switch (status) {
    case 'not_started':
      return KiloPassScheduledChangeStatus.NotStarted;
    case 'active':
      return KiloPassScheduledChangeStatus.Active;
    case 'completed':
      return KiloPassScheduledChangeStatus.Completed;
    case 'released':
      return KiloPassScheduledChangeStatus.Released;
    case 'canceled':
      return KiloPassScheduledChangeStatus.Canceled;
    default:
      return null;
  }
}

type StripeScheduleReleaseOutcome =
  | { released: true; terminalStatus: null }
  | { released: false; terminalStatus: KiloPassScheduledChangeStatus };

/**
 * Releases a Stripe schedule, treating an already-terminal schedule as
 * idempotent success. Concurrent requests or webhooks can release the same
 * schedule first, so a release failure is confirmed against Stripe before it
 * is surfaced; any non-terminal failure rethrows the original error.
 */
async function releaseStripeScheduleOrConfirmTerminal(
  stripe: StripeSubscriptionSchedulesClient,
  scheduleId: string
): Promise<StripeScheduleReleaseOutcome> {
  try {
    await stripe.subscriptionSchedules.release(scheduleId);
    return { released: true, terminalStatus: null };
  } catch (error) {
    try {
      // Call retrieve as a method so the Stripe SDK receiver stays bound.
      const schedule = await stripe.subscriptionSchedules.retrieve?.(scheduleId);
      if (schedule) {
        const providerStatus = maybeMapStripeScheduleStatusToDb(schedule.status);
        if (providerStatus && isTerminalKiloPassScheduleStatus(providerStatus)) {
          return { released: false, terminalStatus: providerStatus };
        }
      }
    } catch {
      // Confirmation failed; surface the original release error below.
    }
    throw error;
  }
}

export async function releaseScheduledChangeForSubscription(params: {
  dbOrTx: DbOrTx;
  stripe: StripeSubscriptionSchedulesClient;
  stripeEventId?: string;
  stripeSubscriptionId: string;
  stripeScheduleIdIfMissingRow?: string;
  kiloUserIdIfMissingRow?: string | null;
  reason:
    | 'cancel_subscription'
    | 'cancel_scheduled_change'
    | 'schedule_change_replace'
    | 'invoice_paid'
    | 'invoice_terminal'
    | 'issue_yearly_remaining_credits'
    | 'schedule_change_creation_failed';
}): Promise<void> {
  const {
    dbOrTx,
    stripe,
    stripeEventId,
    stripeSubscriptionId,
    stripeScheduleIdIfMissingRow,
    kiloUserIdIfMissingRow,
    reason,
  } = params;

  const row = await dbOrTx.query.kilo_pass_scheduled_changes.findFirst({
    columns: {
      id: true,
      kilo_user_id: true,
      stripe_schedule_id: true,
      stripe_subscription_id: true,
      status: true,
    },
    where: and(
      eq(kilo_pass_scheduled_changes.stripe_subscription_id, stripeSubscriptionId),
      isNull(kilo_pass_scheduled_changes.deleted_at)
    ),
  });

  if (!row) {
    if (!stripeScheduleIdIfMissingRow) return;

    const releaseOutcome = await releaseStripeScheduleOrConfirmTerminal(
      stripe,
      stripeScheduleIdIfMissingRow
    );
    await appendKiloPassAuditLog(dbOrTx, {
      action: KiloPassAuditLogAction.StripeWebhookReceived,
      result: KiloPassAuditLogResult.Success,
      kiloUserId: kiloUserIdIfMissingRow ?? null,
      stripeEventId: stripeEventId ?? null,
      stripeSubscriptionId,
      payload: {
        scope: 'kilo_pass_scheduled_change',
        type: 'subscription_schedule.release',
        scheduledChangeId: null,
        scheduleId: stripeScheduleIdIfMissingRow,
        scheduleStatus: releaseOutcome.terminalStatus,
        reason,
        note: releaseOutcome.released
          ? 'released_without_db_row'
          : 'released_without_db_row_already_terminal',
      },
    });
    return;
  }

  // Safety: if the caller is trying to release a specific schedule id but the active DB row points
  // to a different schedule, do NOT release the active row's schedule.
  //
  // This is important for best-effort cleanup paths (e.g. schedule creation failed after Stripe
  // schedule creation, but before DB insert) where a concurrent request may have created its own
  // scheduled-change row. In that situation we only want to release the newly-created schedule
  // (passed explicitly), not the concurrently-created one tracked in DB.
  if (stripeScheduleIdIfMissingRow && stripeScheduleIdIfMissingRow !== row.stripe_schedule_id) {
    const releaseOutcome = await releaseStripeScheduleOrConfirmTerminal(
      stripe,
      stripeScheduleIdIfMissingRow
    );
    await appendKiloPassAuditLog(dbOrTx, {
      action: KiloPassAuditLogAction.StripeWebhookReceived,
      result: KiloPassAuditLogResult.Success,
      kiloUserId: kiloUserIdIfMissingRow ?? null,
      stripeEventId: stripeEventId ?? null,
      stripeSubscriptionId,
      payload: {
        scope: 'kilo_pass_scheduled_change',
        type: 'subscription_schedule.release',
        scheduledChangeId: null,
        scheduleId: stripeScheduleIdIfMissingRow,
        scheduleStatus: releaseOutcome.terminalStatus,
        reason,
        note: releaseOutcome.released
          ? 'released_schedule_id_mismatch'
          : 'released_schedule_id_mismatch_already_terminal',
        activeScheduledChangeId: row.id,
        activeScheduleId: row.stripe_schedule_id,
        activeScheduleStatus: row.status,
      },
    });
    return;
  }

  // Soft-delete first so that if Stripe release fails, callers can safely retry.
  // Also update status to `released` to reflect intent (even if Stripe later fails,
  // we revert this along with the soft-delete).
  const claimedRows = await dbOrTx
    .update(kilo_pass_scheduled_changes)
    .set({ ...auto_deleted_at, status: KiloPassScheduledChangeStatus.Released })
    .where(
      and(
        eq(kilo_pass_scheduled_changes.id, row.id),
        isNull(kilo_pass_scheduled_changes.deleted_at),
        not(inArray(kilo_pass_scheduled_changes.status, KILO_PASS_TERMINAL_SCHEDULE_STATUSES))
      )
    )
    .returning({ id: kilo_pass_scheduled_changes.id });

  // Another caller or webhook won the state transition after our initial read.
  // Confirm a durable provider outcome before reporting idempotent success.
  if (claimedRows.length === 0) {
    // Method call keeps the Stripe SDK receiver bound.
    const schedule = await stripe.subscriptionSchedules.retrieve?.(row.stripe_schedule_id);
    if (schedule) {
      const providerStatus = maybeMapStripeScheduleStatusToDb(schedule.status);
      if (providerStatus && isTerminalKiloPassScheduleStatus(providerStatus)) return;
    }
    throw new Error(`Kilo Pass scheduled change release already in progress: ${row.id}`);
  }

  try {
    await stripe.subscriptionSchedules.release(row.stripe_schedule_id);
  } catch (error) {
    let providerStatus: KiloPassScheduledChangeStatus | null = null;
    let providerStateError: unknown = null;
    try {
      // Method call keeps the Stripe SDK receiver bound.
      const schedule = await stripe.subscriptionSchedules.retrieve?.(row.stripe_schedule_id);
      if (schedule) {
        providerStatus = maybeMapStripeScheduleStatusToDb(schedule.status);
      }
    } catch (retrieveError) {
      providerStateError = retrieveError;
    }

    if (providerStatus && isTerminalKiloPassScheduleStatus(providerStatus)) {
      await dbOrTx
        .update(kilo_pass_scheduled_changes)
        .set({ status: providerStatus })
        .where(
          and(
            eq(kilo_pass_scheduled_changes.id, row.id),
            eq(kilo_pass_scheduled_changes.status, KiloPassScheduledChangeStatus.Released)
          )
        );

      await appendKiloPassAuditLog(dbOrTx, {
        action: KiloPassAuditLogAction.StripeWebhookReceived,
        result: KiloPassAuditLogResult.Success,
        kiloUserId: row.kilo_user_id,
        stripeEventId: stripeEventId ?? null,
        stripeSubscriptionId: row.stripe_subscription_id,
        payload: {
          scope: 'kilo_pass_scheduled_change',
          type: 'subscription_schedule.release',
          scheduledChangeId: row.id,
          scheduleId: row.stripe_schedule_id,
          scheduleStatus: providerStatus,
          reason,
          note: 'release_failed_but_provider_terminal',
        },
      });
      return;
    }

    // Revert the soft delete so the row remains visible and can be retried.
    await dbOrTx
      .update(kilo_pass_scheduled_changes)
      .set({ deleted_at: null, status: row.status })
      .where(
        and(
          eq(kilo_pass_scheduled_changes.id, row.id),
          eq(kilo_pass_scheduled_changes.status, KiloPassScheduledChangeStatus.Released)
        )
      );

    await appendKiloPassAuditLog(dbOrTx, {
      action: KiloPassAuditLogAction.StripeWebhookReceived,
      result: KiloPassAuditLogResult.Failed,
      kiloUserId: row.kilo_user_id,
      stripeEventId: stripeEventId ?? null,
      stripeSubscriptionId: row.stripe_subscription_id,
      payload: {
        scope: 'kilo_pass_scheduled_change',
        type: 'subscription_schedule.release',
        scheduledChangeId: row.id,
        scheduleId: row.stripe_schedule_id,
        scheduleStatus: row.status,
        reason,
        error: error instanceof Error ? error.message : String(error),
        providerStatus,
        providerStateError:
          providerStateError instanceof Error
            ? providerStateError.message
            : providerStateError
              ? String(providerStateError)
              : null,
      },
    });

    throw error;
  }

  await appendKiloPassAuditLog(dbOrTx, {
    action: KiloPassAuditLogAction.StripeWebhookReceived,
    result: KiloPassAuditLogResult.Success,
    kiloUserId: row.kilo_user_id,
    stripeEventId: stripeEventId ?? null,
    stripeSubscriptionId: row.stripe_subscription_id,
    payload: {
      scope: 'kilo_pass_scheduled_change',
      type: 'subscription_schedule.release',
      scheduledChangeId: row.id,
      scheduleId: row.stripe_schedule_id,
      scheduleStatus: row.status,
      reason,
    },
  });
}
