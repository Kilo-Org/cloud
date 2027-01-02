import { withCallScope, type CallScope } from '@kilocode/worker-utils';
import type { Env } from '../env';
import { getSessionIngestDO } from '../dos/SessionIngestDO';
import { getSessionAccessCacheDO } from '../dos/SessionAccessCacheDO';
import { getUserConnectionDO } from '../dos/UserConnectionDO';

/**
 * Clears every cache and ingest object that can serve a deleted session.
 *
 * All three calls mutate, so no native retry can redeliver them; each runs
 * once. `scope` still bounds the caller: a call does not start after the
 * deadline, and an answer that arrives late is abandoned.
 */
export async function clearSessionLocalState(
  env: Env,
  kiloUserId: string,
  sessionId: string,
  scope?: CallScope
): Promise<void> {
  const call = <TResult>(operation: () => Promise<TResult>): Promise<TResult> =>
    scope ? withCallScope(scope, operation) : operation();
  await Promise.all([
    call(() => getSessionAccessCacheDO(env, { kiloUserId }).remove(sessionId)),
    call(() => getSessionIngestDO(env, { kiloUserId, sessionId }).clear({ kiloUserId, sessionId })),
    call(() => getUserConnectionDO(env, { kiloUserId }).clearSession(sessionId)),
  ]);
}
