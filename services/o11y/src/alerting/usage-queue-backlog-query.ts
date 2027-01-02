import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import { USAGE_INGEST_SELECTED_QUEUES } from '@kilocode/worker-utils';
import { queryQueueBacklog } from './queue-backlog-query';
import { resolveQueueId } from './queue-lookup';

export const USAGE_QUEUE_NAME = USAGE_INGEST_SELECTED_QUEUES.source;
export const USAGE_QUEUE_RUNBOOK =
  'https://github.com/Kilo-Org/cloud/blob/main/services/usage-ingest/README.md#main-queue-backlog-alert';

export const QUEUE_ID_CACHE_TTL_MS = 60 * 60 * 1000;
export const MAX_QUEUE_ID_CACHE_ENTRIES = 16;

type QueueIdCacheEntry = { queueId: string; expiresAtMs: number };
type QueryEnv = Parameters<typeof queryQueueBacklog>[0];

const queueIdCache = new Map<string, QueueIdCacheEntry>();
const inFlightQueueIds = new Map<string, Promise<string>>();

function queueIdCacheKey(accountId: string): string {
  return `${accountId}\0${USAGE_QUEUE_NAME}`;
}

async function resolveCachedUsageQueueId(
  env: QueryEnv,
  ctx?: SecretsExecutionContext
): Promise<string> {
  const key = queueIdCacheKey(env.O11Y_CF_ACCOUNT_ID);
  const cached = queueIdCache.get(key);
  if (cached) {
    if (cached.expiresAtMs > Date.now()) {
      queueIdCache.delete(key);
      queueIdCache.set(key, cached);
      return cached.queueId;
    }
    queueIdCache.delete(key);
  }

  const existing = inFlightQueueIds.get(key);
  if (existing) return existing;

  const resolution = resolveQueueId(env, fetch, USAGE_QUEUE_NAME, ctx).then(
    queueId => {
      if (inFlightQueueIds.get(key) === resolution) {
        inFlightQueueIds.delete(key);
        queueIdCache.delete(key);
        if (queueIdCache.size >= MAX_QUEUE_ID_CACHE_ENTRIES) {
          const oldest = queueIdCache.keys().next().value;
          if (oldest !== undefined) queueIdCache.delete(oldest);
        }
        queueIdCache.set(key, {
          queueId,
          expiresAtMs: Date.now() + QUEUE_ID_CACHE_TTL_MS,
        });
      }
      return queueId;
    },
    error => {
      if (inFlightQueueIds.get(key) === resolution) inFlightQueueIds.delete(key);
      throw error;
    }
  );

  if (inFlightQueueIds.size >= MAX_QUEUE_ID_CACHE_ENTRIES) {
    const oldest = inFlightQueueIds.keys().next().value;
    if (oldest !== undefined) inFlightQueueIds.delete(oldest);
  }
  inFlightQueueIds.set(key, resolution);
  return resolution;
}

export function clearUsageQueueIdCache(accountId?: string): void {
  if (accountId === undefined) {
    queueIdCache.clear();
    inFlightQueueIds.clear();
    return;
  }
  const key = queueIdCacheKey(accountId);
  queueIdCache.delete(key);
  inFlightQueueIds.delete(key);
}

export async function queryUsageQueueBacklog(
  env: QueryEnv,
  ctx?: SecretsExecutionContext,
  resolvedQueueId?: string
) {
  const callerProvidedQueueId = resolvedQueueId !== undefined;
  const key = queueIdCacheKey(env.O11Y_CF_ACCOUNT_ID);
  const queueId = resolvedQueueId ?? (await resolveCachedUsageQueueId(env, ctx));
  try {
    return {
      ...(await queryQueueBacklog(env, fetch, queueId, ctx)),
      queueName: USAGE_QUEUE_NAME,
      runbookUrl: USAGE_QUEUE_RUNBOOK,
    };
  } catch (error) {
    if (!callerProvidedQueueId && queueIdCache.get(key)?.queueId === queueId) {
      queueIdCache.delete(key);
    }
    throw error;
  }
}
