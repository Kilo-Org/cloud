import { DEFAULT_DO_RETRY_CONFIG, withDORetry, type DORetryScope } from '@kilocode/worker-utils';
import type { Env } from '../env';
import { getSessionIngestDO } from '../dos/SessionIngestDO';
import { getSessionAccessCacheDO } from '../dos/SessionAccessCacheDO';
import { getUserConnectionDO } from '../dos/UserConnectionDO';

/** Clears every cache and ingest object that can serve a deleted session. */
export async function clearSessionLocalState(
  env: Env,
  kiloUserId: string,
  sessionId: string,
  scope?: DORetryScope
): Promise<void> {
  const config = scope && { ...DEFAULT_DO_RETRY_CONFIG, scope };
  await withDORetry(
    () => getSessionAccessCacheDO(env, { kiloUserId }),
    sessionCache => sessionCache.remove(sessionId),
    'SessionAccessCacheDO.remove',
    config
  );
  await withDORetry(
    () => getSessionIngestDO(env, { kiloUserId, sessionId }),
    stub => stub.clear({ kiloUserId, sessionId }),
    'SessionIngestDO.clear',
    config
  );
  await withDORetry(
    () => getUserConnectionDO(env, { kiloUserId }),
    stub => stub.clearSession(sessionId),
    'UserConnectionDO.clearSession',
    config
  );
}
