import { withDORetry } from '@kilocode/worker-utils';
import { getSessionIngestDO } from '../dos/SessionIngestDO';
import type { Env } from '../env';
import type { SessionDeleteTransaction } from './session-delete-serialization';
import { lockSessionRetirement } from './session-row';

export async function sessionRetiredForCreation(
  tx: SessionDeleteTransaction,
  env: Env,
  identity: { kiloUserId: string; sessionId: string }
): Promise<boolean> {
  await lockSessionRetirement(tx, identity.kiloUserId, [identity.sessionId]);
  return withDORetry(
    () => getSessionIngestDO(env, identity),
    stub => stub.isRetired(identity.kiloUserId, identity.sessionId),
    'SessionIngestDO.isRetired'
  );
}
