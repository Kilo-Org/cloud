import 'server-only';
import { randomUUID } from 'node:crypto';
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
 * A user's own "sign out everywhere" from a browser that holds no UTS session handle: ends every
 * UTS browser session of the account (`POST /internal/subjects/end-browser-sessions`, reason
 * `sign_out`), so no other browser's next authorization signs it back in. True only once UTS
 * confirms; any failure, including an environment with no grant, is false and the sign-out must
 * not report success. Repeating it is harmless: a repeat ends nothing more.
 */
export async function endUtsBrowserSessionsOf(
  environment: UtsEnvironment,
  userId: string
): Promise<boolean> {
  const connection = utsInternalConnection(environment);
  if (connection === null) return false;
  const operationId = randomUUID();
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
