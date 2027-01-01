import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import { z } from 'zod';
import type { QueueBacklogMetrics } from './queue-backlog';
import { readO11ySecret, type O11ySecretsEnv } from '../secrets';
import { CF_API_BASE, fetchQueueApi, type FetchFn } from './queue-api';

type QueryEnv = O11ySecretsEnv & {
  O11Y_CF_ACCOUNT_ID: string;
};

const QueueMetricsSuccessSchema = z.object({
  success: z.literal(true),
  result: z.object({
    backlog_count: z.number().nonnegative(),
    backlog_bytes: z.number().nonnegative(),
    oldest_message_timestamp_ms: z.number().nonnegative(),
  }),
});

export async function queryQueueBacklog(
  env: QueryEnv,
  fetchFn: FetchFn,
  queueId: string,
  ctx?: SecretsExecutionContext
): Promise<QueueBacklogMetrics> {
  const token = await readO11ySecret(env, 'O11Y_CF_CONTAINERS_API_TOKEN', ctx);

  const { result } = await fetchQueueApi(
    fetchFn,
    token,
    `${CF_API_BASE}/accounts/${env.O11Y_CF_ACCOUNT_ID}/queues/${queueId}/metrics`,
    'Queue metrics',
    QueueMetricsSuccessSchema
  );

  const oldestMessageTimestamp =
    result.oldest_message_timestamp_ms > 0
      ? new Date(result.oldest_message_timestamp_ms)
      : undefined;

  return {
    queueId,
    backlogCount: result.backlog_count,
    backlogBytes: result.backlog_bytes,
    oldestMessageTimestamp,
  };
}
