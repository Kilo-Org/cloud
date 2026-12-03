import 'server-only';
import { createHash } from 'node:crypto';
import {
  SubjectOperationAnswerSchema,
  UTS_INTERNAL_AUDIENCE,
  UTS_SUBJECT_OPERATIONS,
  UTS_SUBJECT_OPERATIONS_PATH_PREFIX,
  type UtsEnvironment,
} from '@kilocode/uts-contracts';
import { utsInternalConnection } from './uts-internal-connection';

const OPERATION = 'end-browser-sessions';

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
 * A user's own "sign out everywhere" without a live UTS session handle to end the others with:
 * ends every UTS browser session of the account (`POST /internal/subjects/end-browser-sessions`,
 * reason `sign_out`), so no other browser's next authorization signs it back in. `endedSession`
 * names the Web session (or authority generation) this sign-out ends; it keys the operation id.
 * True only once UTS confirms; any failure, including an environment with no grant, is false and
 * the sign-out must not report success.
 */
export async function endUtsBrowserSessionsOf(
  environment: UtsEnvironment,
  userId: string,
  endedSession: string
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
          reason: 'sign_out',
          actor: `user:${userId}`,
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
