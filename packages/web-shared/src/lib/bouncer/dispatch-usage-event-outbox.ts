/**
 * Delivery for the durable Bouncer usage-event outbox: `deliverBouncerUsageEventNow` is the
 * writer's immediate attempt and `dispatchQueuedBouncerUsageEvents` is the cron drainer. Both claim
 * through `@kilocode/db/bouncer-usage-event-outbox`, so they never send the same claim.
 */
import 'server-only';

import * as z from 'zod';

import { db } from '@kilocode/web-shared/lib/drizzle';
import { deliverUsageEventWireBody } from '@kilocode/web-shared/lib/bouncer/client';
import { primeBouncerAuth } from '@kilocode/web-shared/lib/bouncer/sts-auth';
import {
  DURABLE_OUTBOX_DEFAULT_BUDGET_MS,
  dispatchDurableOutboxPass,
  dispatchDurableOutboxRow,
  type DurableOutboxConfig,
  type DurableOutboxSummary,
} from '@kilocode/web-shared/lib/bouncer/outbox-dispatch';
import { sentryLogger, warnExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import {
  bouncerUsageEventInFlight,
  claimBouncerUsageEventByRequestId,
  claimDueBouncerUsageEvents,
  deleteBouncerUsageEvent,
  markBouncerUsageEventDelivered,
  markBouncerUsageEventFailed,
  markBouncerUsageEventRetry,
  purgeExpiredBouncerUsageEvents,
  reclaimStaleBouncerUsageEvents,
} from '@kilocode/db/bouncer-usage-event-outbox';
import { type BouncerUsageEventOutboxRow } from '@kilocode/db/schema';

const logWarning = sentryLogger('bouncer-usage-event-outbox', 'warning');
const logError = sentryLogger('bouncer-usage-event-outbox', 'error');

/** Total rows one pass may claim; also bounds the reclaim and purge batches. */
const DEFAULT_CLAIM_LIMIT = 200;
/** Rows dispatched at once per cron pass; matches the shared claim batch size. */
const DEFAULT_DISPATCH_CONCURRENCY = 10;

/**
 * Persisted JSON is untrusted at the dispatch boundary (an older deploy may have written it). Check
 * the essentials (the dedupe id and the payer or anonymous key) and forward every field untouched;
 * bouncer validates the rest.
 */
const usageEventBodySchema = z
  .object({ requestId: z.string().min(1) })
  .passthrough()
  .refine(body => typeof body.accountId === 'string' || body.tier === 'anonymous');

export type BouncerUsageEventOutboxDispatchSummary = DurableOutboxSummary;

const usageOutboxConfig: DurableOutboxConfig<
  BouncerUsageEventOutboxRow,
  Record<string, unknown>
> = {
  operations: {
    reclaimStale: reclaimStaleBouncerUsageEvents,
    claimDue: claimDueBouncerUsageEvents,
    markDelivered: markBouncerUsageEventDelivered,
    markFailed: markBouncerUsageEventFailed,
    markRetry: markBouncerUsageEventRetry,
    deleteClaimed: deleteBouncerUsageEvent,
    purgeExpired: purgeExpiredBouncerUsageEvents,
  },
  parsePayload: payload => {
    const parsed = usageEventBodySchema.safeParse(payload);
    return parsed.success ? parsed.data : null;
  },
  deliver: body => deliverUsageEventWireBody(body),
  eventName: 'usage-event',
  laneKey: row => row.id,
  logFields: outboxLogFields,
  logWarning,
  logError,
  logRetryFailure: (row, source, error) => {
    warnExceptInTest('Bouncer usage-event delivery failed', {
      source: 'bouncer-usage-event-outbox',
      ...outboxLogFields(row, source),
      error,
    });
  },
  logRetryExhausted: true,
};

/**
 * Claims and delivers the row the usage write just enqueued for `requestId`. Never throws.
 * Resolves true when the outbox owns the event (delivered now, or left pending for the cron
 * drainer), and false when no deliverable row exists (never written, already failed) or the lookup
 * failed, so the caller falls back to the best-effort send.
 */
export async function deliverBouncerUsageEventNow(requestId: string): Promise<boolean> {
  let row: BouncerUsageEventOutboxRow | null;
  try {
    row = await claimBouncerUsageEventByRequestId(db, requestId);
    // Unclaimable: the drainer holds it, it is terminal, or it was never written.
    if (!row) return await bouncerUsageEventInFlight(db, requestId);
  } catch (error) {
    logError('Bouncer usage-event outbox claim failed', {
      request_id: requestId,
      error: error instanceof Error ? error.name : String(error),
    });
    return false;
  }
  try {
    await dispatchDurableOutboxRow(row, 'immediate', usageOutboxConfig);
  } catch (error) {
    // The row stays claimed and the stale-claim window hands it back to the drainer.
    logError('Immediate bouncer usage-event delivery failed; the cron drainer retries it', {
      request_id: requestId,
      error: error instanceof Error ? error.name : String(error),
    });
  }
  return true;
}

/** Drains the usage-event outbox in one cron pass and returns a per-step summary. */
export async function dispatchQueuedBouncerUsageEvents(params?: {
  limit?: number;
  budgetMs?: number;
  concurrency?: number;
}): Promise<BouncerUsageEventOutboxDispatchSummary> {
  const limit = params?.limit ?? DEFAULT_CLAIM_LIMIT;
  const budgetMs = params?.budgetMs ?? DURABLE_OUTBOX_DEFAULT_BUDGET_MS;
  const requestedConcurrency = params?.concurrency;
  const concurrency =
    requestedConcurrency === undefined ||
    !Number.isFinite(requestedConcurrency) ||
    requestedConcurrency < 1
      ? DEFAULT_DISPATCH_CONCURRENCY
      : Math.floor(requestedConcurrency);
  primeBouncerAuth('bouncer:usage.write');
  return dispatchDurableOutboxPass(usageOutboxConfig, { limit, budgetMs, concurrency });
}

function outboxLogFields(
  row: BouncerUsageEventOutboxRow,
  source: 'immediate' | 'cron'
): Record<string, unknown> {
  return {
    outbox_id: row.id,
    request_id: row.request_id,
    status: row.status,
    attempts: row.attempts,
    dispatch_source: source,
  };
}
