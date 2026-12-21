import {
  cloud_agent_code_review_attempts,
  cloud_agent_code_reviews,
  type CloudAgentCodeReview,
} from '@kilocode/db/schema';
import { and, asc, count, eq, inArray, sql } from 'drizzle-orm';
import { captureException } from '@sentry/nextjs';

import { db } from '@kilocode/web-shared/lib/drizzle';
import { settleCodeReviewLedgerRowOn } from '@/lib/code-reviews/code-review-ledger';
import { NON_TERMINAL_CODE_REVIEW_STATUSES } from '@/lib/code-reviews/dispatch/dispatch-constants';
import { CRON_PENDING_CODE_REVIEW_MAX_AGE_HOURS } from '@/lib/code-reviews/dispatch/dispatch-constants';
import { closeReviewProviderGate } from '@/lib/code-reviews/provider-gate';
import { logExceptInTest } from '@kilocode/web-shared/lib/utils.server';

/**
 * How long a review may sit in a non-terminal state before the reaper closes it.
 *
 * Far past anything legitimate: capacity waits resolve in minutes to hours, and
 * the cron drain stops reconsidering pending work at this age so the row can
 * reach this backstop. The reaper closes work nothing else can finish.
 */
export const REAP_STALE_REVIEW_HOURS = CRON_PENDING_CODE_REVIEW_MAX_AGE_HOURS;

/**
 * Upper bound on rows closed per invocation.
 *
 * Needed for two independent reasons. Each reaped review can cost a platform
 * API call against a per-installation rate limit. And the alerting detector
 * measures failure rate in a 30 minute window keyed on completion time, so an
 * uncapped first drain would register thousands of failures at once and read
 * as an incident.
 */
export const REAP_DEFAULT_BATCH_SIZE = 25;

/**
 * Time after which the run stops claiming new rows.
 *
 * The cron route that calls the reaper has a 300 s `maxDuration`. A row is
 * terminal in the database before its provider cleanup, so a run cut off by
 * that limit would leave the row's check open until a later run. This budget
 * leaves room for every claimed row's cleanup to finish. Rows that are not
 * claimed stay selectable for the next cron run.
 */
const REAP_CLAIM_BUDGET_MS = 180_000;

/**
 * Worst provider work one claimed row can add: a merge request read, a second
 * read only when its pipelines are needed, and the status post, each bounded by
 * the 30 s GitLab request timeout. A row is claimed only while the rest of the
 * budget can cover this.
 */
const REAP_ROW_PROVIDER_WORST_CASE_MS = 90_000;

const REAP_TERMINAL_REASON = 'abandoned';
const REAP_ERROR_MESSAGE = 'Stopped by Kilo after the review never reached a terminal state';
const REAP_GATE_CLOSURE = {
  checkConclusion: 'timed_out',
  checkTitle: 'Kilo Code Review stopped',
  summary: 'This review did not finish and was closed by Kilo.',
} as const;

export type ReapStaleReviewsSummary = {
  selected: number;
  terminalized: number;
  checksClosed: number;
  providerFailures: number;
  /**
   * Stale rows still waiting after this run. A saturated batch alone cannot
   * distinguish a backlog of dozens from one of thousands; this is the number
   * to watch while the initial drain runs (visible in the Completed log line
   * and the cron response).
   */
  remaining: number;
};

/**
 * Reviews whose last sign of life is older than the reap threshold.
 *
 * The COALESCE mirrors the one the dispatcher uses for staleness, so a row that
 * was updated recently is not reaped purely because it was created long ago.
 *
 * Oldest first: with no notification attached to a reap, there is no freshness
 * window to protect, and the rows that have been spinning a provider-side check
 * the longest are the most useful ones to close first.
 */
export function staleReviewCondition() {
  return and(
    inArray(cloud_agent_code_reviews.status, [...NON_TERMINAL_CODE_REVIEW_STATUSES]),
    sql`COALESCE(
      ${cloud_agent_code_reviews.started_at},
      ${cloud_agent_code_reviews.updated_at},
      ${cloud_agent_code_reviews.created_at}
    ) < now() - interval '${sql.raw(String(REAP_STALE_REVIEW_HOURS))} hours'`
  );
}

function selectStaleReviews(limit: number) {
  return db
    .select()
    .from(cloud_agent_code_reviews)
    .where(staleReviewCondition())
    .orderBy(asc(cloud_agent_code_reviews.created_at))
    .limit(limit);
}

/** Shares the selection predicate so the depth count cannot drift from it. */
async function countRemainingStaleReviews(): Promise<number> {
  const [row] = await db
    .select({ remaining: count() })
    .from(cloud_agent_code_reviews)
    .where(staleReviewCondition());
  return Number(row?.remaining) || 0;
}

/**
 * Claim a review terminally, but only if nothing has touched it since selection.
 *
 * The whole batch is selected up front and then walked with provider calls in
 * between, so minutes can pass before a given row is claimed. A status check on
 * its own is not enough: the inline dispatch path has no age bound, so an owner
 * becoming active mid-batch can legitimately re-dispatch one of these very rows,
 * and the reaper would then kill a live review and null the reservation the real
 * callback depends on.
 *
 * Matching on the snapshot's `updated_at` makes the claim an optimistic lock:
 * every write to this table refreshes that column, so any intervening dispatch,
 * callback, or supersede invalidates the claim and the row is skipped this run.
 *
 * On a successful claim the review's own non-terminal attempts are closed with
 * it, the same way the supersede path closes both tables together. Left open,
 * they would count as in-progress work forever in every attempt-level query.
 *
 * The ledger settle runs inside this transaction too. A transient settle
 * failure throws, rolling back the terminalize so the review stays non-terminal
 * and a later reaper run retries both; a missing admit row is not a failure and
 * skips. Settling outside the transaction would lose the event permanently,
 * because the selection predicate excludes terminal rows from every later run.
 */
async function terminalizeReview(review: CloudAgentCodeReview): Promise<boolean> {
  const now = new Date().toISOString();
  // One transaction: a crash between the two writes would otherwise leave the
  // review terminal with its attempts still running, permanently, because the
  // parent is no longer selectable so nothing would ever revisit them.
  return await db.transaction(async tx => {
    const claimed = await tx
      .update(cloud_agent_code_reviews)
      .set({
        status: 'failed',
        terminal_reason: REAP_TERMINAL_REASON,
        error_message: REAP_ERROR_MESSAGE,
        dispatch_reservation_id: null,
        completed_at: now,
        updated_at: now,
      })
      .where(
        and(
          eq(cloud_agent_code_reviews.id, review.id),
          inArray(cloud_agent_code_reviews.status, [...NON_TERMINAL_CODE_REVIEW_STATUSES]),
          eq(cloud_agent_code_reviews.updated_at, review.updated_at)
        )
      )
      .returning({ id: cloud_agent_code_reviews.id });

    if (claimed.length === 0) return false;

    await tx
      .update(cloud_agent_code_review_attempts)
      .set({
        status: 'failed',
        terminal_reason: REAP_TERMINAL_REASON,
        error_message: REAP_ERROR_MESSAGE,
        completed_at: now,
        updated_at: now,
      })
      .where(
        and(
          eq(cloud_agent_code_review_attempts.code_review_id, review.id),
          inArray(cloud_agent_code_review_attempts.status, [...NON_TERMINAL_CODE_REVIEW_STATUSES])
        )
      );

    // The review is now terminal in this transaction, so settle the ledger row
    // atomically with the terminalize. A settle failure rolls back the claim.
    await settleCodeReviewLedgerRowOn(tx, {
      reviewId: review.id,
      status: 'failed',
      terminalReason: REAP_TERMINAL_REASON,
      triggerSource: review.trigger_source,
    });

    return true;
  });
}

/**
 * Close out reviews that have sat in a non-terminal state past the threshold.
 *
 * Deliberately janitorial: it does not diagnose why a review stranded, only
 * that nothing is going to finish it. All provider work runs inside a per-row
 * catch, so one unreachable installation, malformed legacy row, or suspended
 * integration cannot stall the rest of the batch. Those failures are expected
 * for part of the backlog and are counted rather than retried; the row is
 * already terminal by then either way.
 */
export async function reapStaleCodeReviews(
  batchSize: number = REAP_DEFAULT_BATCH_SIZE
): Promise<ReapStaleReviewsSummary> {
  const startedAt = Date.now();
  const stale = await selectStaleReviews(batchSize);
  const summary: ReapStaleReviewsSummary = {
    selected: stale.length,
    terminalized: 0,
    checksClosed: 0,
    providerFailures: 0,
    remaining: 0,
  };

  for (const review of stale) {
    // Stop before claiming when this row's cleanup might not fit the budget.
    // An unclaimed row stays selectable, so the next run picks it up.
    if (Date.now() - startedAt + REAP_ROW_PROVIDER_WORST_CASE_MS > REAP_CLAIM_BUDGET_MS) break;

    // Claim first. Everything after this is best-effort cleanup, and a provider
    // call that fails must not leave the row selectable forever. The ledger
    // settle runs inside the claim transaction (see `terminalizeReview`).
    if (!(await terminalizeReview(review))) continue;
    summary.terminalized += 1;

    try {
      if (await closeReviewProviderGate(review, REAP_GATE_CLOSURE)) summary.checksClosed += 1;
    } catch (error) {
      summary.providerFailures += 1;
      logExceptInTest('[reap-stale-reviews] Failed to close provider gate', {
        reviewId: review.id,
        repo: review.repo_full_name,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  summary.remaining = await countRemainingStaleReviews();

  if (summary.providerFailures > 0) {
    captureException(new Error('Stale code review reap completed with provider failures'), {
      level: 'info',
      tags: { operation: 'reap-stale-code-reviews' },
      extra: { ...summary },
    });
  }

  logExceptInTest('[reap-stale-reviews] Completed', summary);
  return summary;
}
