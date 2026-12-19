import type { TriggerConfig } from '../dos/TriggerDO';
import { logger } from '../util/logger';
import { getTokenMintingService } from './token-minting-service';

// Token cache TTL: 30 minutes. Token validity is 1 hour, so 30 min gives safety margin.
const TOKEN_CACHE_TTL_SECONDS = 30 * 60;

function tokenCacheKey(triggerConfig: TriggerConfig): string {
  const principal = triggerConfig.userId ?? triggerConfig.orgId;
  return `webhook-token:modern:${principal}`;
}

export async function getOrMintToken(
  env: Env,
  triggerConfig: TriggerConfig
): Promise<{ token: string; cached: boolean }> {
  if (triggerConfig.executionUserId != null) {
    const result = await getTokenMintingService(env).mintToken({
      userId: triggerConfig.userId,
      orgId: triggerConfig.orgId,
      executionUserId: triggerConfig.executionUserId,
      triggerId: triggerConfig.triggerId,
    });
    return { token: result.token, cached: false };
  }
  const cacheKey = tokenCacheKey(triggerConfig);

  const cachedToken = await env.WEBHOOK_TOKEN_CACHE.get(cacheKey);
  if (cachedToken) {
    logger.debug('Token cache hit', { triggerId: triggerConfig.triggerId });
    return { token: cachedToken, cached: true };
  }

  logger.debug('Token cache miss, minting new token', { triggerId: triggerConfig.triggerId });

  const tokenMintingService = getTokenMintingService(env);
  const result = await tokenMintingService.mintToken({
    userId: triggerConfig.userId,
    orgId: triggerConfig.orgId,
    triggerId: triggerConfig.triggerId,
  });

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

  return { token: result.token, cached: false };
}
