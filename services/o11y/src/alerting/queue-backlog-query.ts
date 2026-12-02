import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import { z } from 'zod';
import {
  MONITORED_QUEUE_ID,
  MONITORED_QUEUE_NAME,
  MONITORED_QUEUE_RUNBOOK,
  type QueueBacklogMetrics,
} from './queue-backlog';
import { readO11ySecret, type O11ySecretsEnv } from '../secrets';

type QueryEnv = O11ySecretsEnv & {
  O11Y_CF_ACCOUNT_ID: string;
};

type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;

const QueueMetricsResponseSchema = z.discriminatedUnion('success', [
  z.object({
    success: z.literal(true),
    result: z.object({
      backlog_count: z.number().nonnegative(),
      backlog_bytes: z.number().nonnegative(),
      oldest_message_timestamp_ms: z.number().nonnegative(),
    }),
  }),
  z.object({
    success: z.literal(false),
    errors: z.array(z.object({ message: z.string() })).optional(),
  }),
]);

const CF_API_BASE = 'https://api.cloudflare.com/client/v4';

export async function queryQueueBacklog(
  env: QueryEnv,
  fetchFn: FetchFn = fetch,
  queueId: string = MONITORED_QUEUE_ID,
  ctx?: SecretsExecutionContext
): Promise<QueueBacklogMetrics> {
  const token = await readO11ySecret(env, 'O11Y_CF_CONTAINERS_API_TOKEN', ctx);

  const response = await fetchFn(
    `${CF_API_BASE}/accounts/${env.O11Y_CF_ACCOUNT_ID}/queues/${queueId}/metrics`,
    {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(5_000),
    }
  );

  if (!response.ok) {
    throw new Error(`Queue metrics request failed (${response.status})`);
  }

  const parsed = QueueMetricsResponseSchema.parse(await response.json());
  if (!parsed.success) {
    const details = parsed.errors?.map(error => error.message).join('; ') || 'unknown error';
    throw new Error(`Queue metrics request failed: ${details}`);
  }

  const oldestMessageTimestamp =
    parsed.result.oldest_message_timestamp_ms > 0
      ? new Date(parsed.result.oldest_message_timestamp_ms)
      : undefined;

  return {
    queueId,
    ...(queueId === MONITORED_QUEUE_ID
      ? {
          queueName: MONITORED_QUEUE_NAME,
          runbookUrl: MONITORED_QUEUE_RUNBOOK,
          pageOnlyMetadata: true,
        }
      : {}),
    backlogCount: parsed.result.backlog_count,
    backlogBytes: parsed.result.backlog_bytes,
    oldestMessageTimestamp,
  };
}
