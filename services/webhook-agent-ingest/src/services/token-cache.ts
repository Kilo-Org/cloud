import type { TriggerConfig } from '../dos/TriggerDO';
import { logger } from '../util/logger';
import { getTokenMintingService } from './token-minting-service';

// Token cache TTL: 30 minutes. Token validity is 1 hour, so 30 min gives safety margin.
const TOKEN_CACHE_TTL_SECONDS = 30 * 60;

function tokenCacheKey(triggerConfig: TriggerConfig): string | null {
  if (triggerConfig.executionUserId != null) return null;
  const principal = triggerConfig.userId ?? triggerConfig.orgId;
  if (!principal) return null;
  return `webhook-token:modern:${principal}`;
}

export async function getCachedToken(
  env: Env,
  triggerConfig: TriggerConfig
): Promise<string | null> {
  const cacheKey = tokenCacheKey(triggerConfig);
  if (cacheKey === null) return null;

  const cachedToken = await env.WEBHOOK_TOKEN_CACHE.get(cacheKey);
  if (!cachedToken) return null;

  logger.debug('Token cache hit', { triggerId: triggerConfig.triggerId });
  return cachedToken;
}

export async function evictCachedToken(env: Env, triggerConfig: TriggerConfig): Promise<void> {
  const cacheKey = tokenCacheKey(triggerConfig);
  if (cacheKey === null) return;
  await env.WEBHOOK_TOKEN_CACHE.delete(cacheKey);
}

export async function mintAndCacheToken(
  env: Env,
  triggerConfig: TriggerConfig
): Promise<{ token: string; cached: false }> {
  const cacheKey = tokenCacheKey(triggerConfig);
  if (cacheKey !== null) {
    logger.debug('Token cache miss, minting new token', { triggerId: triggerConfig.triggerId });
  }

  const tokenMintingService = getTokenMintingService(env);
  const result =
    triggerConfig.executionUserId != null
      ? await tokenMintingService.mintToken({
          userId: triggerConfig.userId,
          orgId: triggerConfig.orgId,
          executionUserId: triggerConfig.executionUserId,
          triggerId: triggerConfig.triggerId,
        })
      : await tokenMintingService.mintToken({
          userId: triggerConfig.userId,
          orgId: triggerConfig.orgId,
          triggerId: triggerConfig.triggerId,
        });

  if (cacheKey !== null) {
    logger.debug('Token minted via Hyperdrive', {
      triggerId: triggerConfig.triggerId,
      userId: result.userId,
      isBot: result.isBot,
    });

    await env.WEBHOOK_TOKEN_CACHE.put(cacheKey, result.token, {
      expirationTtl: TOKEN_CACHE_TTL_SECONDS,
    });

    logger.debug('Token cached', {
      triggerId: triggerConfig.triggerId,
      ttl: TOKEN_CACHE_TTL_SECONDS,
    });
  }

  return { token: result.token, cached: false };
}

export async function getOrMintToken(
  env: Env,
  triggerConfig: TriggerConfig
): Promise<{ token: string; cached: boolean }> {
  const cachedToken = await getCachedToken(env, triggerConfig);
  if (cachedToken) return { token: cachedToken, cached: true };
  return mintAndCacheToken(env, triggerConfig);
}
