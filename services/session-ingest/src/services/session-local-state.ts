import { DEFAULT_DO_RETRY_CONFIG, withDORetry, type DORetryScope } from '@kilocode/worker-utils';
import type { Env } from '../env';
import { getSessionIngestDO } from '../dos/SessionIngestDO';
import { getSessionAccessCacheDO } from '../dos/SessionAccessCacheDO';
import { getUserConnectionDO } from '../dos/UserConnectionDO';

/**
 * Clears every cache and ingest object that can serve a deleted session.
 *
 * The three objects are independent, so their clears run concurrently: a caller
 * that shares one bounded budget between them must not spend it three times in
 * sequence.
 */
export async function clearSessionLocalState(
  env: Env,
  kiloUserId: string,
  sessionId: string,
  scope?: DORetryScope
): Promise<void> {
  const config = scope && { ...DEFAULT_DO_RETRY_CONFIG, scope };
  await Promise.all([
    withDORetry(
      () => getSessionAccessCacheDO(env, { kiloUserId }),
      sessionCache => sessionCache.remove(sessionId),
      'SessionAccessCacheDO.remove',
      config
    ),
    withDORetry(
      () => getSessionIngestDO(env, { kiloUserId, sessionId }),
      stub => stub.clear({ kiloUserId, sessionId }),
      'SessionIngestDO.clear',
      config
    ),
    withDORetry(
      () => getUserConnectionDO(env, { kiloUserId }),
      stub => stub.clearSession(sessionId),
      'UserConnectionDO.clearSession',
      config
    ),
  ]);
}
