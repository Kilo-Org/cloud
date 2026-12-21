import { getSessionIngestDO } from '../dos/SessionIngestDO';
import type { Env } from '../env';

type Upload = { kiloUserId: string; sessionId: string; r2Key: string };

export function markStagedUploadProcessed(env: Env, upload: Upload) {
  return getSessionIngestDO(env, upload).markStagedUploadProcessed(upload.r2Key);
}

export function wasStagedUploadProcessed(env: Env, upload: Upload) {
  return getSessionIngestDO(env, upload).wasStagedUploadProcessed(upload.r2Key);
}
