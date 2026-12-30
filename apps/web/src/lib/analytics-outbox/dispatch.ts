/**
 * Cron drainer for the durable analytics outbox (P2-A-04).
 *
 * One pass, in this order: reclaim stale claims, claim due rows, send, mark
 * delivered/retry/fail, purge, ledger backstop. The row transitions live in
 * `@kilocode/db/analytics-outbox`; this module orchestrates them and sends to
 * PostHog. Each send carries the deterministic `event_uuid` as the PostHog
 * event UUID so PostHog dedupes replayed at-least-once deliveries, and waits
 * for the client flush so a row is never marked delivered before PostHog has
 * it. Outside production the client is a no-op, so rows still advance.
 */
import 'server-only';

import { db } from '@kilocode/web-shared/lib/drizzle';
import { capturePostHogBatch } from '@kilocode/web-shared/lib/posthog';
import { sentryLogger } from '@kilocode/web-shared/lib/utils.server';
import {
  claimDueOutboxEvents,
  markOutboxDeliveredBatch,
  markOutboxRetryBatch,
  purgeExpired,
  reclaimStaleSendingEvents,
} from '@kilocode/db/analytics-outbox';
import type { AnalyticsEventOutboxRow } from '@kilocode/db/schema';

const logInfo = sentryLogger('analytics-outbox', 'info');
const logWarning = sentryLogger('analytics-outbox', 'warning');
const logError = sentryLogger('analytics-outbox', 'error');

const DEFAULT_CLAIM_LIMIT = 100;

/** Maximum events sent in one PostHog batch and marked in one DB update. */
const POSTHOG_BATCH_SIZE = 100;

export type AnalyticsOutboxDispatchSummary = {
  reclaimed: number;
  claimed: number;
  delivered: number;
  retried: number;
  failed: number;
  outboxDeliveredPurged: number;
  outboxFailedPurged: number;
  expiredUnsettledLedgerSettled: number;
};

type OutboxDispatchOutcome = 'delivered' | 'retried' | 'failed';

/**
 * Drains the analytics outbox in one cron pass and returns a per-step summary
 * for the cron route.
 */
export async function dispatchQueuedAnalyticsEvents(params?: {
  limit?: number;
}): Promise<AnalyticsOutboxDispatchSummary> {
  // Reclaim `sending` claims left behind by crashed drainers.
  const dispatchLimit = params?.limit ?? DEFAULT_CLAIM_LIMIT;
  const reclaimed = await reclaimStaleSendingEvents(db, dispatchLimit);
  for (const row of reclaimed) {
    logWarning('Reclaimed stale analytics outbox claim', outboxLogFields(row));
  }

  // Claim due `pending` rows in bounded batches and send each to PostHog.
  const counts: Record<OutboxDispatchOutcome, number> = { delivered: 0, retried: 0, failed: 0 };
  let claimedTotal = 0;
  let remaining = dispatchLimit;
  while (remaining > 0) {
    const claimed = await claimDueOutboxEvents(db, remaining);
    if (claimed.length === 0) {
      break;
    }
    claimedTotal += claimed.length;
    remaining -= claimed.length;
    for (let offset = 0; offset < claimed.length; offset += POSTHOG_BATCH_SIZE) {
      const batch = await dispatchOutboxBatch(claimed.slice(offset, offset + POSTHOG_BATCH_SIZE));
      counts.delivered += batch.delivered;
      counts.retried += batch.retried;
      counts.failed += batch.failed;
    }
  }

  // DEC-01 retention purge and the expired-unsettled ledger backstop.
  const purge = await purgeExpired(db);

  return { reclaimed: reclaimed.length, claimed: claimedTotal, ...counts, ...purge };
}

type OutboxBatchCounts = Record<OutboxDispatchOutcome, number>;

/**
 * Sends one claimed batch and drives its delivery mark in one DB update. Marks
 * are claim-fenced on each row's `claimed_at`, so a late mark from a reclaimed
 * claim is a no-op that leaves the row to the newer claim.
 */
async function dispatchOutboxBatch(
  rows: readonly AnalyticsEventOutboxRow[]
): Promise<OutboxBatchCounts> {
  const counts: OutboxBatchCounts = { delivered: 0, retried: 0, failed: 0 };
  const claimed: Array<{ row: AnalyticsEventOutboxRow; claimedAt: string }> = [];

  for (const row of rows) {
    if (!row.claimed_at) {
      // Unreachable through `claimDueOutboxEvents`, which always stamps the claim.
      logError('Analytics outbox row claimed without a claim token', outboxLogFields(row));
      counts.failed += 1;
      continue;
    }
    claimed.push({ row, claimedAt: row.claimed_at });
  }
  if (claimed.length === 0) {
    return counts;
  }

  try {
    await capturePostHogBatch(
      claimed.map(({ row }) => ({
        distinctId: row.distinct_id,
        event: row.event_name,
        properties: row.properties,
        uuid: row.event_uuid,
      }))
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    for (const { row } of claimed) {
      logError('Analytics outbox send failed', { ...outboxLogFields(row), error: message });
    }
    const results = await markOutboxRetryBatch(
      db,
      claimed.map(({ row, claimedAt }) => ({ eventId: row.id, claimedAt, error: message }))
    );
    for (const result of results) {
      counts[result.outcome] += 1;
    }
    // Rows absent from the result are stale senders whose claim was reclaimed
    // or is already terminal; the newer claim owns them, matching per-row
    // dispatch's retried accounting.
    counts.retried += claimed.length - results.length;
    return counts;
  }

  const delivered = await markOutboxDeliveredBatch(
    db,
    claimed.map(({ row, claimedAt }) => ({ eventId: row.id, claimedAt }))
  );
  const deliveredById = new Map(delivered.map(row => [row.id, row]));
  for (const { row } of claimed) {
    const marked = deliveredById.get(row.id);
    if (!marked) {
      // The claim was reclaimed and re-claimed mid-flight; the event was sent
      // and the newer claim owns the row now.
      logWarning(
        'Analytics outbox delivery mark skipped: claim already transitioned',
        outboxLogFields(row)
      );
    } else {
      logInfo('Delivered analytics outbox event', outboxLogFields(marked));
    }
    counts.delivered += 1;
  }
  return counts;
}

function outboxLogFields(row: AnalyticsEventOutboxRow): Record<string, unknown> {
  return {
    analytics_event_id: row.id,
    analytics_event_uuid: row.event_uuid,
    analytics_event_name: row.event_name,
    status: row.status,
    attempts: row.attempts,
    dispatch_source: 'cron',
  };
}
