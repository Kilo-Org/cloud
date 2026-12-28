import { db, type DrizzleConnection } from '@kilocode/web-shared/lib/drizzle';
import {
  kilocode_users,
  passkey_sign_in_tickets,
  web_session_revoked_sessions,
  web_session_signout_attempts,
  type User,
} from '@kilocode/db/schema';
import { isSoftDeletedBlockedReason } from '@kilocode/db/user-soft-delete-reasons';
import { and, eq, gt, isNull, sql } from 'drizzle-orm';
import { bumpBrowserSessionReadEpoch } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import { hashWebSessionId, revokeStepUpProofs } from '@kilocode/web-shared/lib/admin/step-up-store';
import { reportStepUpFailure } from '@kilocode/web-shared/lib/admin/step-up-observation';
import { newPepperRotation } from '@kilocode/web-shared/lib/auth/pepper-rotation';
import { webAccountCopyEnabled } from './uts-bff/account-import-config';
import {
  advanceUserAuthorityVersion,
  holdsWebAuthority,
  webAuthorityEnabled,
  withWebAuthorityWriter,
} from './uts-bff/web-authority-outbox';

export function isWebSessionCurrent(
  sessionPepper: string | null | undefined,
  user: Pick<User, 'web_session_pepper'>
): boolean {
  return (sessionPepper ?? null) === (user.web_session_pepper ?? null);
}

/**
 * Read the account's current web-session pepper from the primary. `revokeWebSessions`
 * commits the pepper on the primary and that write is the authoritative revocation, so a
 * session-validity decision must not take the value from a replica that may lag behind it.
 */
export async function readWebSessionPepper(kiloUserId: User['id']): Promise<string | null> {
  const [row] = await db
    .select({ web_session_pepper: kilocode_users.web_session_pepper })
    .from(kilocode_users)
    .where(eq(kilocode_users.id, kiloUserId))
    .limit(1);
  return row?.web_session_pepper ?? null;
}

/**
 * Whether this exact confirmation already completed its local web-session revocation on the
 * primary. Checked before contacting UTS so a delayed retry after UTS prunes its 7-day operation
 * receipt (or during a transient UTS outage) returns success without ending newer UTS sessions.
 */
export async function hasWebSessionSignOutAttempt(
  kiloUserId: User['id'],
  attemptKey: string,
  fromDb: DrizzleConnection = db
): Promise<boolean> {
  const [row] = await fromDb
    .select({ attempt_key: web_session_signout_attempts.attempt_key })
    .from(web_session_signout_attempts)
    .where(
      and(
        eq(web_session_signout_attempts.kilo_user_id, kiloUserId),
        eq(web_session_signout_attempts.attempt_key, attemptKey)
      )
    )
    .limit(1);
  return row !== undefined;
}

/**
 * Revoke one legacy web session by id, without rotating the account pepper:
 * a local sign-out ends only this browser's session, so a copied JWT from it
 * must stop resolving while the account's other sessions stay live. The row
 * stores the session id's SHA-256 hash, never the raw id, and expires with
 * the caller-supplied bound (a legacy JWT cannot outlive it). Idempotent:
 * revoking the same session again only extends the expiry, never shortens
 * it. Safe inside a caller's transaction, where a failure aborts the whole
 * revocation.
 */
export async function revokeWebSessionById(
  userId: User['id'],
  webSessionId: string,
  expiresAt: Date,
  fromDb: DrizzleConnection = db
): Promise<void> {
  // Lock the account row first, exactly as
  // `claimAttemptAndRotateWebSessionPepper` does: anonymization takes the
  // same row `FOR UPDATE` before deleting the account's revocation rows, so
  // a local sign-out serializes with erasure instead of recreating a row for
  // an erased account after erasure deleted it. Ordinary blocked accounts
  // remain revocable; a missing or soft-deleted account records nothing.
  const [account] = await fromDb
    .select({
      id: kilocode_users.id,
      blocked_reason: kilocode_users.blocked_reason,
    })
    .from(kilocode_users)
    .where(eq(kilocode_users.id, userId))
    .for('update');
  if (!account || isSoftDeletedBlockedReason(account.blocked_reason)) return;
  await fromDb
    .insert(web_session_revoked_sessions)
    .values({
      session_id_hash: hashWebSessionId(webSessionId),
      kilo_user_id: userId,
      expires_at: expiresAt.toISOString(),
    })
    .onConflictDoUpdate({
      target: web_session_revoked_sessions.session_id_hash,
      set: {
        expires_at: sql`GREATEST(${web_session_revoked_sessions.expires_at}, excluded.expires_at)`,
      },
    });
}

/**
 * Whether this exact legacy web session was revoked by a local sign-out and
 * its revocation has not expired. Read from the primary: a revocation must
 * take effect before a copied JWT can be replayed.
 */
export async function isWebSessionRevoked(
  webSessionId: string,
  fromDb: DrizzleConnection = db
): Promise<boolean> {
  const [row] = await fromDb
    .select({ session_id_hash: web_session_revoked_sessions.session_id_hash })
    .from(web_session_revoked_sessions)
    .where(
      and(
        eq(web_session_revoked_sessions.session_id_hash, hashWebSessionId(webSessionId)),
        gt(web_session_revoked_sessions.expires_at, new Date().toISOString())
      )
    )
    .limit(1);
  return row !== undefined;
}

/** Delete a user's revoked-session rows as part of hard deletion/anonymization. */
export async function deleteWebSessionRevocationsForUser(
  fromDb: DrizzleConnection,
  kiloUserId: User['id']
): Promise<void> {
  await fromDb
    .delete(web_session_revoked_sessions)
    .where(eq(web_session_revoked_sessions.kilo_user_id, kiloUserId));
}

/** Rows one revoked-session delete statement removes at most. */
export const WEB_SESSION_REVOCATION_CLEANUP_BATCH_SIZE = 1_000;
/** Delete statements one revoked-session cleanup run issues at most. */
export const WEB_SESSION_REVOCATION_CLEANUP_MAX_BATCHES = 10;

/**
 * Delete revoked-session rows past their expiry. An expired row no longer
 * refuses anything (legacy resolution only honors unexpired rows), so the
 * cron sweep keeps the table bounded. Resolves the number of rows deleted.
 */
export async function cleanupExpiredWebSessionRevocations(now: Date = new Date()): Promise<number> {
  const cutoff = now.toISOString();
  let deleted = 0;
  for (let batch = 0; batch < WEB_SESSION_REVOCATION_CLEANUP_MAX_BATCHES; batch += 1) {
    const result = await db.execute(sql`
      DELETE FROM ${web_session_revoked_sessions}
      WHERE session_id_hash = ANY (ARRAY(
        SELECT session_id_hash FROM ${web_session_revoked_sessions}
        WHERE expires_at < ${cutoff}::timestamptz
        ORDER BY expires_at ASC
        LIMIT ${WEB_SESSION_REVOCATION_CLEANUP_BATCH_SIZE}
        FOR UPDATE SKIP LOCKED
      ))
    `);
    const batchDeleted = result.rowCount ?? 0;
    deleted += batchDeleted;
    if (batchDeleted < WEB_SESSION_REVOCATION_CLEANUP_BATCH_SIZE) break;
  }
  return deleted;
}

/**
 * Sign-out idempotency receipts must outlive UTS's 7-day operation receipt window, so a delayed
 * retry still finds its receipt; 30 days comfortably covers it while bounding growth.
 */
export const WEB_SESSION_SIGNOUT_ATTEMPT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const WEB_SESSION_SIGNOUT_ATTEMPT_BATCH_SIZE = 1_000;
const WEB_SESSION_SIGNOUT_ATTEMPT_MAX_BATCHES = 10;

export type CleanupWebSessionSignOutAttemptsOptions = {
  now?: Date;
  retentionMs?: number;
  batchSize?: number;
  maxBatches?: number;
};

/**
 * Delete sign-out attempt receipts older than the retention window in bounded
 * `FOR UPDATE SKIP LOCKED` batches, capped per sweep. Resolves the number of
 * rows deleted. Stops early when a batch deletes fewer rows than `batchSize`.
 */
export async function cleanupExpiredWebSessionSignOutAttempts(
  options: CleanupWebSessionSignOutAttemptsOptions | Date = {}
): Promise<number> {
  const resolved = options instanceof Date ? { now: options } : options;
  const now = resolved.now ?? new Date();
  const retentionMs = resolved.retentionMs ?? WEB_SESSION_SIGNOUT_ATTEMPT_RETENTION_MS;
  const batchSize = resolved.batchSize ?? WEB_SESSION_SIGNOUT_ATTEMPT_BATCH_SIZE;
  const maxBatches = resolved.maxBatches ?? WEB_SESSION_SIGNOUT_ATTEMPT_MAX_BATCHES;
  if (!Number.isInteger(batchSize) || batchSize <= 0) {
    throw new Error(`batchSize must be a positive integer, got ${batchSize}`);
  }
  if (!Number.isInteger(maxBatches) || maxBatches <= 0) {
    throw new Error(`maxBatches must be a positive integer, got ${maxBatches}`);
  }
  const cutoff = new Date(now.getTime() - retentionMs).toISOString();
  let totalDeleted = 0;
  for (let batch = 0; batch < maxBatches; batch++) {
    const { rows } = await db.execute<{ attempt_key: string }>(sql`
      WITH expired AS (
        SELECT kilo_user_id, attempt_key
        FROM web_session_signout_attempts
        WHERE created_at < ${cutoff}
        ORDER BY created_at ASC
        LIMIT ${batchSize}
        FOR UPDATE SKIP LOCKED
      )
      DELETE FROM web_session_signout_attempts AS attempts
      USING expired
      WHERE attempts.kilo_user_id = expired.kilo_user_id
        AND attempts.attempt_key = expired.attempt_key
      RETURNING attempts.attempt_key
    `);
    totalDeleted += rows.length;
    if (rows.length < batchSize) break;
  }
  return totalDeleted;
}

/** The account a revocation signed out, read from the revoking update itself. */
export type WebSessionRevocation = {
  user: Pick<User, 'id' | 'google_user_email'>;
  /** Identifies this revocation without revealing the pepper it installed. */
  rotationId: string;
};

export type WebSessionRevocationOptions = {
  /**
   * Names one client confirmation. A retry of that same confirmation after a lost response must
   * not rotate the pepper again, because a fresh session created in between would end with it; a
   * new confirmation names a new key and rotates again. Omitted, every call rotates.
   */
  attemptKey?: string;
  /**
   * Optional guard executed inside the revocation transaction before any receipt claim or pepper
   * rotation. Throwing aborts the transaction cleanly.
   */
  beforeRevoke?: (tx: DrizzleConnection) => Promise<void>;
};

/** Rotates the pepper of an existing account; resolves null when no such user exists. */
async function rotateWebSessionPepper(
  fromDb: DrizzleConnection,
  kiloUserId: User['id']
): Promise<WebSessionRevocation | null> {
  const rotation = newPepperRotation();
  const [user] = await fromDb
    .update(kilocode_users)
    .set({ web_session_pepper: rotation.pepper })
    .where(eq(kilocode_users.id, kiloUserId))
    .returning({ id: kilocode_users.id, google_user_email: kilocode_users.google_user_email });
  return user ? { user, rotationId: rotation.rotationId } : null;
}

/**
 * Claims one confirmation's receipt, then rotates the pepper, on `fromDb`'s unit of work. The
 * receipt and the rotation must commit together: a claimed key without a rotation would make the
 * caller's retry skip the revocation, while a rotation without the claim would let a delayed
 * retry rotate again and end a session created in between.
 *
 * Resolves null when the account does not exist or the key was already claimed, and neither case
 * touches the pepper, the authority version, the step-up proofs, or the owner's notice.
 */
async function claimAttemptAndRotateWebSessionPepper(
  fromDb: DrizzleConnection,
  kiloUserId: User['id'],
  attemptKey: string
): Promise<WebSessionRevocation | null> {
  // Lock the account first: a receipt must never name an account that does not exist or has been
  // anonymized by erasure, and the lock serializes two confirmations (and erasure) for the same
  // account so each claim is exclusive. Ordinary blocked accounts remain revocable.
  const [account] = await fromDb
    .select({
      id: kilocode_users.id,
      google_user_email: kilocode_users.google_user_email,
      blocked_reason: kilocode_users.blocked_reason,
    })
    .from(kilocode_users)
    .where(eq(kilocode_users.id, kiloUserId))
    .for('update');
  if (!account || isSoftDeletedBlockedReason(account.blocked_reason)) return null;
  const claimed = await fromDb
    .insert(web_session_signout_attempts)
    .values({ kilo_user_id: kiloUserId, attempt_key: attemptKey })
    .onConflictDoNothing()
    .returning({ attempt_key: web_session_signout_attempts.attempt_key });
  // A conflicting row means an earlier call committed this exact confirmation, even if another
  // confirmation rotated the pepper since. The delayed retry rotates nothing.
  if (claimed.length === 0) return null;

  const rotation = newPepperRotation();
  await fromDb
    .update(kilocode_users)
    .set({ web_session_pepper: rotation.pepper })
    .where(eq(kilocode_users.id, kiloUserId));
  return {
    user: { id: account.id, google_user_email: account.google_user_email },
    rotationId: rotation.rotationId,
  };
}

/**
 * Retires unconsumed passkey sign-in tickets for `kiloUserId` under the caller's
 * unit of work, after `kilocode_users` is already locked by the pepper rotation
 * (matching `consumeSignInTicket` / `resetAccountToMagicLink` lock order:
 * `kilocode_users` -> `passkey_sign_in_tickets`). Without this, a ticket minted
 * before sign-out-everywhere could be redeemed afterward under the new pepper.
 */
async function deleteUnconsumedPasskeySignInTickets(
  fromDb: DrizzleConnection,
  kiloUserId: User['id']
): Promise<void> {
  await fromDb
    .delete(passkey_sign_in_tickets)
    .where(
      and(
        eq(passkey_sign_in_tickets.kilo_user_id, kiloUserId),
        isNull(passkey_sign_in_tickets.consumed_at)
      )
    );
}

/**
 * Runs the claim (when named), the rotation, and the proof revocation on `fromDb`. Callers pass a
 * transaction so all three commit or roll back together.
 */
async function revokeWebSessionsOnce(
  fromDb: DrizzleConnection,
  kiloUserId: User['id'],
  attemptKey: string | undefined,
  beforeRevoke?: (tx: DrizzleConnection) => Promise<void>
): Promise<WebSessionRevocation | null> {
  if (beforeRevoke) {
    await beforeRevoke(fromDb);
  }
  const revocation =
    attemptKey === undefined
      ? await rotateWebSessionPepper(fromDb, kiloUserId)
      : await claimAttemptAndRotateWebSessionPepper(fromDb, kiloUserId, attemptKey);
  if (!revocation) return null;
  await deleteUnconsumedPasskeySignInTickets(fromDb, kiloUserId);
  await revokeStepUpProofs(kiloUserId, 'session_revoked', fromDb);
  return revocation;
}

/**
 * Rotates the web-session pepper; resolves null when no such user exists. UTS ends the account's
 * browser sessions before this call (the caller's own direct subject operation), so the local
 * rotation is the whole revocation here.
 *
 * With an `attemptKey`, a second call for the same key resolves null without rotating: the first
 * call already committed that confirmation, so the caller must not announce a second revocation.
 * An unnamed sign-out keeps rotating on every call and leaves every claimed receipt in place.
 */
export async function revokeWebSessions(
  kiloUserId: User['id'],
  fromDb: DrizzleConnection = db,
  options?: WebSessionRevocationOptions
): Promise<WebSessionRevocation | null> {
  const attemptKey = options?.attemptKey;
  const beforeRevoke = options?.beforeRevoke;
  if (fromDb !== db) {
    // A caller's transaction is the unit of work: the receipt claim, the rotation, and the proof
    // revocation commit or roll back together. The transaction owner must call
    // `bumpBrowserSessionReadEpoch()` after its transaction commits.
    return revokeWebSessionsOnce(fromDb, kiloUserId, attemptKey, beforeRevoke);
  }
  if (attemptKey !== undefined || webAccountCopyEnabled()) {
    return withWebAuthorityWriter(async tx => {
      const rotated = await revokeWebSessionsOnce(tx, kiloUserId, attemptKey, beforeRevoke);
      // A hold-enrolled account's authority row belongs to its prepared hold: advancing the
      // version would throw, while the pepper rotation above already ends its web sessions.
      if (rotated && webAuthorityEnabled() && !(await holdsWebAuthority(tx, kiloUserId))) {
        await advanceUserAuthorityVersion(tx, kiloUserId, { invalidates: true });
      }
      return rotated;
    });
  }
  const revocation = await db.transaction(async tx => {
    if (beforeRevoke) {
      await beforeRevoke(tx);
    }
    const rotated = await rotateWebSessionPepper(tx, kiloUserId);
    if (!rotated) return null;
    await deleteUnconsumedPasskeySignInTickets(tx, kiloUserId);
    return rotated;
  });
  if (!revocation) return null;
  bumpBrowserSessionReadEpoch();
  // Every proof is bound to a session that is now invalid. The pepper update is the authoritative
  // revocation; the proof rows are cleared afterwards. On the primary, a missing 0325 table must
  // not make sign-out fail, so this write is best-effort. Inside a transaction the failure aborts
  // the unit of work instead.
  try {
    await revokeStepUpProofs(kiloUserId, 'session_revoked', db);
  } catch (error) {
    reportStepUpFailure('revoke_web_sessions_step_up', error);
  }
  return revocation;
}
