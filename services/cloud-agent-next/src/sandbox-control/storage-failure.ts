import { logger } from '../logger.js';

/**
 * Stable Axiom events for an upload that did not reach R2. One event per bucket
 * family; both carry the same fields so a query can compare them.
 */
export const CONTROL_LOG_STORE_FAILED = 'cloud_agent_control_log_store_failed';
export const WORKSPACE_ARTIFACT_STORE_FAILED = 'cloud_agent_workspace_artifact_store_failed';

export type StorageWriteKind = 'archive' | 'batch' | 'artifact';

type StorageFailureFields = {
  bytes: number;
  elapsedMs: number;
  putMs: number;
  clientAborted: boolean;
};

/**
 * The Workers R2 binding reports a numeric R2 error code as a parenthesised
 * suffix on the message (for example `put: ... (10001)`) and does not set
 * `code`. Argument-validation errors carry no code. Return a fixed
 * classification and never copy the message, which can contain object keys.
 */
export function describeStorageError(error: unknown): { reason: string; errorCode?: number } {
  if (!(error instanceof Error)) return { reason: 'unclassified' };
  const code = /\((\d{3,6})\)$/.exec(error.message.trimEnd())?.[1];
  if (code === undefined) return { reason: 'unclassified' };
  return { reason: `r2_${code}`, errorCode: Number(code) };
}

/**
 * One occurrence is not data loss: the wrapper retries control-log archives and
 * batches, and an artifact upload can be sent again. `putMs` covers the storage
 * write; for a streamed artifact body it also covers reading that body.
 */
export function reportStorageFailure(
  event: string,
  path: string,
  kind: StorageWriteKind,
  error: unknown,
  fields: StorageFailureFields
): void {
  logger
    .withTags({ path })
    .withFields({
      kind,
      ...fields,
      ...describeStorageError(error),
    })
    .error(event);
}
