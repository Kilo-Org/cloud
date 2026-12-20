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
import PostHogClient, { flushPostHog } from '@kilocode/web-shared/lib/posthog';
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

type OutboxDispatchCounts = Record<OutboxDispatchOutcome, number>;

type ClaimedRetryCandidate = {
  row: AnalyticsEventOutboxRow;
  claimedAt: string;
  error: string;
};

/**
 * Drains the analytics outbox in one cron pass and returns a per-step summary
 * for the cron route.
 */
export async function dispatchQueuedAnalyticsEvents(params?: {
  limit?: number;
}): Promise<AnalyticsOutboxDispatchSummary> {
  // Reclaim `sending` claims left behind by crashed drainers.
  const reclaimed = await reclaimStaleSendingEvents(db);
  for (const row of reclaimed) {
    logWarning('Reclaimed stale analytics outbox claim', outboxLogFields(row));
  }

  // Claim due `pending` rows in bounded batches and send each to PostHog.
  const counts: OutboxDispatchCounts = { delivered: 0, retried: 0, failed: 0 };
  let claimedTotal = 0;
  let remaining = params?.limit ?? DEFAULT_CLAIM_LIMIT;
  while (remaining > 0) {
    const claimed = await claimDueOutboxEvents(db, remaining);
    if (claimed.length === 0) {
      break;
    }
    claimedTotal += claimed.length;
    remaining -= claimed.length;
    const batchCounts = await dispatchOutboxBatch(claimed);
    counts.delivered += batchCounts.delivered;
    counts.retried += batchCounts.retried;
    counts.failed += batchCounts.failed;
  }

  // DEC-01 retention purge and the expired-unsettled ledger backstop.
  const purge = await purgeExpired(db);

  return { reclaimed: reclaimed.length, claimed: claimedTotal, ...counts, ...purge };
}

/**
 * Sends one claimed batch and drives its delivery marks in bulk. Marks are
 * claim-fenced on `claimed_at`, so a late mark from a reclaimed claim is a
 * no-op that leaves the row to the newer claim.
 */
async function dispatchOutboxBatch(rows: AnalyticsEventOutboxRow[]): Promise<OutboxDispatchCounts> {
  const counts: OutboxDispatchCounts = { delivered: 0, retried: 0, failed: 0 };
  const captured: Array<{ row: AnalyticsEventOutboxRow; claimedAt: string }> = [];
  const captureFailures: ClaimedRetryCandidate[] = [];

  for (const row of rows) {
    const claimedAt = row.claimed_at;
    if (!claimedAt) {
      // Unreachable through `claimDueOutboxEvents`, which always stamps the claim.
      logError('Analytics outbox row claimed without a claim token', outboxLogFields(row));
      counts.failed += 1;
      continue;
    }

    try {
      PostHogClient().capture({
        distinctId: row.distinct_id,
        event: row.event_name,
        properties: row.properties,
        uuid: row.event_uuid,
      });
      captured.push({ row, claimedAt });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logError('Analytics outbox send failed', { ...outboxLogFields(row), error: message });
      captureFailures.push({ row, claimedAt, error: message });
    }
  }

  let flushError: string | null = null;
  if (captured.length > 0) {
    try {
      await flushPostHog();
    } catch (error) {
      flushError = error instanceof Error ? error.message : String(error);
      for (const { row } of captured) {
        logError('Analytics outbox send failed', { ...outboxLogFields(row), error: flushError });
      }
    }
  }

  if (flushError === null) {
    if (captured.length > 0) {
      const deliveredRows = await markOutboxDeliveredBatch(
        db,
        captured.map(({ row, claimedAt }) => ({ eventId: row.id, claimedAt }))
      );
      const deliveredById = new Map(deliveredRows.map(row => [row.id, row]));
      for (const { row } of captured) {
        const delivered = deliveredById.get(row.id);
        if (!delivered) {
          // The claim was reclaimed and re-claimed mid-flight; the event was
          // sent and the newer claim owns the row now.
          logWarning(
            'Analytics outbox delivery mark skipped: claim already transitioned',
            outboxLogFields(row)
          );
        } else {
          logInfo('Delivered analytics outbox event', outboxLogFields(delivered));
        }
        counts.delivered += 1;
      }
    }
    if (captureFailures.length > 0) {
      await markRetryBatch(captureFailures, counts);
    }
  } else {
    await markRetryBatch(
      [
        ...captureFailures,
        ...captured.map(({ row, claimedAt }) => ({ row, claimedAt, error: flushError })),
      ],
      counts
    );
  }

  return counts;
}

/**
 * Marks captured rows for retry/failure in one bulk claim-fenced update. A
 * missing result means a stale sender: the claim was reclaimed or the row is
 * already terminal, so the newer claim owns the retry and this outcome counts
 * as retried (matching the single-row drainer behavior).
 */
async function markRetryBatch(
  candidates: ClaimedRetryCandidate[],
  counts: OutboxDispatchCounts
): Promise<void> {
  if (candidates.length === 0) return;

  const results = await markOutboxRetryBatch(
    db,
    candidates.map(({ row, claimedAt, error }) => ({
      eventId: row.id,
      claimedAt,
      error,
    }))
  );
  const resultsById = new Map(results.map(result => [result.row.id, result.outcome]));
  for (const { row } of candidates) {
    if (resultsById.get(row.id) === 'failed') {
      counts.failed += 1;
    } else {
      counts.retried += 1;
    }
  }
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
