import { db, type DrizzleConnection } from '@kilocode/web-shared/lib/drizzle';
import { kilocode_users, type User } from '@kilocode/db/schema';
import { and, eq, sql } from 'drizzle-orm';
import { revokeStepUpProofs } from '@kilocode/web-shared/lib/admin/step-up-store';
import { reportStepUpFailure } from '@kilocode/web-shared/lib/admin/step-up-observation';
import { newPepperRotation } from '@kilocode/web-shared/lib/auth/pepper-rotation';
import { webAccountCopyEnabled } from './uts-bff/account-import-config';
import {
  advanceUserAuthorityVersion,
  holdsWebAuthority,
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
};

/**
 * Rotates the web-session pepper; resolves null when no such user exists. UTS ends the account's
 * browser sessions before this call (the caller's own direct subject operation), so the local
 * rotation is the whole revocation here.
 *
 * With an `attemptKey`, a second call for the same key resolves null without rotating: the first
 * call already committed that confirmation, so the caller must not announce a second revocation.
 */
export async function revokeWebSessions(
  kiloUserId: User['id'],
  fromDb: DrizzleConnection = db,
  options?: WebSessionRevocationOptions
): Promise<WebSessionRevocation | null> {
  if (fromDb === db && webAccountCopyEnabled()) {
    return withWebAuthorityWriter(async tx => {
      const revocation = await revokeWebSessions(kiloUserId, tx, options);
      // A hold-enrolled account's authority row belongs to its prepared hold: advancing the
      // version would throw, while the pepper rotation above already ends its web sessions.
      if (revocation && !(await holdsWebAuthority(tx, kiloUserId))) {
        await advanceUserAuthorityVersion(tx, kiloUserId, { invalidates: true });
      }
      return revocation;
    });
  }
  const rotation = newPepperRotation();
  const attemptKey = options?.attemptKey;
  const [user] = await fromDb
    .update(kilocode_users)
    .set({
      web_session_pepper: rotation.pepper,
      // A sign-out without an attempt key names no confirmation, so it leaves the recorded key
      // alone: overwriting it would let a retry of that confirmation rotate a second time.
      ...(attemptKey === undefined ? {} : { last_web_session_signout_attempt_id: attemptKey }),
    })
    .where(
      attemptKey === undefined
        ? eq(kilocode_users.id, kiloUserId)
        : and(
            eq(kilocode_users.id, kiloUserId),
            sql`${kilocode_users.last_web_session_signout_attempt_id} IS DISTINCT FROM ${attemptKey}`
          )
    )
    .returning({ id: kilocode_users.id, google_user_email: kilocode_users.google_user_email });

  // A missing user and an already committed attempt both match no row. Neither rotated the
  // pepper, so no proof belongs to a session this call ended and the caller announces nothing.
  if (!user) return null;
  const revocation = { user, rotationId: rotation.rotationId };

  // Every proof is bound to a session that is now invalid. The pepper update is
  // the authoritative revocation; the proof rows are cleared afterwards, not
  // atomically with it. On the primary, a missing 0325 table must not make
  // sign-out fail, so this write is best-effort. A caller-supplied transaction
  // keeps normal error propagation because a failed statement would abort it.
  if (fromDb === db) {
    try {
      await revokeStepUpProofs(kiloUserId, 'session_revoked', fromDb);
    } catch (error) {
      reportStepUpFailure('revoke_web_sessions_step_up', error);
    }
    return revocation;
  }
  await revokeStepUpProofs(kiloUserId, 'session_revoked', fromDb);
  return revocation;
}
