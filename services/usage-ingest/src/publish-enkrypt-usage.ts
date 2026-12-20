import {
  EnkryptUsageBatchWriteSchema,
  EnkryptUsageWriteSchema,
  type EnkryptUsageBatchQueueMessage,
  type EnkryptUsageQueueMessage,
} from '@kilocode/usage-contracts';
import type { Env } from './publish-usage';
import { handlePublishTaggedUsage, type TaggedUsageIngress } from './publish-tagged-usage';
import { flatRecordRejectionDetails } from './rejection-diagnostics';

/** An Enkrypt record is a few hundred bytes, so its envelope stays far below the queue limit. */
export const MAX_ENKRYPT_USAGE_BYTES = 8_192;
/** A bounded batch of 32 records also stays below the queue message limit. */
export const MAX_ENKRYPT_USAGE_BATCH_BYTES = 65_536;

const enkryptFields: readonly string[] = Object.keys(EnkryptUsageWriteSchema.shape);
const enkryptBatchFields: readonly string[] = Object.keys(EnkryptUsageBatchWriteSchema.shape);

const enkryptIngress: TaggedUsageIngress<EnkryptUsageQueueMessage | EnkryptUsageBatchQueueMessage> =
  {
    kind: 'enkrypt_usage',
    path: '/enkrypt-usage',
    maxBytes: MAX_ENKRYPT_USAGE_BATCH_BYTES,
    toMessage(value) {
      if (typeof value === 'object' && value !== null && Object.hasOwn(value, 'records')) {
        const result = EnkryptUsageBatchWriteSchema.safeParse(value);
        return result.success
          ? {
              message: { kind: 'enkrypt_usage_batch', v: 1, record: result.data },
            }
          : { rejection: flatRecordRejectionDetails(result.error, enkryptBatchFields) };
      }
      const result = EnkryptUsageWriteSchema.safeParse(value);
      return result.success
        ? { message: { kind: 'enkrypt_usage', v: 1, record: result.data } }
        : { rejection: flatRecordRejectionDetails(result.error, enkryptFields) };
    },
  };

/**
 * The gateway, the only Enkrypt producer, already holds the LLM publish secret, so accepting it
 * here adds no new secret holder.
 */
export function handlePublishEnkryptUsage(
  request: Request,
  env: Env,
  entryAtMs: number,
  ctx: ExecutionContext | undefined
): Promise<Response> {
  return handlePublishTaggedUsage(request, env, entryAtMs, enkryptIngress, ctx);
}
