import { CODE_REVIEW_IN_FLIGHT_STATUSES } from '@kilocode/app-shared/code-review';
import { cloud_agent_code_reviews } from '@kilocode/db/schema';
import { sql, type SQL } from 'drizzle-orm';
import {
  STALE_QUEUED_CODE_REVIEW_MINUTES,
  STALE_RUNNING_CODE_REVIEW_MINUTES,
} from './dispatch-thresholds';

export {
  STALE_QUEUED_CODE_REVIEW_MINUTES,
  STALE_RUNNING_CODE_REVIEW_MINUTES,
} from './dispatch-thresholds';

export const MAX_CONCURRENT_CODE_REVIEWS_PER_ORG = 50;
export const MAX_CONCURRENT_CODE_REVIEWS_PER_FUNDED_USER = 3;
export const MAX_CONCURRENT_CODE_REVIEWS_PER_DEFAULT_USER = 1;
export const FUNDED_CODE_REVIEW_BALANCE_THRESHOLD_MICRODOLLARS = 5_000_000;

const [PENDING_CODE_REVIEW_STATUS, QUEUED_CODE_REVIEW_STATUS, RUNNING_CODE_REVIEW_STATUS] =
  CODE_REVIEW_IN_FLIGHT_STATUSES;

/**
 * Statuses a review can hold while it still has work outstanding.
 *
 * A review in one of these states can still move; the states it can move to are
 * {@link TERMINAL_CODE_REVIEW_STATUSES}. In-flight predicates reference the
 * per-status members above instead of repeating their literals, so renaming a
 * status is a single edit. A new in-flight status still needs its own predicate
 * in the dispatch conditions, because each status is compared on a different
 * timestamp.
 */
export const NON_TERMINAL_CODE_REVIEW_STATUSES = CODE_REVIEW_IN_FLIGHT_STATUSES;

type NonTerminalCodeReviewStatus = (typeof NON_TERMINAL_CODE_REVIEW_STATUSES)[number];

export function isNonTerminalCodeReviewStatus(status: string): boolean {
  return (NON_TERMINAL_CODE_REVIEW_STATUSES as readonly string[]).includes(status);
}

/**
 * Statuses a review holds once it has stopped moving, i.e. the complement of
 * {@link NON_TERMINAL_CODE_REVIEW_STATUSES} among the statuses this app
 * persists.
 *
 * `interrupted` is deliberately absent: it is listed in
 * `CODE_REVIEW_STATUSES` for clients and legacy rows, but the status callback
 * maps a cloud-agent `interrupted` to `cancelled` before persisting, so no
 * review row this app writes holds it. Leaving it out keeps the auto
 * `completed_at` stamp tied to the statuses that actually end a review.
 */
export const TERMINAL_CODE_REVIEW_STATUSES = ['completed', 'failed', 'cancelled'] as const;

export type TerminalCodeReviewStatus = (typeof TERMINAL_CODE_REVIEW_STATUSES)[number];

export function isTerminalCodeReviewStatus(status: string): status is TerminalCodeReviewStatus {
  return (TERMINAL_CODE_REVIEW_STATUSES as readonly string[]).includes(status);
}

/**
 * Renders the in-flight status literals for raw SQL that cannot use
 * `inArray` — CTEs that filter an aliased column such as `attempts.status`.
 */
export function nonTerminalCodeReviewStatusListSql(): SQL {
  return sql.raw(NON_TERMINAL_CODE_REVIEW_STATUSES.map(status => `'${status}'`).join(', '));
}

/**
 * Matches one in-flight status, so a renamed member of
 * {@link NON_TERMINAL_CODE_REVIEW_STATUSES} reaches these predicates too.
 */
function inFlightCodeReviewStatusSql(status: NonTerminalCodeReviewStatus): SQL {
  return sql`${cloud_agent_code_reviews.status} = ${status}`;
}

/** Pending work younger than this is left to its inline dispatch. */
export const CRON_PENDING_CODE_REVIEW_MIN_AGE_MINUTES = 60;
/**
 * Pending work older than this leaves the cron drain for the reaper.
 *
 * A row that cannot finish (for example a deterministic pre-state worker
 * rejection that releases the claim every run) would otherwise retry forever,
 * and every reserve/release refreshes `updated_at`, so the reaper's staleness
 * check never selects it. Once the cron stops touching the row, `updated_at`
 * ages past the reaper threshold and the reaper closes it. The reaper uses the
 * same value as its threshold.
 */
export const CRON_PENDING_CODE_REVIEW_MAX_AGE_HOURS = 48;

/**
 * Age bounds for pending work a scheduled drain may reconsider.
 *
 * `createdAtBefore` is the minimum age: a review created after that time is
 * still covered by its inline dispatch, so the drain leaves it alone.
 * `createdAtAfter` is the maximum age: past it the reaper owns the row.
 * Direct dispatch paths pass no window at all.
 */
export type PendingCodeReviewCreatedAtWindow = {
  createdAtBefore: SQL;
  createdAtAfter?: SQL;
};

/** Canonical review liveness timestamp shared by staleness, dispatch, alerting, and telemetry. */
export function codeReviewActivityTimestampSql(): SQL {
  return sql`COALESCE(${cloud_agent_code_reviews.started_at}, ${cloud_agent_code_reviews.updated_at}, ${cloud_agent_code_reviews.created_at})`;
}

export function staleQueuedCodeReviewCutoffSql() {
  return sql`now() - interval '${sql.raw(String(STALE_QUEUED_CODE_REVIEW_MINUTES))} minutes'`;
}

export function staleRunningCodeReviewCutoffSql() {
  return sql`now() - interval '${sql.raw(String(STALE_RUNNING_CODE_REVIEW_MINUTES))} minutes'`;
}

export function cronPendingCodeReviewCreatedAtWindowSql(): PendingCodeReviewCreatedAtWindow {
  return {
    createdAtAfter: sql`now() - interval '${sql.raw(String(CRON_PENDING_CODE_REVIEW_MAX_AGE_HOURS))} hours'`,
    createdAtBefore: sql`now() - interval '${sql.raw(String(CRON_PENDING_CODE_REVIEW_MIN_AGE_MINUTES))} minutes'`,
  };
}

export function reconsiderableCodeReviewWorkCondition(
  staleQueuedCutoff = staleQueuedCodeReviewCutoffSql(),
  pendingCreatedAtWindow?: PendingCodeReviewCreatedAtWindow
) {
  const pendingClause = pendingCreatedAtWindow
    ? sql`(
        ${inFlightCodeReviewStatusSql(PENDING_CODE_REVIEW_STATUS)}
        AND ${cloud_agent_code_reviews.created_at} <= ${pendingCreatedAtWindow.createdAtBefore}
        ${
          pendingCreatedAtWindow.createdAtAfter
            ? sql`AND ${cloud_agent_code_reviews.created_at} >= ${pendingCreatedAtWindow.createdAtAfter}`
            : sql``
        }
      )`
    : inFlightCodeReviewStatusSql(PENDING_CODE_REVIEW_STATUS);

  return sql`(
    ${pendingClause}
    OR (
      ${inFlightCodeReviewStatusSql(QUEUED_CODE_REVIEW_STATUS)}
      AND ${cloud_agent_code_reviews.updated_at} < ${staleQueuedCutoff}
    )
  )`;
}

export function activeCodeReviewWorkCondition(
  staleQueuedCutoff = staleQueuedCodeReviewCutoffSql(),
  staleRunningCutoff = staleRunningCodeReviewCutoffSql()
) {
  return sql`(
    (
      ${inFlightCodeReviewStatusSql(RUNNING_CODE_REVIEW_STATUS)}
      AND ${codeReviewActivityTimestampSql()} >= ${staleRunningCutoff}
    )
    OR (
      ${inFlightCodeReviewStatusSql(QUEUED_CODE_REVIEW_STATUS)}
      AND ${cloud_agent_code_reviews.updated_at} >= ${staleQueuedCutoff}
    )
  )`;
}
