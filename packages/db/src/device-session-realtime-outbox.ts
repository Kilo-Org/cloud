/**
 * Durable PostgreSQL retry outbox for device-session realtime socket closes
 * (T4-4), modeled on `analytics-outbox.ts`.
 *
 * A close is enqueued (one row per receiver) whenever a device session is
 * revoked. Rows move through the same states as the analytics outbox:
 *
 * - `pending` -> (claim) -> `sending` -> (delivered) -> `delivered`
 * - `sending` -> (retryable send error) -> backoff retry -> `pending`
 * - `pending` -> ... after `MAX_ATTEMPTS` attempts -> `failed`
 * - `sending` -> (terminal send error) -> `failed`
 * - `sending` claims older than the stale window -> reclaimed to `pending`
 *
 * Delivery marks are fenced on the `claimed_at` claim token, exactly like
 * the analytics marks: a late mark from a sender whose claim was reclaimed
 * and re-claimed affects zero rows and returns null.
 *
 * `last_error` stores only a fixed `RealtimeCloseReason` enum value. It must
 * never carry an upstream response body, URL, or free-form error text.
 *
 * The partial unique index on `(receiver, kilo_user_id,
 * coalesce(device_session_id, zero uuid))` over `pending` rows dedupes
 * enqueue: repeated revocations of the same session (or repeated user-wide
 * closes) insert no second pending row, while a close can still be enqueued
 * behind an in-flight `sending` row.
 */
import { and, eq, sql } from 'drizzle-orm';

import type { LedgerDatabase } from './operation-ledger';
import { device_session_realtime_closes, type DeviceSessionRealtimeCloseRow } from './schema';

// ----- constants -----------------------------------------------------------

/** A row fails terminally after this many send attempts. */
export const DEVICE_SESSION_REALTIME_CLOSE_MAX_ATTEMPTS = 8;

/** A `sending` claim older than this is stale and gets reclaimed. */
export const DEVICE_SESSION_REALTIME_CLOSE_STALE_SENDING_WINDOW_MS = 5 * 60 * 1000;

const DEVICE_SESSION_REALTIME_CLOSE_CONFLICT_RETRIES = 5;

/** PostgreSQL SQLSTATE 23505, including the cause chain Drizzle wraps it in. */
function isUniqueViolation(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 5; depth++) {
    if (current === null || typeof current !== 'object') return false;
    const candidate = current as { code?: unknown; cause?: unknown };
    if (typeof candidate.code === 'string' && /^[0-9A-Z]{5}$/.test(candidate.code)) {
      return candidate.code === '23505';
    }
    current = candidate.cause;
  }
  return false;
}

/** Retry backoff constants (same shape as the analytics outbox drainer). */
export const DEVICE_SESSION_REALTIME_CLOSE_INITIAL_RETRY_BACKOFF_MS = 60 * 1000;
export const DEVICE_SESSION_REALTIME_CLOSE_MAX_RETRY_BACKOFF_MS = 60 * 60 * 1000;

/**
 * Retention windows for terminal rows, enforced by the cron drainer purge.
 * Both terminal statuses share the same 30-day window so a later delivered retry
 * is never purged while an older superseded failed row for the same tuple still
 * exists (which would otherwise resurrect the failed row as the latest status).
 */
export const DEVICE_SESSION_REALTIME_CLOSE_DELIVERED_RETENTION_DAYS = 30;
export const DEVICE_SESSION_REALTIME_CLOSE_FAILED_RETENTION_DAYS = 30;
export const DEVICE_SESSION_REALTIME_CLOSE_PURGE_LIMIT = 5_000;

/** Receivers a realtime close is delivered to. Mirrors the CHECK constraint. */
export const DEVICE_SESSION_REALTIME_CLOSE_RECEIVERS = ['session-ingest', 'event-service'] as const;
export type DeviceSessionRealtimeCloseReceiver =
  (typeof DEVICE_SESSION_REALTIME_CLOSE_RECEIVERS)[number];

/**
 * Fixed reason enum stored in `last_error`. Never add free-form text: every
 * value is a bounded, non-sensitive classifier decided at the send site.
 */
export const REALTIME_CLOSE_REASONS = [
  'credential_refused',
  'credential_unavailable',
  'http_status',
  'invalid_receiver',
  'invalid_response',
  'network',
  'partial_unconfirmed',
  'sts_production_only',
  'timeout',
  'unattempted',
] as const;
export type RealtimeCloseReason = (typeof REALTIME_CLOSE_REASONS)[number];

const REALTIME_CLOSE_REASON_SET: ReadonlySet<string> = new Set(REALTIME_CLOSE_REASONS);

/**
 * Bounds a caller-supplied reason to the fixed enum. Anything outside the
 * enum collapses to `'network'` (the generic retryable bucket), so a stray
 * free-form message can never reach `last_error`.
 */
export function boundRealtimeCloseReason(reason: string | null | undefined): RealtimeCloseReason {
  return reason !== null && reason !== undefined && REALTIME_CLOSE_REASON_SET.has(reason)
    ? (reason as RealtimeCloseReason)
    : 'network';
}

// ----- result types -----------------------------------------------------------

export type DeviceSessionRealtimeCloseRetryResult =
  | { outcome: 'retried'; row: DeviceSessionRealtimeCloseRow }
  | { outcome: 'failed'; row: DeviceSessionRealtimeCloseRow };

export type DeviceSessionRealtimeCloseEnqueueInput = {
  kiloUserId: string;
  /** Null for a user-wide close (block / recovery revoke). */
  deviceSessionId?: string | null;
  receiver: DeviceSessionRealtimeCloseReceiver;
};

// ----- enqueue ------------------------------------------------------------------

// The partial unique index covers pending rows only; `onConflictDoNothing`
// without a target lets Postgres skip any row that collides with it, so a
// repeated enqueue is a no-op rather than an error.

/**
 * Enqueues realtime closes, one row per input, deduped against pending rows
 * by the partial unique index. Returns only the newly inserted rows: an
 * input whose close is already pending inserts nothing, while a close behind
 * an in-flight `sending` row is inserted as the next pending close. Inputs are
 * inserted in chunks so a bulk block can enqueue thousands of rows without
 * one unbounded statement.
 */
export async function enqueueDeviceSessionRealtimeCloses(
  database: LedgerDatabase,
  inputs: readonly DeviceSessionRealtimeCloseEnqueueInput[]
): Promise<DeviceSessionRealtimeCloseRow[]> {
  const inserted: DeviceSessionRealtimeCloseRow[] = [];
  const chunkSize = 500;
  for (let offset = 0; offset < inputs.length; offset += chunkSize) {
    const chunk = inputs.slice(offset, offset + chunkSize);
    if (chunk.length === 0) break;
    const rows = await database
      .insert(device_session_realtime_closes)
      .values(
        chunk.map(input => ({
          kilo_user_id: input.kiloUserId,
          device_session_id: input.deviceSessionId ?? null,
          receiver: input.receiver,
        }))
      )
      .onConflictDoNothing()
      .returning();
    inserted.push(...rows);
  }
  return inserted;
}

// ----- claim ------------------------------------------------------------------

/**
 * Claims due `pending` rows in a bounded batch: transitions them to `sending`
 * with `claimed_at`, ordered oldest-first, `FOR UPDATE SKIP LOCKED` so
 * concurrent drainers never double-claim. A row is due when
 * `next_attempt_at` is null or in the past.
 */
export async function claimDueDeviceSessionRealtimeCloses(
  database: LedgerDatabase,
  limit: number
): Promise<DeviceSessionRealtimeCloseRow[]> {
  return database
    .update(device_session_realtime_closes)
    .set({
      status: 'sending',
      claimed_at: sql`now()`,
    })
    .where(sql`${device_session_realtime_closes.id} IN (
      SELECT ${device_session_realtime_closes.id}
      FROM ${device_session_realtime_closes}
      WHERE ${device_session_realtime_closes.status} = 'pending'
        AND coalesce(${device_session_realtime_closes.next_attempt_at}, '-infinity'::timestamptz) <= now()
      ORDER BY ${device_session_realtime_closes.created_at} ASC, ${device_session_realtime_closes.id} ASC
      LIMIT ${limit}
      FOR UPDATE SKIP LOCKED
    )`)
    .returning();
}

// ----- terminal marks -----------------------------------------------------------

/**
 * Marks a claimed close delivered. Fenced on the `claimed_at` claim token:
 * only matches while the row is still that `sending` claim.
 */
export async function markDeviceSessionRealtimeCloseDelivered(
  database: LedgerDatabase,
  input: { id: string; claimedAt: string }
): Promise<DeviceSessionRealtimeCloseRow | null> {
  const [updated] = await database
    .update(device_session_realtime_closes)
    .set({
      status: 'delivered',
      delivered_at: sql`now()`,
      next_attempt_at: null,
      claimed_at: null,
    })
    .where(
      and(
        eq(device_session_realtime_closes.id, input.id),
        eq(device_session_realtime_closes.status, 'sending'),
        eq(device_session_realtime_closes.claimed_at, input.claimedAt)
      )
    )
    .returning();
  return updated ?? null;
}

/**
 * Marks a claimed close for backoff retry or terminal failure in one atomic,
 * claim-fenced update. Increments `attempts`; when the new count reaches
 * `DEVICE_SESSION_REALTIME_CLOSE_MAX_ATTEMPTS` the row is `failed` with
 * `next_attempt_at` cleared, otherwise it returns to `pending` with the
 * exponential backoff deadline. `reason` is bounded to the fixed enum.
 */
export async function markDeviceSessionRealtimeCloseRetryOrFailed(
  database: LedgerDatabase,
  input: { id: string; claimedAt: string; reason: RealtimeCloseReason }
): Promise<DeviceSessionRealtimeCloseRetryResult | null> {
  try {
    const [row] = await database
      .update(device_session_realtime_closes)
      .set({
        attempts: sql`${device_session_realtime_closes.attempts} + 1`,
        status: sql`case when ${device_session_realtime_closes.attempts} + 1 >= ${DEVICE_SESSION_REALTIME_CLOSE_MAX_ATTEMPTS} then 'failed' else 'pending' end`,
        next_attempt_at: sql`case
            when ${device_session_realtime_closes.attempts} + 1 >= ${DEVICE_SESSION_REALTIME_CLOSE_MAX_ATTEMPTS} then null
            else now() + (least(${DEVICE_SESSION_REALTIME_CLOSE_INITIAL_RETRY_BACKOFF_MS} * pow(2.0, ${device_session_realtime_closes.attempts}::float8), ${DEVICE_SESSION_REALTIME_CLOSE_MAX_RETRY_BACKOFF_MS}) * interval '1 millisecond')
          end`,
        claimed_at: null,
        last_error: boundRealtimeCloseReason(input.reason),
      })
      .where(
        and(
          eq(device_session_realtime_closes.id, input.id),
          eq(device_session_realtime_closes.status, 'sending'),
          eq(device_session_realtime_closes.claimed_at, input.claimedAt)
        )
      )
      .returning();

    if (!row) return null;
    return row.attempts >= DEVICE_SESSION_REALTIME_CLOSE_MAX_ATTEMPTS
      ? { outcome: 'failed', row }
      : { outcome: 'retried', row };
  } catch (error) {
    if (!isUniqueViolation(error)) throw error;
    // A newer pending close already owns the tuple. The fenced claim is
    // superseded, so remove it instead of failing the whole dispatch pass.
    const [superseded] = await database
      .delete(device_session_realtime_closes)
      .where(
        and(
          eq(device_session_realtime_closes.id, input.id),
          eq(device_session_realtime_closes.status, 'sending'),
          eq(device_session_realtime_closes.claimed_at, input.claimedAt)
        )
      )
      .returning();
    if (superseded) return { outcome: 'retried', row: superseded };
    return null;
  }
}

/**
 * Force-marks a claimed close failed (used for definitive, non-retryable
 * send errors such as a refused credential). Fenced on `claimedAt`;
 * increments `attempts` so the failure is visible in the count.
 */
export async function markDeviceSessionRealtimeCloseFailed(
  database: LedgerDatabase,
  input: { id: string; claimedAt: string; reason: RealtimeCloseReason }
): Promise<DeviceSessionRealtimeCloseRow | null> {
  const [updated] = await database
    .update(device_session_realtime_closes)
    .set({
      status: 'failed',
      attempts: sql`${device_session_realtime_closes.attempts} + 1`,
      next_attempt_at: null,
      claimed_at: null,
      last_error: boundRealtimeCloseReason(input.reason),
    })
    .where(
      and(
        eq(device_session_realtime_closes.id, input.id),
        eq(device_session_realtime_closes.status, 'sending'),
        eq(device_session_realtime_closes.claimed_at, input.claimedAt)
      )
    )
    .returning();
  return updated ?? null;
}

// ----- purge -------------------------------------------------------------------

/**
 * Deletes terminal rows past their retention windows: `delivered` rows older
 * than {@link DEVICE_SESSION_REALTIME_CLOSE_DELIVERED_RETENTION_DAYS} by
 * `delivered_at`, and `failed` rows older than
 * {@link DEVICE_SESSION_REALTIME_CLOSE_FAILED_RETENTION_DAYS} by `created_at`.
 * Without this the outbox retains user and session identifiers indefinitely.
 */
export async function purgeTerminalDeviceSessionRealtimeCloses(
  database: LedgerDatabase,
  limit = DEVICE_SESSION_REALTIME_CLOSE_PURGE_LIMIT
): Promise<{ deliveredPurged: number; failedPurged: number }> {
  const safeLimit = Math.max(1, Math.min(limit, DEVICE_SESSION_REALTIME_CLOSE_PURGE_LIMIT));
  // Delete failed rows before delivered rows so an older superseded failed row
  // cannot transiently become the latest tuple row between statements.
  const failed = await database
    .delete(device_session_realtime_closes)
    .where(
      sql`${device_session_realtime_closes.id} IN (
        SELECT id FROM ${device_session_realtime_closes}
        WHERE ${device_session_realtime_closes.status} = 'failed'
          AND ${device_session_realtime_closes.created_at} < now() - make_interval(days => ${DEVICE_SESSION_REALTIME_CLOSE_FAILED_RETENTION_DAYS})
        ORDER BY ${device_session_realtime_closes.created_at} ASC
        LIMIT ${safeLimit}
      )`
    )
    .returning({ id: device_session_realtime_closes.id });
  const delivered = await database
    .delete(device_session_realtime_closes)
    .where(
      sql`${device_session_realtime_closes.id} IN (
        SELECT id FROM ${device_session_realtime_closes}
        WHERE ${device_session_realtime_closes.status} = 'delivered'
          AND ${device_session_realtime_closes.delivered_at} < now() - make_interval(days => ${DEVICE_SESSION_REALTIME_CLOSE_DELIVERED_RETENTION_DAYS})
        ORDER BY ${device_session_realtime_closes.delivered_at} ASC
        LIMIT ${safeLimit}
      )`
    )
    .returning({ id: device_session_realtime_closes.id });
  return { deliveredPurged: delivered.length, failedPurged: failed.length };
}

// ----- reclaim -----------------------------------------------------------------

/**
 * Reclaims `sending` rows whose claim is older than
 * `DEVICE_SESSION_REALTIME_CLOSE_STALE_SENDING_WINDOW_MS`: they return to
 * `pending` and become due again. Covers the crash window where a drainer
 * died after claiming. At most the newest stale row per tuple is promoted
 * when no pending row exists; older stale rows are deleted as superseded.
 */
export async function reclaimStaleDeviceSessionRealtimeCloses(
  database: LedgerDatabase
): Promise<DeviceSessionRealtimeCloseRow[]> {
  const staleBefore = new Date(
    Date.now() - DEVICE_SESSION_REALTIME_CLOSE_STALE_SENDING_WINDOW_MS
  ).toISOString();
  const zeroUuid = sql.raw(`'00000000-0000-0000-0000-000000000000'::uuid`);
  for (let attempt = 0; attempt < DEVICE_SESSION_REALTIME_CLOSE_CONFLICT_RETRIES; attempt++) {
    try {
      const reclaimed = await database
        .update(device_session_realtime_closes)
        .set({ status: 'pending', claimed_at: null })
        .where(
          sql`${device_session_realtime_closes.id} IN (
            SELECT winner.id
            FROM (
              SELECT ${device_session_realtime_closes.id} AS id,
                row_number() OVER (
                  PARTITION BY ${device_session_realtime_closes.receiver},
                    ${device_session_realtime_closes.kilo_user_id},
                    coalesce(${device_session_realtime_closes.device_session_id}, ${zeroUuid})
                  ORDER BY ${device_session_realtime_closes.created_at} DESC,
                    ${device_session_realtime_closes.id} DESC
                ) AS rn
              FROM ${device_session_realtime_closes}
              WHERE ${device_session_realtime_closes.status} = 'sending'
                AND ${device_session_realtime_closes.claimed_at} <= ${staleBefore}::timestamptz
            ) winner
            WHERE winner.rn = 1
              AND NOT EXISTS (
                SELECT 1
                FROM ${device_session_realtime_closes} pending
                WHERE pending.status = 'pending'
                  AND pending.receiver = ${device_session_realtime_closes.receiver}
                  AND pending.kilo_user_id = ${device_session_realtime_closes.kilo_user_id}
                  AND coalesce(pending.device_session_id, ${zeroUuid})
                    = coalesce(${device_session_realtime_closes.device_session_id}, ${zeroUuid})
              )
          )
          AND ${device_session_realtime_closes.status} = 'sending'
          AND ${device_session_realtime_closes.claimed_at} <= ${staleBefore}::timestamptz`
        )
        .returning();

      // Prune stale claims superseded by a pending row, including duplicate
      // stale rows for a tuple whose newest stale row was just promoted.
      await database
        .delete(device_session_realtime_closes)
        .where(
          sql`${device_session_realtime_closes.status} = 'sending'
            AND ${device_session_realtime_closes.claimed_at} <= ${staleBefore}::timestamptz
            AND EXISTS (
              SELECT 1
              FROM ${device_session_realtime_closes} pending
              WHERE pending.status = 'pending'
                AND pending.receiver = ${device_session_realtime_closes.receiver}
                AND pending.kilo_user_id = ${device_session_realtime_closes.kilo_user_id}
                AND coalesce(pending.device_session_id, ${zeroUuid})
                  = coalesce(${device_session_realtime_closes.device_session_id}, ${zeroUuid})
            )`
        )
        .returning();

      return reclaimed;
    } catch (error) {
      if (
        !isUniqueViolation(error) ||
        attempt + 1 >= DEVICE_SESSION_REALTIME_CLOSE_CONFLICT_RETRIES
      ) {
        throw error;
      }
    }
  }
  return [];
}
