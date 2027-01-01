import {
  freeModelUpstreamErrorRedisKey,
  freeModelUpstreamStrikeRedisKey,
} from '@kilocode/web-shared/lib/redis-keys';
import {
  readSessionCache,
  sessionCacheDigest,
  writeSessionCacheAfterResponse,
} from '@kilocode/web-shared/lib/ai-gateway/session-cache';
import type { ProviderType } from '@kilocode/web-shared/lib/ai-gateway/providers/types';

const CACHE = 'free-model-upstream-error-cache';
const GATEWAYS = ['openrouter', 'vercel'] as const;

/** How long a free or stealth model stays cooled down after enough upstream 503s. */
export const FREE_MODEL_UPSTREAM_ERROR_TTL_SECONDS = 60;
/** The qualifying upstream 503 window and threshold before a cooldown activates. */
export const FREE_MODEL_UPSTREAM_STRIKE_WINDOW_SECONDS = 30;
export const FREE_MODEL_UPSTREAM_STRIKE_THRESHOLD = 3;

export type FreeModelGateway = (typeof GATEWAYS)[number];

function cacheKey(model: string, gateway: FreeModelGateway) {
  return freeModelUpstreamErrorRedisKey(
    sessionCacheDigest(['free-model-upstream-error', model.toLowerCase(), gateway])
  );
}

function strikeKey(model: string, gateway: FreeModelGateway) {
  return freeModelUpstreamStrikeRedisKey(
    sessionCacheDigest(['free-model-upstream-strike', model.toLowerCase(), gateway])
  );
}

function isFreeModelGateway(providerType: ProviderType): providerType is FreeModelGateway {
  return providerType === 'openrouter' || providerType === 'vercel';
}

/** Whether the model/gateway pair is a free route the cooldown applies to. */
export function isFreeGatewayRoute(
  model: string,
  providerType: ProviderType
): providerType is FreeModelGateway {
  return model.length > 0 && isFreeModelGateway(providerType);
}

/**
 * Records one qualifying upstream HTTP 503 for a free or stealth model. A single failure does not
 * trip the global cooldown: three failures within 30 seconds increment a Redis strike counter,
 * and only reaching the threshold writes the short cooldown key. The cooldown is scoped to the
 * model and gateway, so a BYOK or custom route never affects Kilo's shared route and a healthy
 * alternate gateway can still serve the same model. Writes run after the response; a Redis error
 * or lost write only means the next request tries upstream again.
 */
export function recordFreeModelUpstream503(model: string, providerType: ProviderType): void {
  if (!isFreeGatewayRoute(model, providerType)) return;
  const cooldownKey = cacheKey(model, providerType);
  const currentStrikeKey = strikeKey(model, providerType);
  writeSessionCacheAfterResponse(CACHE, async redis => {
    const result = await redis
      .multi()
      .incr(currentStrikeKey)
      .expire(currentStrikeKey, FREE_MODEL_UPSTREAM_STRIKE_WINDOW_SECONDS, 'NX')
      .exec();
    const strikes = Array.isArray(result) ? result[0] : undefined;
    if (typeof strikes === 'number' && strikes >= FREE_MODEL_UPSTREAM_STRIKE_THRESHOLD) {
      await redis.set(cooldownKey, '1', { ex: FREE_MODEL_UPSTREAM_ERROR_TTL_SECONDS });
    }
  });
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
 * The lowercased models in `models` with the gateways currently cooling down, from one bounded
 * replica read. Auto-free routing routes around a candidate only when every gateway that can
 * serve it appears in its cooling set.
 */
export async function getFreeModelCooldownGateways(
  models: readonly string[]
): Promise<ReadonlyMap<string, ReadonlySet<FreeModelGateway>>> {
  const unique = [...new Set(models.map(model => model.toLowerCase()).filter(Boolean))];
  if (unique.length === 0) return new Map();
  const entries = unique.flatMap(model =>
    GATEWAYS.map(gateway => ({ model, gateway, key: cacheKey(model, gateway) }))
  );
  const values = await readSessionCache(
    CACHE,
    redis => redis.mget(entries.map(entry => entry.key)),
    []
  );
  const cooling = new Map<string, Set<FreeModelGateway>>();
  if (!Array.isArray(values)) return cooling;
  values.forEach((value, index) => {
    if (value === null || value === undefined) return;
    const entry = entries[index];
    if (!entry) return;
    let gateways = cooling.get(entry.model);
    if (!gateways) {
      gateways = new Set();
      cooling.set(entry.model, gateways);
    }
    gateways.add(entry.gateway);
  });
  return cooling;
}
