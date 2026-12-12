import 'server-only';
import { createHash } from 'node:crypto';
import {
  SubjectOperationAnswerSchema,
  UTS_INTERNAL_AUDIENCE,
  UTS_SUBJECT_OPERATIONS,
  UTS_SUBJECT_OPERATIONS_PATH_PREFIX,
  type UtsEnvironment,
} from '@kilocode/uts-contracts';
import { utsBrowserSessionServingEnvironment } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import { webAccountCopyEnabled } from '@kilocode/web-shared/lib/uts-bff/account-import-config';
import { webAuthorityEnabled } from '@kilocode/web-shared/lib/uts-bff/web-authority-events';
import { warnExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import { recordAuthEvent, type AuthAuditRequest } from './auth-audit';
import { utsInternalConnection } from './uts-internal-connection';

const OPERATION = 'end-browser-sessions';

/** The operation's accepted reasons; `sign_out` is the user's own sign-out everywhere. */
export type EndBrowserSessionsReason =
  (typeof UTS_SUBJECT_OPERATIONS)['end-browser-sessions']['reasons'][number];

/**
 * Who asked and why, as the caller derived it after its own authorization. UTS never authorizes
 * with these: the STS token's workload and scope decide. A user's sign-out is the default.
 */
export type EndUtsBrowserSessionsOptions = {
  actor?: string;
  reason?: EndBrowserSessionsReason;
};


/**
 * Whether a sign-out must have UTS end the account's browser sessions before it rotates the local
 * pepper. A deployment with the account copy or the legacy authority holds a UTS copy to end, and
 * so does any registered deployment this sign-out can reach: in production and staging that is
 * always configured, while local development and tests have no connection without a local STS.
 * The one deployment that skips the confirmation is therefore a rollback with no reachable UTS,
 * where the local pepper rotation is the whole sign-out.
 */
export function requiresUtsSignOutConfirmation(): boolean {
  const environment = utsBrowserSessionServingEnvironment();
  return (
    webAccountCopyEnabled() ||
    webAuthorityEnabled() ||
    (environment !== null && utsInternalConnection(environment) !== null)
  );
}

/**
 * The Web session a sign-out ends, as its operation id keys it: the session id the auth read
 * resolved, else the pepper it rotated.
 */
export function signOutEndedSession(auth: {
  webSessionId?: string;
  webSessionPepper?: string | null;
}): string {
  return auth.webSessionId ?? `pepper:${auth.webSessionPepper ?? 'none'}`;
}

/**
 * Records one sign-out audit event. Scheduling never throws into the sign-out: a failed audit
 * write is warned about once here, always caught.
 */
export async function recordSignOut(
  audit: AuthAuditRequest,
  entry:
    | { outcome: 'success'; method: string; userId?: string | null }
    | { outcome: 'failure'; method: string; userId?: string | null; failureReason: string }
): Promise<void> {
  await recordAuthEvent(audit, { action: 'auth.sign_out', ...entry }).catch(() =>
    warnExceptInTest('Could not schedule the Web sign-out audit')
  );
}

/**
 * Ends the account's UTS browser sessions before the legacy pepper rotates. A deployment with no
 * UTS copy and no registered deployment to reach holds nothing to end, so its pepper rotation is
 * the whole revocation. A copy, an authority or a registered deployment cannot be skipped and
 * cannot be confirmed without a connection, and answers retryable.
 */
export async function endUtsBrowserSessionsFor(
  environment: UtsEnvironment | undefined,
  userId: string,
  endedSession: string
): Promise<boolean> {
  if (!requiresUtsSignOutConfirmation()) return true;
  const target = environment ?? utsBrowserSessionServingEnvironment();
  return target !== null && (await endUtsBrowserSessionsOf(target, userId, endedSession));
}

/**
 * One sign-out's operation id, the same on every retry: a version 8 UUID from the user and the Web
 * session being ended. UTS answers a repeated id with the batch that id first ended, and publishes
 * that batch again, so a retry after a commit whose publication failed still reaches the feed.
 */
function signOutOperationId(userId: string, endedSession: string): string {
  const bytes = createHash('sha256')
    .update(`kilo-web:sign-out-everywhere\0${userId}\0${endedSession}`)
    .digest()
    .subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x80;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * A standalone "sign out everywhere" without a live UTS session handle to end the others with:
 * ends every UTS browser session of the account (`POST /internal/subjects/end-browser-sessions`)
 * so no other browser's next authorization signs it back in. `endedSession` names the Web session
 * (or authority generation) this sign-out ends; it keys the operation id. The default actor and
 * reason are the user's own sign-out; staff sign-outs name the admin and `staff_signout`. True only
 * once UTS confirms; any failure, including an environment with no grant, is false and the
 * sign-out must not report success.
 */
export async function endUtsBrowserSessionsOf(
  environment: UtsEnvironment,
  userId: string,
  endedSession: string,
  { actor = `user:${userId}`, reason = 'sign_out' }: EndUtsBrowserSessionsOptions = {}
): Promise<boolean> {
  const connection = utsInternalConnection(environment);
  if (connection === null) return false;
  const operationId = signOutOperationId(userId, endedSession);
  try {
    const token = await connection.mint({
      audience: UTS_INTERNAL_AUDIENCE,
      scope: UTS_SUBJECT_OPERATIONS[OPERATION].scope,
    });
    const response = await fetch(
      new URL(`${UTS_SUBJECT_OPERATIONS_PATH_PREFIX}${OPERATION}`, connection.issuer),
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          operation_id: operationId,
          subject: userId,
          reason,
          actor,
          // Ending sessions takes only access away, so the operation carries no version order.
          source_version: 0,
        }),
        cache: 'no-store',
        redirect: 'error',
        signal: AbortSignal.timeout(8000),
      }
    );
    if (response.status !== 200) {
      await response.body?.cancel();
      return false;
    }
    const answer = SubjectOperationAnswerSchema.safeParse(await response.json()).data;
    return (
      (answer?.outcome === 'applied' ||
        answer?.outcome === 'already_applied' ||
        answer?.outcome === 'no_subject') &&
      answer.operation_id === operationId
    );
  } catch {
    return false;
  }
}
