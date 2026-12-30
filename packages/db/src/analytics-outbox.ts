/**
 * Durable analytics outbox state machine (P2-A-04).
 *
 * Modeled on `user_affiliate_events` + `dispatchQueuedAffiliateEvents`
 * (adapted, not imported). Rows are inserted ONLY by the operation-ledger
 * settle helpers in `operation-ledger.ts`; this module moves rows through the
 * delivery states:
 *
 * - `pending` → (claim) → `sending` → (delivered) → `delivered`
 * - `sending` → (send error) → backoff retry → `pending` with `next_attempt_at`
 * - `pending` → ... after `OUTBOX_MAX_ATTEMPTS` attempts → `failed`
 * - `sending` claims older than `OUTBOX_STALE_SENDING_WINDOW_MS` → reclaimed to `pending`
 *
 * Delivery marks (`markOutboxDelivered`, `markOutboxRetry`, `markOutboxFailed`)
 * are fenced on the claim: each takes the `claimed_at` token returned by the
 * claim and updates only while the row is still that `sending` claim. A late
 * mark from a sender whose claim was reclaimed and re-claimed is a no-op.
 *
 * `purgeExpired` enforces DEC-01 retention (delivered rows after 7 days,
 * failed rows after 30 days), deletes expired terminal ledger rows across all
 * domains in bounded oldest-expired batches per terminal status (except
 * generation-pinned session teardown rows), and deletes expired `sandbox_v1`
 * receipts without a live claim in bounded oldest-expired batches. The ledger
 * backstop settles other non-terminal ledger rows past `expires_at` as
 * `failed` with `outcome_code: 'expired_unsettled'` (operational residue,
 * never a user outcome event).
 *
 * Delivery is at-least-once; duplicates are possible only in the crash window
 * between send and mark, deduplicated by PostHog on the deterministic
 * `event_uuid` where supported.
 */
import { and, inArray, ne, not, or, sql } from 'drizzle-orm';

import type { LedgerDatabase } from './operation-ledger';
import {
  DEFAULT_OUTBOX_INITIAL_RETRY_BACKOFF_MS,
  DEFAULT_OUTBOX_MAX_ATTEMPTS,
  DEFAULT_OUTBOX_MAX_RETRY_BACKOFF_MS,
  DEFAULT_OUTBOX_PURGE_LIMIT,
  DEFAULT_OUTBOX_STALE_SENDING_WINDOW_MS,
  outboxClaimFence,
  outboxDeliveredSet,
  outboxFailedSet,
  outboxRetryOutcome,
  outboxRetrySet,
  purgeTerminalOutboxPair,
  staleSendingClaimSql,
  type OutboxRetryOutcome,
} from './outbox-retention';
import {
  OPERATION_NON_TERMINAL_STATUSES,
  OPERATION_STATUS_FAILED,
  OPERATION_TERMINAL_STATUSES,
  generationPinnedSessionDeleteSql,
} from './operation-ledger';
import { analytics_event_outbox, operation_ledgers, type AnalyticsEventOutboxRow } from './schema';

// ----- constants -----------------------------------------------------------

/** A row fails terminally after this many send attempts. */
export const OUTBOX_MAX_ATTEMPTS = DEFAULT_OUTBOX_MAX_ATTEMPTS;

/** A `sending` claim older than this is stale and gets reclaimed. */
export const OUTBOX_STALE_SENDING_WINDOW_MS = DEFAULT_OUTBOX_STALE_SENDING_WINDOW_MS;

/** Retry backoff constants (same shape as the affiliate event drainer). */
export const OUTBOX_INITIAL_RETRY_BACKOFF_MS = DEFAULT_OUTBOX_INITIAL_RETRY_BACKOFF_MS;
export const OUTBOX_MAX_RETRY_BACKOFF_MS = DEFAULT_OUTBOX_MAX_RETRY_BACKOFF_MS;

/** DEC-01 retention windows. */
export const OUTBOX_DELIVERED_RETENTION_DAYS = 7;
export const OUTBOX_FAILED_RETENTION_DAYS = 30;

/** Outcome code written by the cron backstop for expired non-terminal rows. */
export const EXPIRED_UNSETTLED_OUTCOME_CODE = 'expired_unsettled';

/** Maximum number of terminal rows deleted per status in one retention pass. */
export const OUTBOX_PURGE_LIMIT = DEFAULT_OUTBOX_PURGE_LIMIT;

/** Maximum number of stale `sending` rows reclaimed in one pass by default. */
export const OUTBOX_RECLAIM_LIMIT = 100;

// ----- result types -----------------------------------------------------------

export type OutboxRetryResult = OutboxRetryOutcome<AnalyticsEventOutboxRow>;

export type PurgeExpiredResult = {
  outboxDeliveredPurged: number;
  outboxFailedPurged: number;
  expiredUnsettledLedgerSettled: number;
};

// ----- claim ------------------------------------------------------------------

/**
 * Claims due `pending` rows in a bounded batch: transitions them to `sending`
 * with `claimed_at`, ordered oldest-first, `FOR UPDATE SKIP LOCKED` so
 * concurrent drainers never double-claim. A row is due when
 * `next_attempt_at` is null or in the past.
 */
export async function claimDueOutboxEvents(
  database: LedgerDatabase,
  limit: number
): Promise<AnalyticsEventOutboxRow[]> {
  return database
    .update(analytics_event_outbox)
    .set({
      status: 'sending',
      claimed_at: sql`now()`,
    })
    .where(sql`${analytics_event_outbox.id} IN (
      SELECT ${analytics_event_outbox.id}
      FROM ${analytics_event_outbox}
      WHERE ${analytics_event_outbox.status} = 'pending'
        AND coalesce(${analytics_event_outbox.next_attempt_at}, '-infinity'::timestamptz) <= now()
      ORDER BY ${analytics_event_outbox.created_at} ASC, ${analytics_event_outbox.id} ASC
      LIMIT ${limit}
      FOR UPDATE SKIP LOCKED
    )`)
    .returning();
}

// ----- terminal marks -----------------------------------------------------------

/**
 * Marks a claimed event delivered. The update is fenced on the claim token
 * `claimedAt`: it only matches while the row is still the `sending` claim
 * identified by that timestamp. A late mark from a sender whose claim was
 * stale-reclaimed and re-claimed, or a replay after delivery, affects zero
 * rows and returns null. Clears the claim and the retry clock; `delivered_at`
 * drives the 7-day purge.
 */
export async function markOutboxDelivered(
  database: LedgerDatabase,
  input: { eventId: string; claimedAt: string }
): Promise<AnalyticsEventOutboxRow | null> {
  const [updated] = await database
    .update(analytics_event_outbox)
    .set(outboxDeliveredSet())
    .where(
      outboxClaimFence(analytics_event_outbox, {
        id: input.eventId,
        claimedAt: input.claimedAt,
      })
    )
    .returning();
  return updated ?? null;
}

/**
 * Marks every claimed event in a batch delivered in one statement. The
 * predicate matches exact `(id, claimed_at)` pairs via `unnest`, so a stale
 * sender cannot update a reclaimed row even when another row in the same
 * batch carries the newer claim token; unmatched pairs are no-ops.
 */
export async function markOutboxDeliveredBatch(
  database: LedgerDatabase,
  inputs: readonly { eventId: string; claimedAt: string }[]
): Promise<AnalyticsEventOutboxRow[]> {
  if (inputs.length === 0) {
    return [];
  }

  const ids = inputs.map(input => input.eventId);
  const claimedAts = inputs.map(input => input.claimedAt);
  return database
    .update(analytics_event_outbox)
    .set(outboxDeliveredSet())
    .where(sql`${analytics_event_outbox.status} = 'sending'
      AND (${analytics_event_outbox.id}, ${analytics_event_outbox.claimed_at}) IN (
        SELECT claim.id, claim.claimed_at
        FROM unnest(
          ${sql.param(ids)}::uuid[],
          ${sql.param(claimedAts)}::timestamptz[]
        ) AS claim(id, claimed_at)
      )`)
    .returning();
}

/**
 * Marks every claimed event in a batch for backoff retry or terminal failure
 * in one atomic, claim-fenced update with the same per-row `attempts`,
 * backoff, and `OUTBOX_MAX_ATTEMPTS` transitions as `markOutboxRetry`. Exact
 * `(id, claimed_at)` pairs come from `unnest`; stale pairs affect zero rows
 * and are absent from the result.
 */
export async function markOutboxRetryBatch(
  database: LedgerDatabase,
  inputs: readonly { eventId: string; claimedAt: string; error?: string | null }[]
): Promise<OutboxRetryResult[]> {
  if (inputs.length === 0) {
    return [];
  }

  const ids = inputs.map(input => input.eventId);
  const claimedAts = inputs.map(input => input.claimedAt);
  const errors = inputs.map(input => input.error ?? null);
  const rows = await database
    .update(analytics_event_outbox)
    .set(
      outboxRetrySet(
        analytics_event_outbox,
        {
          maxAttempts: OUTBOX_MAX_ATTEMPTS,
          initialBackoffMs: OUTBOX_INITIAL_RETRY_BACKOFF_MS,
          maxBackoffMs: OUTBOX_MAX_RETRY_BACKOFF_MS,
        },
        sql`(
        SELECT claim.error
        FROM unnest(
          ${sql.param(ids)}::uuid[],
          ${sql.param(claimedAts)}::timestamptz[],
          ${sql.param(errors)}::text[]
        ) AS claim(id, claimed_at, error)
        WHERE claim.id = ${analytics_event_outbox.id}
          AND claim.claimed_at = ${analytics_event_outbox.claimed_at}
      )`
      )
    )
    .where(sql`${analytics_event_outbox.status} = 'sending'
      AND (${analytics_event_outbox.id}, ${analytics_event_outbox.claimed_at}) IN (
        SELECT claim.id, claim.claimed_at
        FROM unnest(
          ${sql.param(ids)}::uuid[],
          ${sql.param(claimedAts)}::timestamptz[]
        ) AS claim(id, claimed_at)
      )`)
    .returning();

  return rows.map(row => outboxRetryOutcome(row));
}

/**
 * Marks a claimed event for backoff retry or terminal failure in one atomic,
 * claim-fenced update. The `claimedAt` token in the WHERE clause covers the
 * whole transition: it matches only while the row is still the `sending`
 * claim identified by that timestamp. A stale sender's late retry — after its
 * claim was reclaimed and re-claimed, or after delivery — affects zero rows
 * and returns null instead of requeueing or failing the newer claim.
 *
 * The same statement increments `attempts` and computes the next state: when
 * the new attempt count reaches `OUTBOX_MAX_ATTEMPTS` the event transitions
 * to `failed` with `next_attempt_at` cleared; otherwise it returns to
 * `pending` with the exponential backoff deadline. Because both outcomes
 * commit in one UPDATE, a crash mid-transition cannot orphan the row in a
 * half-updated `sending` claim.
 */
export async function markOutboxRetry(
  database: LedgerDatabase,
  input: { eventId: string; claimedAt: string; error?: string | null }
): Promise<OutboxRetryResult | null> {
  const [row] = await database
    .update(analytics_event_outbox)
    .set(
      outboxRetrySet(
        analytics_event_outbox,
        {
          maxAttempts: OUTBOX_MAX_ATTEMPTS,
          initialBackoffMs: OUTBOX_INITIAL_RETRY_BACKOFF_MS,
          maxBackoffMs: OUTBOX_MAX_RETRY_BACKOFF_MS,
        },
        input.error ?? null
      )
    )
    .where(
      outboxClaimFence(analytics_event_outbox, {
        id: input.eventId,
        claimedAt: input.claimedAt,
      })
    )
    .returning();

  if (!row) {
    // The claim is no longer active (reclaimed, delivered, failed, or purged).
    return null;
  }

  return outboxRetryOutcome(row);
}

/**
 * Force-marks a claimed event failed (used for definitive, non-retryable send
 * errors). The update is fenced on the claim token `claimedAt`: it only
 * matches while the row is still the `sending` claim identified by that
 * timestamp; a late mark from a stale sender affects zero rows and returns
 * null. Increments `attempts` so the failure is visible in the count.
 */
export async function markOutboxFailed(
  database: LedgerDatabase,
  input: { eventId: string; claimedAt: string; error?: string | null }
): Promise<AnalyticsEventOutboxRow | null> {
  const [updated] = await database
    .update(analytics_event_outbox)
    .set(outboxFailedSet(analytics_event_outbox, input.error ?? null))
    .where(
      outboxClaimFence(analytics_event_outbox, {
        id: input.eventId,
        claimedAt: input.claimedAt,
      })
    )
    .returning();
  return updated ?? null;
}

// ----- reclaim -----------------------------------------------------------------

/**
 * Reclaims `sending` rows whose claim is older than
 * `OUTBOX_STALE_SENDING_WINDOW_MS`: they return to `pending` and become due
 * again. Covers the crash window where a drainer died after claiming.
 * Reclaims at most `limit` rows, oldest claim first, skipping rows locked by a
 * concurrent drainer.
 */
export async function reclaimStaleSendingEvents(
  database: LedgerDatabase,
  limit: number = OUTBOX_RECLAIM_LIMIT
): Promise<AnalyticsEventOutboxRow[]> {
  const boundedLimit = Math.max(1, Math.floor(limit));
  return database
    .update(analytics_event_outbox)
    .set({ status: 'pending', claimed_at: null })
    .where(sql`${analytics_event_outbox.id} IN (
      SELECT ${analytics_event_outbox.id}
      FROM ${analytics_event_outbox}
      WHERE ${analytics_event_outbox.status} = 'sending'
        AND ${staleSendingClaimSql(analytics_event_outbox.claimed_at, OUTBOX_STALE_SENDING_WINDOW_MS)}
      ORDER BY ${analytics_event_outbox.claimed_at} ASC, ${analytics_event_outbox.id} ASC
      LIMIT ${boundedLimit}
      FOR UPDATE SKIP LOCKED
    )`)
    .returning();
}

// ----- purge and backstop ---------------------------------------------------------

/**
 * Enforces DEC-01 retention and runs the `expired_unsettled` ledger backstop:
 * - deletes `delivered` outbox rows older than `OUTBOX_DELIVERED_RETENTION_DAYS` (7);
 * - deletes `failed` outbox rows older than `OUTBOX_FAILED_RETENTION_DAYS` (30);
 * - deletes up to `limit` expired `sandbox_v1` receipts without a live claim,
 *   oldest-expired first;
 * - deletes up to `limit` expired terminal ledger rows per terminal status
 *   across all domains, oldest-expired first, excluding generation-pinned
 *   session teardown rows;
 * - settles expired non-terminal ledger rows without a dedicated reconciler
 *   as `failed` with `outcome_code: 'expired_unsettled'` and no outbox event.
 */
export async function purgeExpired(
  database: LedgerDatabase,
  limit: number = OUTBOX_PURGE_LIMIT
): Promise<PurgeExpiredResult> {
  const boundedLimit = Math.min(Math.max(Math.floor(limit), 1), OUTBOX_PURGE_LIMIT);
  const { deliveredPurged: outboxDeliveredPurged, failedPurged: outboxFailedPurged } =
    await purgeTerminalOutboxPair(database, {
      table: analytics_event_outbox,
      deliveredRetentionDays: OUTBOX_DELIVERED_RETENTION_DAYS,
      failedRetentionDays: OUTBOX_FAILED_RETENTION_DAYS,
      limit: boundedLimit,
    });

  // Expired sandbox receipts are bounded and oldest-expired first. The literal
  // domain predicate lets the existing partial index supply the order so the
  // scan stops at the limit.
  await database.delete(operation_ledgers).where(sql`${operation_ledgers.id} IN (
    SELECT ${operation_ledgers.id}
    FROM ${operation_ledgers}
    WHERE ${operation_ledgers.domain} = 'sandbox_v1'
      AND ${operation_ledgers.expires_at} < now()
      AND ${or(
        not(inArray(operation_ledgers.status, OPERATION_NON_TERMINAL_STATUSES)),
        sql`${operation_ledgers.lease_expires_at} < now()`
      )}
    ORDER BY ${operation_ledgers.expires_at} ASC
    LIMIT ${boundedLimit}
  )`);

  // Expired terminal rows in every domain are bounded and oldest-expired first.
  // Literal per-status predicates let the (status, expires_at) index supply the
  // order so each scan stops at the limit. Generation-pinned session teardown
  // rows are exempt from expiry so the recorded outcome stays replayable.
  for (const status of OPERATION_TERMINAL_STATUSES) {
    const statusLiteral = sql.raw(`'${status.replaceAll("'", "''")}'`);
    await database.delete(operation_ledgers).where(sql`${operation_ledgers.id} IN (
      SELECT ${operation_ledgers.id}
      FROM ${operation_ledgers}
      WHERE ${operation_ledgers.status} = ${statusLiteral}
        AND ${operation_ledgers.expires_at} < now()
        AND NOT (${generationPinnedSessionDeleteSql()})
      ORDER BY ${operation_ledgers.expires_at} ASC
      LIMIT ${boundedLimit}
    )`);
  }

  const backstop = await database
    .update(operation_ledgers)
    .set({
      status: OPERATION_STATUS_FAILED,
      outcome_code: EXPIRED_UNSETTLED_OUTCOME_CODE,
      settled_at: sql`now()`,
    })
    .where(
      and(
        inArray(operation_ledgers.status, OPERATION_NON_TERMINAL_STATUSES),
        ne(operation_ledgers.domain, 'sandbox_v1'),
        sql`${operation_ledgers.expires_at} < now()`,
        // Runtime deletion is reconciled by Cloud Agent after it records the fenced identity.
        sql`NOT (${generationPinnedSessionDeleteSql()})`
      )
    );

  return {
    outboxDeliveredPurged,
    outboxFailedPurged,
    expiredUnsettledLedgerSettled: backstop.rowCount ?? 0,
  };
}
