import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import { DEAD_LETTER_QUEUE_NAME } from './dead-letter-queue';
import type { QueueBacklogMetrics } from './queue-backlog';
import { queryQueueBacklog } from './queue-backlog-query';
import { resolveQueueId } from './queue-lookup';

type QueryEnv = Parameters<typeof queryQueueBacklog>[0];
type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;

/** Resolves the DLQ by name unless the caller already resolved it for this cycle. */
export async function queryDeadLetterQueue(
  env: QueryEnv,
  fetchFn: FetchFn = fetch,
  queueName: string = DEAD_LETTER_QUEUE_NAME,
  ctx?: SecretsExecutionContext,
  resolvedQueueId?: string
): Promise<QueueBacklogMetrics> {
  const queueId = resolvedQueueId ?? (await resolveQueueId(env, fetchFn, queueName, ctx));
  return queryQueueBacklog(env, fetchFn, queueId, ctx);
}
