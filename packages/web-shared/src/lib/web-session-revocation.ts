import { db, type DrizzleConnection } from '@kilocode/web-shared/lib/drizzle';
import { kilocode_users, uts_web_authority_outbox, type User } from '@kilocode/db/schema';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { revokeStepUpProofs } from '@kilocode/web-shared/lib/admin/step-up-store';
import { reportStepUpFailure } from '@kilocode/web-shared/lib/admin/step-up-observation';
import { newPepperRotation } from '@kilocode/web-shared/lib/auth/pepper-rotation';
import { webAccountCopyEnabled } from './uts-bff/account-import-config';
import { pushCommittedWebAuthority } from './uts-bff/web-authority-drain';
import {
  advanceUserAuthorityVersion,
  enqueueUserAuthority,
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

/** Rotates the web-session pepper; resolves null when no such user exists. */
export async function revokeWebSessions(
  kiloUserId: User['id'],
  fromDb: DrizzleConnection = db,
  signOutEverywhere = false
): Promise<WebSessionRevocation | null> {
  if (fromDb === db && webAccountCopyEnabled()) {
    return withWebAuthorityWriter(async tx => {
      const revocation = await revokeWebSessions(kiloUserId, tx);
      if (revocation && signOutEverywhere) {
        await enqueueUserAuthority(tx, kiloUserId, {
          kind: 'end-browser-sessions',
          body: { actor: `user:${kiloUserId}`, reason: 'sign_out' },
        });
      } else if (revocation) {
        await advanceUserAuthorityVersion(tx, kiloUserId, { invalidates: true });
      }
      return revocation;
    });
  }
  const rotation = newPepperRotation();
  const [user] = await fromDb
    .update(kilocode_users)
    .set({ web_session_pepper: rotation.pepper })
    .where(eq(kilocode_users.id, kiloUserId))
    .returning({ id: kilocode_users.id, google_user_email: kilocode_users.google_user_email });
  const revocation = user ? { user, rotationId: rotation.rotationId } : null;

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

/**
 * Whether UTS confirmed the account's sign-out everywhere. A copy-enabled deployment queues an
 * `end-browser-sessions` operation on the same commit as the pepper rotation, and the writer's
 * publication attempt is best-effort: a row that is still live means UTS has not ended the
 * account's sessions yet, so a sign-out must answer retryable instead of reporting success. A
 * copy-disabled deployment queues nothing, and its pepper rotation is the whole revocation.
 */
export async function webSessionEndConfirmed(kiloUserId: User['id']): Promise<boolean> {
  if (!webAccountCopyEnabled()) return true;
  // A dead operation can never be delivered, so it is not pending work; the outbox keeps it as
  // the record of the terminal answer. Only a live row means the end has not reached UTS.
  const [pending] = await db
    .select({ subject: uts_web_authority_outbox.subject })
    .from(uts_web_authority_outbox)
    .where(
      and(
        eq(uts_web_authority_outbox.stream, 'user'),
        eq(uts_web_authority_outbox.subject, kiloUserId),
        eq(uts_web_authority_outbox.kind, 'end-browser-sessions'),
        isNull(uts_web_authority_outbox.dead_reason)
      )
    )
    .limit(1);
  return pending === undefined;
}

/**
 * Ensures UTS has confirmed ending the account's browser sessions before the legacy pepper
 * rotates. If UTS is unreachable, the caller's cookie stays valid so a retry can flush the same
 * pending outbox row without stranding the browser behind a rotated pepper.
 */
export async function confirmUtsBrowserSessionEnd(kiloUserId: User['id']): Promise<boolean> {
  if (!webAccountCopyEnabled()) return true;
  const pending = await db
    .select({ operationId: uts_web_authority_outbox.operation_id })
    .from(uts_web_authority_outbox)
    .where(
      and(
        eq(uts_web_authority_outbox.stream, 'user'),
        eq(uts_web_authority_outbox.subject, kiloUserId),
        eq(uts_web_authority_outbox.kind, 'end-browser-sessions'),
        isNull(uts_web_authority_outbox.dead_reason)
      )
    );
  if (pending.length === 0) {
    await withWebAuthorityWriter(async tx => {
      await enqueueUserAuthority(tx, kiloUserId, {
        kind: 'end-browser-sessions',
        body: { actor: `user:${kiloUserId}`, reason: 'sign_out' },
      });
    });
  } else {
    const operationIds = pending.map(row => row.operationId);
    await db
      .update(uts_web_authority_outbox)
      .set({ due_at: sql`now()` })
      .where(
        and(
          inArray(uts_web_authority_outbox.operation_id, operationIds),
          isNull(uts_web_authority_outbox.lease_id),
          isNull(uts_web_authority_outbox.dead_reason)
        )
      );
    await pushCommittedWebAuthority(operationIds);
  }
  return webSessionEndConfirmed(kiloUserId);
}
