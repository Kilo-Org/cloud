import { freeModelUpstreamErrorRedisKey } from '@kilocode/web-shared/lib/redis-keys';
import {
  readSessionCache,
  sessionCacheDigest,
  writeSessionCacheAfterResponse,
} from '@kilocode/web-shared/lib/ai-gateway/session-cache';
import type { ProviderType } from '@kilocode/web-shared/lib/ai-gateway/providers/types';

const CACHE = 'free-model-upstream-error-cache';
const GATEWAYS = ['openrouter', 'vercel'] as const;

/** How long a free or stealth model stays cooled down after its upstream answered 503. */
export const FREE_MODEL_UPSTREAM_ERROR_TTL_SECONDS = 60;

type FreeModelGateway = (typeof GATEWAYS)[number];

function isFreeModelGateway(providerType: ProviderType): providerType is FreeModelGateway {
  return providerType === 'openrouter' || providerType === 'vercel';
}

function cacheKey(model: string, gateway: FreeModelGateway) {
  return freeModelUpstreamErrorRedisKey(
    sessionCacheDigest(['free-model-upstream-error', model.toLowerCase(), gateway])
  );
}

/** Whether the model/gateway pair is a free route the cooldown applies to. */
export function isFreeGatewayRoute(
  model: string,
  providerType: ProviderType
): providerType is FreeModelGateway {
  return model.length > 0 && isFreeModelGateway(providerType);
}

/**
 * Remembers that a free or stealth model's upstream gateway failed with 503. The cooldown is
 * scoped to the model and gateway, so a BYOK or custom route never affects Kilo's shared route
 * and a healthy alternate gateway can still serve the same model. Writes run after the response;
 * a lost write only means the next request tries upstream again.
 */
export function rememberFreeModelUpstreamError(model: string, providerType: ProviderType): void {
  if (!isFreeGatewayRoute(model, providerType)) return;
  const key = cacheKey(model, providerType);
  writeSessionCacheAfterResponse(CACHE, redis =>
    redis.set(key, '1', { ex: FREE_MODEL_UPSTREAM_ERROR_TTL_SECONDS })
  );
}

/**
 * Whether that model/gateway pair is cooling down. The read does not extend the TTL: a request
 * that fails fast must not keep the upstream marked unhealthy forever. Redis trouble is a miss.
 */
export async function isFreeModelUpstreamCoolingDown(
  model: string,
  providerType: ProviderType
): Promise<boolean> {
  if (!isFreeGatewayRoute(model, providerType)) return false;
  const key = cacheKey(model, providerType);
  return await readSessionCache(CACHE, async redis => (await redis.exists(key)) > 0, false);
}

/**
 * The lowercased models in `models` cooling down on any Kilo gateway. Runs one bounded replica
 * read for the whole candidate list so auto-free routing can route around an unhealthy model.
 */
export async function getCoolingDownFreeModels(
  models: readonly string[]
): Promise<ReadonlySet<string>> {
  const unique = [...new Set(models.map(model => model.toLowerCase()).filter(Boolean))];
  if (unique.length === 0) return new Set();
  const entries = unique.flatMap(model =>
    GATEWAYS.map(gateway => ({ model, key: cacheKey(model, gateway) }))
  );
  const values = await readSessionCache(
    CACHE,
    redis => redis.mget(entries.map(entry => entry.key)),
    []
  );
  const cooling = new Set<string>();
  if (!Array.isArray(values)) return cooling;
  values.forEach((value, index) => {
    if (value !== null && value !== undefined) {
      const entry = entries[index];
      if (entry) cooling.add(entry.model);
    }
  });
  return cooling;
}
