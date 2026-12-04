import { withDORetry } from '@kilocode/worker-utils';
import { getSessionIngestDO } from '../dos/SessionIngestDO';
import type { Env } from '../env';

type Upload = { kiloUserId: string; sessionId: string; r2Key: string };

export function markStagedUploadProcessed(env: Env, upload: Upload) {
  return withDORetry(
    () => getSessionIngestDO(env, upload),
    stub => stub.markStagedUploadProcessed(upload.r2Key),
    'SessionIngestDO.markStagedUploadProcessed'
  );
}

export function wasStagedUploadProcessed(env: Env, upload: Upload) {
  return withDORetry(
    () => getSessionIngestDO(env, upload),
    stub => stub.wasStagedUploadProcessed(upload.r2Key),
    'SessionIngestDO.wasStagedUploadProcessed'
  );
}
