import { getDeferredRedisClient } from '@kilocode/web-shared/lib/redis';
import { claimReportWindow } from '@kilocode/web-shared/lib/ai-gateway/report-window';
import {
  readSessionCache,
  sessionCacheDigest,
} from '@kilocode/web-shared/lib/ai-gateway/session-cache';
import {
  CLAUDE_BILLING_PAYER_STATE_INVALIDATED_ALL_REDIS_KEY,
  claudeBillingPayerStateInvalidatedRedisKey,
  type RedisKey,
} from '@kilocode/web-shared/lib/redis-keys';

/**
 * Cross-instance invalidation markers for the process-local Claude payer-state
 * cache. A marker must outlive any pre-revocation local entry, so its TTL is at
 * least twice the local cache TTL (30s).
 */
export const CLAUDE_BILLING_PAYER_STATE_INVALIDATION_TTL_SECONDS = 60;

const CACHE = 'claude-billing-payer-state-invalidation';

function invalidationKey(ownerKey: string): RedisKey {
  return claudeBillingPayerStateInvalidatedRedisKey(sessionCacheDigest([ownerKey]));
}

/**
 * Whether another instance invalidated this owner's payer state (or all payer
 * state) recently. Replica reads are bounded by `readSessionCache`; Redis
 * trouble answers false and is logged there.
 */
export async function isClaudeBillingPayerStateRemotelyInvalidated(
  ownerKey: string
): Promise<boolean> {
  const keys = [invalidationKey(ownerKey), CLAUDE_BILLING_PAYER_STATE_INVALIDATED_ALL_REDIS_KEY];
  const values = await readSessionCache(CACHE, redis => redis.mget(keys), []);
  return Array.isArray(values) && values.some(value => value !== null && value !== undefined);
}

function warnWrite(error: unknown): void {
  if (!claimReportWindow(`${CACHE}:write`, Date.now())) return;
  console.warn(`[${CACHE}] write failed`, error instanceof Error ? error.name : 'unknown');
}

async function publishInvalidationKeys(keys: readonly RedisKey[]): Promise<void> {
  if (keys.length === 0) return;
  try {
    const redis = await getDeferredRedisClient();
    await Promise.all(
      keys.map(key =>
        redis.set(key, '1', { ex: CLAUDE_BILLING_PAYER_STATE_INVALIDATION_TTL_SECONDS })
      )
    );
  } catch (error) {
    warnWrite(error);
  }
}

/**
 * Publishes best-effort invalidation markers for normalized owner keys. Callers
 * await this only after their Postgres transaction commits, and a Redis failure
 * never fails the committed mutation.
 */
export async function publishClaudeBillingPayerStateInvalidation(
  ownerKeys: readonly string[]
): Promise<void> {
  const uniqueOwnerKeys = [...new Set(ownerKeys)];
  if (uniqueOwnerKeys.length === 0) return;
  await publishInvalidationKeys(uniqueOwnerKeys.map(invalidationKey));
}

/** Publishes a best-effort global invalidation marker after a commit. */
export async function publishAllClaudeBillingPayerStateInvalidation(): Promise<void> {
  await publishInvalidationKeys([CLAUDE_BILLING_PAYER_STATE_INVALIDATED_ALL_REDIS_KEY]);
}
