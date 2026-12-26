import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import { z } from 'zod';
import { readO11ySecret, type O11ySecretsEnv } from '../secrets';

type QueryEnv = O11ySecretsEnv & {
  O11Y_CF_ACCOUNT_ID: string;
};

type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;

const MAX_LOOKUP_PAGES = 20;

const QueueListResponseSchema = z.discriminatedUnion('success', [
  z.object({
    success: z.literal(true),
    result: z.array(z.object({ queue_name: z.string(), queue_id: z.string() })),
    result_info: z.object({ total_pages: z.number() }),
  }),
  z.object({
    success: z.literal(false),
    errors: z.array(z.object({ message: z.string() })).optional(),
  }),
]);

type QueueEntry = { queue_name: string; queue_id: string };

function validateQueueId(queueName: string, queueId: string): string {
  if (!/^[a-f0-9]{32}$/.test(queueId)) throw new Error(`Queue ${queueName} has an unexpected id`);
  return queueId;
}

async function fetchQueuePages(
  env: QueryEnv,
  fetchFn: FetchFn,
  token: string,
  query: string
): Promise<QueueEntry[]> {
  const queues: QueueEntry[] = [];
  for (let page = 1; page <= MAX_LOOKUP_PAGES; page++) {
    const url = `https://api.cloudflare.com/client/v4/accounts/${env.O11Y_CF_ACCOUNT_ID}/queues?${query}&page=${page}`;
    const response = await fetchFn(url, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(5_000),
    });
    if (!response.ok) throw new Error(`Queue lookup request failed (${response.status})`);
    const parsed = QueueListResponseSchema.parse(await response.json());
    if (!parsed.success) {
      const details = parsed.errors?.map(error => error.message).join('; ') || 'unknown error';
      throw new Error(`Queue lookup request failed: ${details}`);
    }
    queues.push(...parsed.result);
    const totalPages = parsed.result_info.total_pages;
    if (!Number.isInteger(totalPages) || totalPages > MAX_LOOKUP_PAGES)
      throw new Error('Queue lookup returned incomplete pagination');
    if (page >= totalPages) break;
  }
  return queues;
}

export function selectQueueId(
  queueIds: ReadonlyMap<string, readonly string[]>,
  queueName: string
): string {
  const ids = queueIds.get(queueName) ?? [];
  if (ids.length !== 1)
    throw new Error(`Expected one queue named ${queueName}, found ${ids.length}`);
  return validateQueueId(queueName, ids[0]);
}

export async function listQueueIds(
  env: QueryEnv,
  fetchFn: FetchFn,
  ctx?: SecretsExecutionContext
): Promise<Map<string, string[]>> {
  const token = await readO11ySecret(env, 'O11Y_CF_CONTAINERS_API_TOKEN', ctx);
  const queues = await fetchQueuePages(env, fetchFn, token, 'per_page=100');
  const queueIds = new Map<string, string[]>();
  for (const queue of queues) {
    const ids = queueIds.get(queue.queue_name);
    if (ids) ids.push(queue.queue_id);
    else queueIds.set(queue.queue_name, [queue.queue_id]);
  }
  return queueIds;
}

export async function resolveQueueId(
  env: QueryEnv,
  fetchFn: FetchFn,
  queueName: string,
  ctx?: SecretsExecutionContext
): Promise<string> {
  const token = await readO11ySecret(env, 'O11Y_CF_CONTAINERS_API_TOKEN', ctx);
  const queues = await fetchQueuePages(
    env,
    fetchFn,
    token,
    `name=${encodeURIComponent(queueName)}`
  );
  const ids = queues.filter(queue => queue.queue_name === queueName).map(queue => queue.queue_id);
  if (ids.length !== 1)
    throw new Error(`Expected one queue named ${queueName}, found ${ids.length}`);
  return validateQueueId(queueName, ids[0]);
}
